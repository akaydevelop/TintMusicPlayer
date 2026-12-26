using System.Net;
using System.Text;
using Microsoft.Web.WebView2.Core;

namespace Tint;

/// <summary>
/// Shows the app's own page under an address on music.apple.com. Nothing is loaded from Apple for
/// it: every request below that address is answered here, from the local server and the music
/// files. The address matters because Apple's web player token is only honoured for pages on
/// apple.com, and Apple's sign-in window only reports back to such a page.
/// </summary>
sealed class PageBridge
{
    public const string Origin = "https://music.apple.com";
    const string Prefix = "/tint/";
    public const string Base = Origin + Prefix;

    static readonly HttpClient Http = new(new SocketsHttpHandler
    {
        UseProxy = false,
        AutomaticDecompression = DecompressionMethods.Brotli | DecompressionMethods.GZip,
    }) { Timeout = TimeSpan.FromSeconds(60) };

    readonly CoreWebView2Environment _environment;
    readonly LocalServer _server;
    readonly Library _library;

    public PageBridge(CoreWebView2 core, CoreWebView2Environment environment, LocalServer server, Library library)
    {
        _environment = environment;
        _server = server;
        _library = library;
        core.AddWebResourceRequestedFilter(Base + "*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += OnRequest;
    }

    async void OnRequest(object? sender, CoreWebView2WebResourceRequestedEventArgs e)
    {
        var deferral = e.GetDeferral();
        try
        {
            e.Response = await Answer(e.Request);
        }
        catch (Exception ex)
        {
            e.Response = Respond(null, 502, "Bad Gateway", $"X-Tint-Error: {ex.GetType().Name}\r\n");
        }
        finally
        {
            deferral.Complete();
        }
    }

    async Task<CoreWebView2WebResourceResponse> Answer(CoreWebView2WebResourceRequest request)
    {
        var uri = new Uri(request.Uri);
        var path = uri.AbsolutePath.Length > Prefix.Length ? uri.AbsolutePath[Prefix.Length..] : "";

        // Songs are streamed straight from disk so that seeking never copies a whole file around.
        if (path.StartsWith("media/", StringComparison.Ordinal))
            return Media(request, Uri.UnescapeDataString(path[6..]));

        // The big library JSON and every UI asset are served straight from memory, without an extra
        // HttpListener + HttpClient round trip. Origin stays https://music.apple.com for Apple tokens.
        if (path == "api/library" && request.Method == "GET" && uri.Query.Length == 0)
        {
            var libBytes = _server.LibraryJsonBytes();
            return Respond(new MemoryStream(libBytes, writable: false), 200, "OK",
                "Content-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n");
        }

        if (path.StartsWith("art/", StringComparison.Ordinal))
        {
            int size = 320;
            foreach (var pair in uri.Query.TrimStart('?').Split('&'))
            {
                var kv = pair.Split('=', 2);
                if (kv.Length == 2 && kv[0] == "s") int.TryParse(kv[1], out size);
            }
            var art = await _library.ArtFile(Uri.UnescapeDataString(path[4..]), size <= 0 ? 320 : size);
            if (art == null) return Respond(null, 404, "Not Found", "");
            var artBytes = await File.ReadAllBytesAsync(art);
            return Respond(new MemoryStream(artBytes, writable: false), 200, "OK",
                "Content-Type: image/jpeg\r\nCache-Control: public, max-age=31536000, immutable\r\n");
        }

        if (!path.StartsWith("api/", StringComparison.Ordinal) && path != "spotify-callback")
        {
            var ifNoneMatch = request.Headers.Contains("If-None-Match") ? request.Headers.GetHeader("If-None-Match") : null;
            var asset = _server.StaticDirect(path, ifNoneMatch);
            if (asset.Status == 404) return Respond(null, 404, "Not Found", "Cache-Control: no-cache\r\n");
            if (asset.Status == 304)
                return Respond(null, 304, "Not Modified", $"Cache-Control: {asset.CacheControl}\r\nETag: {asset.ETag}\r\n");
            var h = new StringBuilder();
            if (asset.ContentType != null) h.Append($"Content-Type: {asset.ContentType}\r\n");
            h.Append($"Cache-Control: {asset.CacheControl}\r\n");
            if (asset.ETag != null) h.Append($"ETag: {asset.ETag}\r\n");
            return Respond(new MemoryStream(asset.Body!, writable: false), 200, "OK", h.ToString());
        }

        // Everything else is small (the UI, JSON, cover thumbnails): ask the local server and pass it on.
        using var message = new HttpRequestMessage(new HttpMethod(request.Method), _server.Origin + "/" + path + uri.Query);
        if (request.Headers.Contains("X-Tint")) message.Headers.TryAddWithoutValidation("X-Tint", request.Headers.GetHeader("X-Tint"));
        if (request.Headers.Contains("If-None-Match")) message.Headers.TryAddWithoutValidation("If-None-Match", request.Headers.GetHeader("If-None-Match"));
        if (request.Content != null)
        {
            using var body = new MemoryStream();
            request.Content.CopyTo(body);
            message.Content = new ByteArrayContent(body.ToArray());
            message.Content.Headers.TryAddWithoutValidation("Content-Type", "application/json");
        }

        using var reply = await Http.SendAsync(message);
        var status = (int)reply.StatusCode;
        var bytes = status == 304 ? Array.Empty<byte>() : await reply.Content.ReadAsByteArrayAsync();
        var headers = new StringBuilder();
        if (status != 304 && reply.Content.Headers.ContentType is { } type) headers.Append($"Content-Type: {type}\r\n");
        if (reply.Headers.CacheControl is { } cache) headers.Append($"Cache-Control: {cache}\r\n");
        if (reply.Headers.TryGetValues("ETag", out var etags) && etags.FirstOrDefault() is { } etag) headers.Append($"ETag: {etag}\r\n");
        return Respond(status == 304 ? null : new MemoryStream(bytes), status, reply.ReasonPhrase ?? "OK", headers.ToString());
    }

    CoreWebView2WebResourceResponse Media(CoreWebView2WebResourceRequest request, string id)
    {
        var track = _library.Find(id);
        if (track == null || !track.Playable || !File.Exists(track.Path))
            return Respond(null, 404, "Not Found", "");

        var file = new FileStream(track.Path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 64 * 1024, FileOptions.SequentialScan);
        long length = file.Length;
        var common = $"Content-Type: {LocalServer.MimeFor(track.Path)}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\n";
        var range = request.Headers.Contains("Range") ? request.Headers.GetHeader("Range") : null;

        switch (HttpRange.Parse(range, length, out long start, out long end))
        {
            case HttpRange.Result.Invalid:
                file.Dispose();
                return Respond(null, 416, "Range Not Satisfiable", $"Content-Range: bytes */{length}\r\n");

            case HttpRange.Result.Partial:
                return Respond(new WindowStream(file, start, end - start + 1), 206, "Partial Content",
                    common + $"Content-Range: bytes {start}-{end}/{length}\r\nContent-Length: {end - start + 1}\r\n");

            default:
                return Respond(file, 200, "OK", common + $"Content-Length: {length}\r\n");
        }
    }

    CoreWebView2WebResourceResponse Respond(Stream? content, int status, string reason, string headers) =>
        _environment.CreateWebResourceResponse(content, status, reason, headers);
}
