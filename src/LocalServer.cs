using System.Buffers;
using System.Diagnostics;
using System.Drawing;
using System.IO.Compression;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Tint;

/// <summary>
/// Serves the UI, the local music files and a small JSON API to the embedded browser over loopback.
/// A fixed port keeps the page's origin stable, which is what lets the Apple Music sign-in persist.
/// </summary>
sealed class LocalServer : IDisposable
{
    const int FirstPort = 47813;

    static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    static readonly Dictionary<string, string> Mime = new(StringComparer.OrdinalIgnoreCase)
    {
        [".html"] = "text/html; charset=utf-8",
        [".css"] = "text/css; charset=utf-8",
        [".js"] = "text/javascript; charset=utf-8",
        [".json"] = "application/json; charset=utf-8",
        [".svg"] = "image/svg+xml",
        [".png"] = "image/png",
        [".jpg"] = "image/jpeg",
        [".ico"] = "image/x-icon",
        [".woff2"] = "font/woff2",
        [".mp3"] = "audio/mpeg",
        [".m4a"] = "audio/mp4",
        [".m4b"] = "audio/mp4",
        [".aac"] = "audio/aac",
        [".flac"] = "audio/flac",
        [".wav"] = "audio/wav",
        [".ogg"] = "audio/ogg",
        [".oga"] = "audio/ogg",
        [".opus"] = "audio/ogg",
    };

    public static string MimeFor(string path) => Mime.GetValueOrDefault(Path.GetExtension(path), "application/octet-stream");

    readonly IHost _host;
    readonly SessionImporter _sessions;
    readonly Settings _settings;
    readonly Library _library;
    readonly AppleToken _token;
    readonly DiscordPresence _discord;
    readonly YouTube _youtube;
    readonly Lyrics _lyrics;
    readonly Spotify _spotify;
    readonly Updater _updater;
    readonly string _webRoot;
    HttpListener? _listener;

    sealed record StaticEntry(long Ticks, long Length, string ETag, byte[] Raw, byte[]? Brotli);
    readonly object _staticGate = new();
    readonly Dictionary<string, StaticEntry> _staticCache = new(StringComparer.OrdinalIgnoreCase);
    static readonly HashSet<string> TextAssets = new(StringComparer.OrdinalIgnoreCase) { ".js", ".css", ".html", ".svg", ".json" };

    readonly object _libraryJsonGate = new();
    byte[]? _libraryJson;
    int _libraryJsonVersion = -1, _libraryJsonProtected = -1;
    bool _libraryJsonScanning;

    public int Port { get; private set; }
    public string Origin => $"http://127.0.0.1:{Port}";
    public string SpotifyRedirectUri => Origin + "/spotify-callback";

    public LocalServer(IHost host, Settings settings, Library library, AppleToken token, DiscordPresence discord, YouTube youtube, Updater updater, string webRoot)
    {
        _updater = updater;
        _youtube = youtube;
        _lyrics = new Lyrics(youtube);
        _spotify = new Spotify(settings);
        _host = host;
        _sessions = new SessionImporter(host);
        _settings = settings;
        _library = library;
        _token = token;
        library.Covers.AppleToken = async () => (await token.Get()).Token;
        _discord = discord;
        _webRoot = Path.GetFullPath(webRoot);
        // Pages not opened or played from for the chosen time are forgotten at each start.
        if (settings.CacheKeepDays > 0) Task.Run(() => PageCache.Clear(settings.CacheKeepDays));
    }

    public void Start()
    {
        for (int port = FirstPort; port < FirstPort + 12; port++)
        {
            var listener = new HttpListener();
            listener.Prefixes.Add($"http://127.0.0.1:{port}/");
            try
            {
                listener.Start();
                _listener = listener;
                Port = port;
                _ = AcceptLoop(listener);
                return;
            }
            catch (HttpListenerException)
            {
                listener.Close();
            }
        }
        throw new InvalidOperationException("Tint couldn't open a local port to serve its interface.");
    }

    async Task AcceptLoop(HttpListener listener)
    {
        while (listener.IsListening)
        {
            HttpListenerContext context;
            try { context = await listener.GetContextAsync(); }
            catch { break; }
            _ = Task.Run(() => Handle(context));
        }
    }

    async Task Handle(HttpListenerContext context)
    {
        var req = context.Request;
        var res = context.Response;
        try
        {
            if (!IsOurPage(req))
            {
                res.StatusCode = 403;
                return;
            }

            var path = Uri.UnescapeDataString(req.Url!.AbsolutePath);
            if (path == "/spotify-callback") await ServeSpotifyCallback(req, res);
            else if (path == "/api/match/song") await ServeReceivedSong(req, res);
            else if (path.StartsWith("/media/", StringComparison.Ordinal)) await ServeMedia(req, res, path[7..]);
            else if (path.StartsWith("/art/", StringComparison.Ordinal)) await ServeArt(req, res, path[5..]);
            else if (path.StartsWith("/api/", StringComparison.Ordinal)) await ServeApi(req, res, path[5..]);
            else await ServeStatic(req, res, path);
        }
        catch (HttpListenerException) { /* the page stopped listening, e.g. it skipped to another song */ }
        catch (IOException) { }
        catch (ObjectDisposedException) { }
        catch (Exception ex)
        {
            try
            {
                res.StatusCode = 500;
                await WriteJson(res, new { error = ex.Message });
            }
            catch { }
        }
        finally
        {
            try { res.Close(); } catch { }
        }
    }

    /// <summary>
    /// Only the app's own page may talk to this server. Checking Host stops DNS-rebinding, checking Origin
    /// stops other sites, and the custom header on writes can't be sent cross-site without a preflight.
    /// </summary>
    bool IsOurPage(HttpListenerRequest req)
    {
        var host = req.Headers["Host"];
        if (host != $"127.0.0.1:{Port}" && host != $"localhost:{Port}") return false;

        var origin = req.Headers["Origin"];
        if (origin != null && origin != Origin && origin != $"http://localhost:{Port}") return false;

        if (req.HttpMethod is not ("GET" or "HEAD") && req.Headers["X-Tint"] != "1") return false;
        return true;
    }

    // ---- static files --------------------------------------------------------------------------

    async Task ServeStatic(HttpListenerRequest req, HttpListenerResponse res, string path)
    {
        if (path == "/") path = "/index.html";
        var file = Path.GetFullPath(Path.Combine(_webRoot, path.TrimStart('/').Replace('/', Path.DirectorySeparatorChar)));
        if (!file.StartsWith(_webRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) || !File.Exists(file))
        {
            res.StatusCode = 404;
            return;
        }
        res.AddHeader("Cache-Control", "no-cache");
        var ext = Path.GetExtension(file);
        var info = new FileInfo(file);
        var entry = StaticAsset(file, info.LastWriteTimeUtc.Ticks, info.Length, TextAssets.Contains(ext));
        res.AddHeader("ETag", entry.ETag);
        if (string.Equals(req.Headers["If-None-Match"], entry.ETag, StringComparison.Ordinal))
        {
            res.StatusCode = 304;
            return;
        }
        var br = entry.Brotli != null && (req.Headers["Accept-Encoding"]?.Contains("br", StringComparison.OrdinalIgnoreCase) == true);
        var payload = br ? entry.Brotli! : entry.Raw;
        if (br)
        {
            res.AddHeader("Content-Encoding", "br");
            res.AddHeader("Vary", "Accept-Encoding");
        }
        res.ContentType = Mime.GetValueOrDefault(ext, "application/octet-stream");
        res.ContentLength64 = payload.Length;
        if (req.HttpMethod != "HEAD") await res.OutputStream.WriteAsync(payload);
    }

    StaticEntry StaticAsset(string file, long ticks, long length, bool compressible, bool wantBrotli = true)
    {
        bool needBrotli = compressible && wantBrotli;
        lock (_staticGate)
        {
            if (_staticCache.TryGetValue(file, out var cached) && cached.Ticks == ticks && cached.Length == length
                && (!needBrotli || cached.Brotli != null)) return cached;
        }
        var raw = File.ReadAllBytes(file);
        byte[]? compressed = null;
        if (needBrotli)
        {
            using var ms = new MemoryStream();
            using (var brotli = new BrotliStream(ms, CompressionLevel.Fastest, leaveOpen: true)) brotli.Write(raw, 0, raw.Length);
            compressed = ms.ToArray();
        }
        var fresh = new StaticEntry(ticks, length, $"\"{ticks:x}-{length:x}\"", raw, compressed);
        lock (_staticGate)
        {
            // Only real files inside wwwroot reach here; still bound the dictionary defensively.
            if (_staticCache.Count > 128) _staticCache.Clear();
            _staticCache[file] = fresh;
        }
        return fresh;
    }

    async Task ServeMedia(HttpListenerRequest req, HttpListenerResponse res, string id)
    {
        var track = _library.Find(id);
        if (track == null || !track.Playable || !File.Exists(track.Path))
        {
            res.StatusCode = 404;
            return;
        }
        res.AddHeader("Cache-Control", "no-store");
        await SendFile(req, res, track.Path, Mime.GetValueOrDefault(Path.GetExtension(track.Path), "application/octet-stream"));
    }

    // ---- direct in-process responses for PageBridge (skips HttpListener + HttpClient loopback) --------

    public sealed record DirectAsset(int Status, string? ContentType, byte[]? Body, string? ETag, string? CacheControl);

    public byte[] LibraryJsonBytes() => LibraryJson();

    public DirectAsset StaticDirect(string path, string? ifNoneMatch)
    {
        var rel = string.IsNullOrEmpty(path) ? "index.html" : path.TrimStart('/');
        var full = Path.GetFullPath(Path.Combine(_webRoot, rel.Replace('/', Path.DirectorySeparatorChar)));
        if (!full.StartsWith(_webRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) || !File.Exists(full))
            return new DirectAsset(404, null, Array.Empty<byte>(), null, "no-cache");

        var ext = Path.GetExtension(full);
        var info = new FileInfo(full);
        var entry = StaticAsset(full, info.LastWriteTimeUtc.Ticks, info.Length, TextAssets.Contains(ext), wantBrotli: false);
        if (ifNoneMatch != null && string.Equals(ifNoneMatch, entry.ETag, StringComparison.Ordinal))
            return new DirectAsset(304, null, Array.Empty<byte>(), entry.ETag, "no-cache");
        // Raw uncompressed bytes handed straight to WebView2: no loopback socket and no decompression.
        return new DirectAsset(200, Mime.GetValueOrDefault(ext, "application/octet-stream"), entry.Raw, entry.ETag, "no-cache");
    }

    async Task ServeArt(HttpListenerRequest req, HttpListenerResponse res, string key)
    {
        int.TryParse(req.QueryString["s"], out var size);
        var file = await _library.ArtFile(key, size <= 0 ? 320 : size);
        if (file == null)
        {
            res.StatusCode = 404;
            return;
        }
        // The key changes whenever the source artwork does, so the browser may keep these forever.
        res.AddHeader("Cache-Control", "public, max-age=31536000, immutable");
        await SendFile(req, res, file, "image/jpeg");
    }

    static async Task SendFile(HttpListenerRequest req, HttpListenerResponse res, string file, string mime)
    {
        await using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete,
            64 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
        long length = stream.Length, start, end;

        res.ContentType = mime;
        res.AddHeader("Accept-Ranges", "bytes");

        switch (HttpRange.Parse(req.Headers["Range"], length, out start, out end))
        {
            case HttpRange.Result.Invalid:
                res.StatusCode = 416;
                res.AddHeader("Content-Range", $"bytes */{length}");
                return;
            case HttpRange.Result.Partial:
                res.StatusCode = 206;
                res.AddHeader("Content-Range", $"bytes {start}-{end}/{length}");
                break;
        }

        long remaining = length == 0 ? 0 : end - start + 1;
        res.ContentLength64 = remaining;
        if (req.HttpMethod == "HEAD") return;

        stream.Position = start;
        var buffer = ArrayPool<byte>.Shared.Rent(64 * 1024);
        try
        {
            while (remaining > 0)
            {
                int read = await stream.ReadAsync(buffer.AsMemory(0, (int)Math.Min(buffer.Length, remaining)));
                if (read == 0) break;
                await res.OutputStream.WriteAsync(buffer.AsMemory(0, read));
                remaining -= read;
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

    // ---- API -----------------------------------------------------------------------------------

    /// <summary>
    /// Takes a song file sent by another Tint in a Tint Match, puts it in Music/Tint Match, adds that
    /// folder to the music library and waits for the scan so the sender and receiver can play it.
    /// </summary>
    async Task ServeReceivedSong(HttpListenerRequest req, HttpListenerResponse res)
    {
        res.AddHeader("Cache-Control", "no-store");
        if (req.HttpMethod != "POST") { res.StatusCode = 405; return; }
        var name = req.QueryString["name"] ?? "Song.mp3";
        string path;
        try
        {
            path = await MatchSongs.Save(req.InputStream, name, req.ContentLength64);
        }
        catch (InvalidDataException ex)
        {
            res.StatusCode = 400;
            await WriteJson(res, new { error = ex.Message });
            return;
        }

        var folder = Path.GetDirectoryName(path)!;
        if (!_settings.Folders.Contains(folder, StringComparer.OrdinalIgnoreCase))
        {
            _settings.Folders.Add(folder);
            _settings.Save();
        }
        _library.Rescan();
        Track? track = null;
        var until = DateTime.UtcNow.AddSeconds(30);
        while (DateTime.UtcNow < until)
        {
            track = _library.Tracks.FirstOrDefault(t => string.Equals(t.Path, path, StringComparison.OrdinalIgnoreCase));
            if (track != null) break;
            await Task.Delay(100);
        }
        if (track == null)
        {
            res.StatusCode = 504;
            await WriteJson(res, new { error = "The song was saved, but Tint couldn't add it to the library yet." });
            return;
        }
        await WriteJson(res, new
        {
            path,
            fileId = track.Id,
            title = track.Title,
            artist = track.Artist,
            album = track.Album,
            albumArtist = track.AlbumArtist,
            duration = Math.Round(track.Duration, 2),
            art = track.ArtKey,
            playable = track.Playable,
            reason = track.Reason,
            ext = Path.GetExtension(track.Path).TrimStart('.').ToLowerInvariant(),
        });
    }

    async Task ServeApi(HttpListenerRequest req, HttpListenerResponse res, string route)
    {
        res.AddHeader("Cache-Control", "no-store");
        bool post = req.HttpMethod == "POST";
        JsonNode? body = null;
        if (post && req.HasEntityBody)
        {
            using var reader = new StreamReader(req.InputStream, Encoding.UTF8);
            var text = await reader.ReadToEndAsync();
            if (text.Length > 0) body = JsonNode.Parse(text);
        }

        // kuromoji asks for its dictionary a file at a time (JapaneseDictionary.cs).
        if (route.StartsWith("japanese/", StringComparison.Ordinal) && !post)
        {
            var name = route["japanese/".Length..];
            if (!JapaneseDictionary.Known(name)) { res.StatusCode = 404; return; }
            try
            {
                var bytes = await File.ReadAllBytesAsync(await JapaneseDictionary.File(name));
                // Sent as it is stored: kuromoji unpacks the files itself.
                res.ContentType = "application/octet-stream";
                res.ContentLength64 = bytes.Length;
                await res.OutputStream.WriteAsync(bytes);
            }
            catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or InvalidDataException or IOException)
            {
                res.StatusCode = 502;
            }
            return;
        }

        switch (route)
        {
            case "library":
            {
                var jsonBytes = LibraryJson();
                res.ContentType = "application/json; charset=utf-8";
                res.ContentLength64 = jsonBytes.Length;
                await res.OutputStream.WriteAsync(jsonBytes);
                return;
            }

            case "library/status":
                await WriteJson(res, new { version = _library.Version, scanning = _library.Scanning, done = _library.Done, total = _library.Total });
                return;

            case "rescan" when post:
                _library.Rescan();
                await WriteJson(res, new { ok = true });
                return;

            case "settings" when !post:
                await WriteJson(res, SettingsPayload());
                return;

            case "settings" when post:
                ApplySettings(body);
                await WriteJson(res, SettingsPayload());
                return;

            case "collection" when !post:
                await WriteJson(res, ReadCollection());
                return;

            case "collection" when post:
                await WriteJson(res, SaveCollection(body));
                return;

            case "cache" when !post:
                await WriteJson(res, PageCache.Read(req.QueryString["key"] ?? "") ?? (object)new { missing = true });
                return;

            case "cache" when post:
                if (req.QueryString["key"] is { Length: > 0 } cacheKey && body is JsonObject page) PageCache.Write(cacheKey, page);
                await WriteJson(res, new { ok = true });
                return;

            case "cache/touch" when post:
                if (req.QueryString["key"] is { Length: > 0 } usedKey) PageCache.Touch(usedKey);
                await WriteJson(res, new { ok = true });
                return;

            case "cache/forget" when post:
                if (req.QueryString["key"] is { Length: > 0 } forgetKey) PageCache.Forget(forgetKey);
                await WriteJson(res, new { ok = true });
                return;

            case "cache/size":
                var (count, bytes) = PageCache.Size();
                await WriteJson(res, new { count, bytes });
                return;

            case "cache/clear" when post:
                await WriteJson(res, new { gone = PageCache.Clear() });
                return;

            case "save-art" when post:
                {
                    var url = body?["url"]?.GetValue<string>() ?? "";
                    var name = body?["name"]?.GetValue<string>() ?? "Cover";
                    var path = await SavedArt.Save(url, name, _library);
                    await WriteJson(res, new { path });
                    return;
                }

            case "export-diagnostics" when post:
                await WriteJson(res, new { path = Backup.Write(body, diagnostics: true) });
                return;

            case "export" when post:
                await WriteJson(res, new { path = Backup.Write(body) });
                return;

            case "show-export" when post:
                Backup.Show(body?["path"]?.GetValue<string>() ?? "");
                await WriteJson(res, new { ok = true });
                return;

            case "show-saved-art" when post:
                SavedArt.ShowFolder();
                await WriteJson(res, new { ok = true });
                return;

            case "pick-folder" when post:
                await WriteJson(res, new { path = await _host.PickFolder() });
                return;

            case "pick-key" when post:
                await WriteJson(res, await PickKey());
                return;

            case "apple-token":
                {
                    var (token, error, source) = await _token.Get(fresh: req.QueryString["fresh"] == "1");
                    await WriteJson(res, new { token, error, source });
                    return;
                }

            case "chrome" when post:
                {
                    var bg = ParseColor(body?["bg"]?.GetValue<string>());
                    var fg = ParseColor(body?["fg"]?.GetValue<string>());
                    var accent = ParseColor(body?["accent"]?.GetValue<string>()) ?? fg;
                    var raise = ParseColor(body?["raise"]?.GetValue<string>()) ?? bg;
                    var deep = ParseColor(body?["deep"]?.GetValue<string>()) ?? bg;
                    if (bg != null && fg != null)
                        _host.TintChrome(bg.Value, fg.Value, accent!.Value, raise!.Value, deep!.Value, body?["instant"]?.GetValue<bool>() ?? false);
                    await WriteJson(res, new { ok = true });
                    return;
                }

            case "mini" when post:
                {
                    bool on = body?["on"]?.GetValue<bool>() ?? false;
                    _host.SetMini(on);
                    await WriteJson(res, new { ok = true });
                    return;
                }

            case "pending-link" when !post:
                await WriteJson(res, new { url = TakePendingLink() });
                return;

            case "test-link" when post:
                {
                    var url = body?["url"]?.GetValue<string>() ?? "";
                    bool ok = LinkHandler.OpenViaShell(url);
                    await WriteJson(res, new { ok });
                    return;
                }

            case "presence" when post:
                _discord.Update(ReadNowPlaying(body));
                await WriteJson(res, new { ok = true });
                return;

            case "update" when !post:
                await WriteJson(res, await _updater.Status(check: req.QueryString["check"] == "1", force: req.QueryString["force"] == "1"));
                return;

            case "update/download" when post:
                _updater.Download();
                await WriteJson(res, await _updater.Status(check: false));
                return;

            case "update/restart" when post:
                {
                    bool ok = _updater.Apply();
                    await WriteJson(res, await _updater.Status(check: false));
                    if (ok) _host.Quit();
                    return;
                }

            case "youtube/status":
                await WriteJson(res, await _youtube.Status(req.QueryString["quick"] != "1"));
                return;

            case "youtube/install" when post:
                try
                {
                    await _youtube.Install();
                    await WriteJson(res, new { ok = true });
                }
                catch (Exception ex)
                {
                    await WriteJson(res, new { ok = false, error = ex.Message });
                }
                return;

            case "youtube/tokens" when post:
                try
                {
                    await _youtube.InstallTokens();
                    await WriteJson(res, new { ok = true });
                }
                catch (Exception ex)
                {
                    await WriteJson(res, new { ok = false, error = ex.Message });
                }
                return;

            case "youtube/signin" when post:
                await WriteJson(res, new { ok = await _host.YouTubeSignIn() });
                return;

            // A sign-in from outside, only ever on a click: the person picks a cookies.txt, or asks for the
            // default browser's session once. Neither answer carries a cookie, only whether it worked.
            case "youtube/import-cookies" when post:
                await WriteJson(res, await _sessions.ImportFile());
                return;

            case "youtube/browsers":
                await WriteJson(res, _sessions.Browsers());
                return;

            case "youtube/browser-session" when post:
                await WriteJson(res, await _sessions.UseBrowserSession(body?["browser"]?.GetValue<string>()));
                return;

            case "youtube/signout" when post:
                await _host.YouTubeSignOut();
                await WriteJson(res, new { ok = true });
                return;

            case "youtube/page" when post:
                {
                    bool again = body?["again"]?.GetValue<bool>() ?? false;
                    // The site plays at the quality set in the account, so that is put to High first.
                    await _youtube.PreferHighQuality();
                    await WriteJson(res, new { ok = await _host.OpenYouTubePage(again) });
                    return;
                }

            case "youtube/stream":
                try
                {
                    var stream = await _youtube.Stream(req.QueryString["id"] ?? "", req.QueryString["fresh"] == "1",
                        req.QueryString["ahead"] == "1", out var cached);
                    await WriteJson(res, new { cached, url = stream.Url, format = stream.Format, codec = stream.Codec, kbps = Math.Round(stream.Kbps) });
                }
                catch (Exception ex)
                {
                    // Said in words on the page, so it travels as an answer and not as a failed request.
                    await WriteJson(res, new { error = ex.Message, refused = ex is YouTubeRefusedException });
                }
                return;

            case "youtube/call" when post:
                try
                {
                    var answer = Encoding.UTF8.GetBytes(await _youtube.Call(body?["endpoint"]?.GetValue<string>() ?? "", body?["body"], body?["next"]?.GetValue<string>()));
                    res.ContentType = "application/json; charset=utf-8";
                    res.ContentLength64 = answer.Length;
                    await res.OutputStream.WriteAsync(answer);
                }
                catch (ArgumentException ex)
                {
                    res.StatusCode = 400;
                    await WriteJson(res, new { error = ex.Message });
                }
                catch (HttpRequestException ex)
                {
                    res.StatusCode = 502;
                    await WriteJson(res, new { error = ex.Message });
                }
                catch (TaskCanceledException)
                {
                    res.StatusCode = 504;
                    await WriteJson(res, new { error = "YouTube Music took too long to answer. Try again in a moment." });
                }
                return;

            case "lyrics":
                {
                    var q = req.QueryString;
                    double.TryParse(q["duration"], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var duration);
                    try
                    {
                        var found = await _lyrics.Find(q["youtube"], q["title"] ?? "", q["artist"] ?? "", q["album"] ?? "", duration);
                        await WriteJson(res, new { found });
                    }
                    catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or System.Text.Json.JsonException)
                    {
                        res.StatusCode = 502;
                        await WriteJson(res, new { error = "The lyrics services didn't answer. Try again in a moment." });
                    }
                    return;
                }

            case "lyrics/translate" when post:
                try
                {
                    var lines = body?["lines"]?.AsArray().Select(line => line?.GetValue<string>() ?? "").ToList() ?? [];
                    await WriteJson(res, new { lines = await Lyrics.Translate(lines, body?["language"]?.GetValue<string>() ?? "en") });
                }
                catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or System.Text.Json.JsonException or InvalidOperationException or IndexOutOfRangeException)
                {
                    res.StatusCode = 502;
#if DEBUG
                    await WriteJson(res, new { error = "The translation service didn't answer. Try again in a moment.", detail = ex.ToString() });
#else
                    await WriteJson(res, new { error = "The translation service didn't answer. Try again in a moment." });
#endif
                }
                return;

            case "spotify":
                try
                {
                    await WriteJson(res, new { found = await _spotify.Find(req.QueryString["kind"] ?? "", req.QueryString["id"] ?? "", req.QueryString["fresh"] == "1") });
                }
                catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or System.Text.Json.JsonException)
                {
                    res.StatusCode = 502;
                    await WriteJson(res, new { error = "Spotify didn't answer. Try again in a moment." });
                }
                return;

            case "spotify/status":
                await WriteJson(res, await _spotify.Status(SpotifyRedirectUri));
                return;

            case "spotify/token":
                {
                    var (token, error) = await _spotify.AccessToken(fresh: req.QueryString["fresh"] == "1");
                    await WriteJson(res, new { token, error });
                    return;
                }

            case "spotify/signin" when post:
                try
                {
                    var (authorizeUrl, completed) = _spotify.BeginSignIn(SpotifyRedirectUri);
                    var ok = await _host.SpotifySignIn(authorizeUrl, completed);
                    await WriteJson(res, new { ok });
                }
                catch (Exception ex)
                {
                    await WriteJson(res, new { ok = false, error = ex.Message });
                }
                return;

            case "spotify/signout" when post:
                _spotify.SignOut();
                await WriteJson(res, new { ok = true });
                return;

            case "system" when post:
                {
                    var track = await ReadSystemTrack(body);
                    bool playing = body?["playing"]?.GetValue<bool>() ?? false;
                    long at = body?["at"]?.GetValue<long>() ?? 0;
                    _host.ShowNowPlaying(track, playing, at);
                    await WriteJson(res, new { ok = true });
                    return;
                }

#if DEBUG
            case "debug/youtube-quality":
                await WriteJson(res, new { ok = await _youtube.SetQuality(int.Parse(req.QueryString["level"] ?? "3")) });
                return;

#if WINDOWS
            case "debug/taskbar" when _host is MainForm form:
                await WriteJson(res, new { attached = form.OnUi(() => form.TaskbarButtonsAttached), badge = form.OnUi(() => form.TaskbarBadgeShown), pinned = PinnedShortcut.Exists() });
                return;
#endif

            case "debug/cover":
                await WriteJson(res, new { url = await _discord.FindCover(req.QueryString["artist"] ?? "", req.QueryString["album"] ?? "") });
                return;
#endif

            case "discord/status":
                await WriteJson(res, new { status = _discord.Status, user = _discord.User, problem = _discord.Problem });
                return;

            case "open" when post:
                {
                    // Help links only. Anything else stays inside the app.
                    var url = body?["url"]?.GetValue<string>() ?? "";
                    bool allowed = url.StartsWith("https://developer.apple.com/", StringComparison.Ordinal)
                        || url.StartsWith("https://developer.spotify.com/", StringComparison.Ordinal)
                        || url.StartsWith("https://discord.com/developers/", StringComparison.Ordinal)
                        || url == "https://music.apple.com/account/settings"
                        || url.StartsWith("https://github.com/akaydevelop/TintMusicPlayer/releases/", StringComparison.Ordinal);
                    if (allowed) Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                    await WriteJson(res, new { ok = allowed });
                    return;
                }
        }

        res.StatusCode = 404;
    }

    async Task ServeSpotifyCallback(HttpListenerRequest req, HttpListenerResponse res)
    {
        var q = req.QueryString;
        var (ok, message) = await _spotify.CompleteCallback(q["code"], q["state"], q["error"]);
        var safe = WebUtility.HtmlEncode(message);
        var html = $$"""
            <!doctype html>
            <html><head><meta charset="utf-8"><title>Tint · Spotify</title>
            <style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#121417;color:#eef2ef;font:500 15px/1.5 system-ui,sans-serif;text-align:center;padding:24px}</style>
            </head><body><div><p>{{safe}}</p></div>
            <script>{{(ok ? "setTimeout(() => window.close(), 350);" : "")}}</script>
            </body></html>
            """;
        var bytes = Encoding.UTF8.GetBytes(html);
        res.StatusCode = ok ? 200 : 400;
        res.ContentType = "text/html; charset=utf-8";
        res.ContentLength64 = bytes.Length;
        await res.OutputStream.WriteAsync(bytes);
    }

    byte[] LibraryJson()
    {
        lock (_libraryJsonGate)
        {
            int version = _library.Version, count = _library.Protected;
            bool scanning = _library.Scanning;
            if (_libraryJson == null || version != _libraryJsonVersion || count != _libraryJsonProtected || scanning != _libraryJsonScanning)
            {
                _libraryJson = JsonSerializer.SerializeToUtf8Bytes(LibraryPayload(), Json);
                _libraryJsonVersion = version;
                _libraryJsonProtected = count;
                _libraryJsonScanning = scanning;
            }
            return _libraryJson;
        }
    }

    object LibraryPayload()
    {
        var tracks = _library.Tracks;
        return new
        {
            version = _library.Version,
            scanning = _library.Scanning,
            skippedProtected = _library.Protected,
            tracks = tracks.Select(t => new
            {
                id = t.Id,
                title = t.Title,
                artist = t.Artist,
                albumArtist = t.AlbumArtist,
                album = t.Album,
                genre = t.Genre,
                trackNo = t.TrackNo,
                discNo = t.DiscNo,
                year = t.Year,
                duration = Math.Round(t.Duration, 2),
                art = t.ArtKey,
                ext = Path.GetExtension(t.Path).TrimStart('.').ToLowerInvariant(),
                added = t.Added,
                playable = t.Playable,
                reason = t.Reason,
            }),
        };
    }

    /// <summary>What the page says is playing, or null when it is paused or stopped.</summary>
    static NowPlaying? ReadNowPlaying(JsonNode? body)
    {
        if (body is not JsonObject o || o["playing"]?.GetValue<bool>() != true) return null;
        var title = o["title"]?.GetValue<string>();
        if (string.IsNullOrWhiteSpace(title)) return null;

        // Discord fetches the cover itself, so only a public https address is any use to it.
        var art = o["art"]?.GetValue<string>();
        if (art != null && !(Uri.TryCreate(art, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps)) art = null;

        return new NowPlaying(
            title,
            o["artist"]?.GetValue<string>() ?? "",
            o["album"]?.GetValue<string>() ?? "",
            Math.Max(0, o["duration"]?.GetValue<double>() ?? 0),
            Math.Max(0, o["position"]?.GetValue<double>() ?? 0),
            art,
            DateTimeOffset.UtcNow);
    }

    /// <summary>The current song for the system's media controls, or null when the queue is empty.</summary>
    async Task<SystemTrack?> ReadSystemTrack(JsonNode? body)
    {
        if (body is not JsonObject o) return null;
        var title = o["title"]?.GetValue<string>();
        if (string.IsNullOrWhiteSpace(title)) return null;

        // A cover is either one of the library's own thumbnails or a public address at Apple.
        string? artFile = null, artUrl = null;
        if (o["artKey"]?.GetValue<string>() is { } key) artFile = await _library.ArtFile(key, 320);
        else if (o["artUrl"]?.GetValue<string>() is { } url && Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps) artUrl = url;

        return new SystemTrack(title, o["artist"]?.GetValue<string>() ?? "", o["album"]?.GetValue<string>() ?? "", artFile, artUrl);
    }

    object SettingsPayload() => new
    {
        folders = _settings.Folders,
        keepDark = _settings.KeepDark,
        coverBackdrop = _settings.CoverBackdrop,
        handleLinks = _settings.HandleLinks,
        handleAppLinks = _settings.HandleAppLinks,
        discord = new { enabled = _settings.DiscordEnabled, appId = _settings.DiscordAppId ?? "" },
        youtube = _settings.YouTubeEnabled,
        youtubePlayer = _settings.YouTubePlayer,
        spotify = new
        {
            enabled = _settings.SpotifyEnabled,
            clientId = _settings.SpotifyClientId ?? "",
            signedIn = _spotify.IsSignedIn,
        },
        pauseFadeMs = _settings.PauseFadeMs,
        shortSkip = _settings.ShortSkip,
        crossfadeMs = _settings.CrossfadeMs,
        cacheKeepDays = _settings.CacheKeepDays,
        mainService = _settings.MainService,
        welcomed = _settings.WelcomeDone,
        security = new
        {
            store = SecretStore.StoreLabel,
            warning = SecretStore.Warning,
        },
        apple = new
        {
            enabled = _settings.AppleEnabled,
            teamId = _settings.AppleTeamId ?? "",
            keyId = _settings.AppleKeyId ?? "",
            hasKey = !string.IsNullOrEmpty(_settings.ApplePrivateKeyProtected),
            hasToken = !string.IsNullOrEmpty(_settings.AppleRawTokenProtected),
            useWeb = _settings.AppleUseWebToken,
        },
    };

    readonly object _linkGate = new();
    readonly Queue<string> _pendingLinks = new();

    public void EnqueueLink(string? url)
    {
        if (!LinkHandler.IsMusicLink(url)) return;
        lock (_linkGate) _pendingLinks.Enqueue(url!.Trim());
    }

    string? TakePendingLink()
    {
        lock (_linkGate) return _pendingLinks.Count > 0 ? _pendingLinks.Dequeue() : null;
    }

    readonly object _collectionGate = new();

    /// <summary>The saved playlists, pins and tags. The page owns their shape; the host only keeps them.</summary>
    JsonNode ReadCollection()
    {
        lock (_collectionGate)
        {
            try { return JsonNode.Parse(File.ReadAllText(Paths.CollectionFile)) as JsonObject ?? new JsonObject(); }
            catch { return new JsonObject(); }
        }
    }

    JsonNode SaveCollection(JsonNode? body)
    {
        if (body is not JsonObject o) return ReadCollection();
        lock (_collectionGate)
        {
            try
            {
                var tmp = Paths.CollectionFile + ".tmp";
                File.WriteAllText(tmp, o.ToJsonString());
                File.Move(tmp, Paths.CollectionFile, overwrite: true);
            }
            catch
            {
                // Like settings: never take the player down over them.
            }
        }
        return o;
    }

    void ApplySettings(JsonNode? body)
    {
        if (body is not JsonObject o) return;
        bool foldersChanged = false;
        bool linksChanged = false;

        if (o["folders"] is JsonArray folders)
        {
            var next = folders.Select(f => f?.GetValue<string>() ?? "").Where(f => f.Length > 0 && Directory.Exists(f))
                .Distinct(StringComparer.OrdinalIgnoreCase).ToList();
            foldersChanged = !next.SequenceEqual(_settings.Folders, StringComparer.OrdinalIgnoreCase);
            _settings.Folders = next;
        }
        if (o["keepDark"] is JsonValue keepDark) _settings.KeepDark = keepDark.GetValue<bool>();
        if (o["coverBackdrop"] is JsonValue coverBackdrop) _settings.CoverBackdrop = coverBackdrop.GetValue<bool>();
        if (o["handleLinks"] is JsonValue handleLinks)
        {
            _settings.HandleLinks = handleLinks.GetValue<bool>();
            if (!_settings.HandleLinks) _settings.HandleAppLinks = false;
            linksChanged = true;
        }
        if (o["handleAppLinks"] is JsonValue handleAppLinks)
        {
            _settings.HandleAppLinks = _settings.HandleLinks && handleAppLinks.GetValue<bool>();
            linksChanged = true;
        }
        if (o["youtube"] is JsonValue youtube) _settings.YouTubeEnabled = youtube.GetValue<bool>();
        if (o["youtubePlayer"] is JsonValue youtubePlayer) _settings.YouTubePlayer = youtubePlayer.GetValue<string>() == "ytdlp" ? "ytdlp" : "page";
        if (o["spotifyEnabled"] is JsonValue spotifyOn) _settings.SpotifyEnabled = spotifyOn.GetValue<bool>();
        if (o["spotifyClientId"] is JsonValue spotifyId)
        {
            var value = spotifyId.GetValue<string>().Trim();
            if (!string.Equals(value, _settings.SpotifyClientId, StringComparison.Ordinal))
            {
                _spotify.SignOut();
                _settings.SpotifyClientId = value.Length > 0 ? value : null;
            }
        }
        if (o["forgetSpotify"] is JsonValue forgetSp && forgetSp.GetValue<bool>()) _spotify.Forget();
        if (o["pauseFadeMs"] is JsonValue pauseFade) _settings.PauseFadeMs = Math.Clamp(pauseFade.GetValue<int>(), 0, 1000);
        if (o["shortSkip"] is JsonValue instant) _settings.ShortSkip = instant.GetValue<bool>();
        if (o["crossfadeMs"] is JsonValue crossfade) _settings.CrossfadeMs = Math.Clamp(crossfade.GetValue<int>(), 0, 5000);
        if (o["cacheKeepDays"] is JsonValue keepDays)
        {
            _settings.CacheKeepDays = Math.Clamp(keepDays.GetValue<int>(), 0, 3650);
            if (_settings.CacheKeepDays > 0) PageCache.Clear(_settings.CacheKeepDays);
        }
        if (o["mainService"] is JsonValue main && main.GetValue<string>() is var service && service is "apple" or "youtube" or "spotify" or "pc")
            _settings.MainService = service;
        if (o["welcomed"] is JsonValue welcomed)
        {
            _settings.Welcomed = welcomed.GetValue<bool>();
            if (_settings.Welcomed == true) _settings.WelcomeSeen = Settings.WelcomeVersion;
        }
        if (o["appleEnabled"] is JsonValue appleOn) _settings.AppleEnabled = appleOn.GetValue<bool>();
        if (o["appleTeamId"] is JsonValue team) _settings.AppleTeamId = team.GetValue<string>().Trim();
        if (o["appleKeyId"] is JsonValue keyId) _settings.AppleKeyId = keyId.GetValue<string>().Trim();
        if (o["appleToken"] is JsonValue token)
        {
            var value = token.GetValue<string>().Trim();
            var old = _settings.AppleRawTokenProtected;
            _settings.AppleRawTokenProtected = value.Length == 0 ? null : Settings.Protect(value);
            Settings.Forget(old);
        }
        if (o["appleUseWeb"] is JsonValue useWeb) _settings.AppleUseWebToken = useWeb.GetValue<bool>();
        if (o["forgetApple"] is JsonValue forget && forget.GetValue<bool>())
        {
            _settings.AppleTeamId = _settings.AppleKeyId = null;
            Settings.Forget(_settings.ApplePrivateKeyProtected);
            Settings.Forget(_settings.AppleRawTokenProtected);
            _settings.ApplePrivateKeyProtected = _settings.AppleRawTokenProtected = null;
            _settings.AppleUseWebToken = false;
            _settings.AppleEnabled = true;
        }

        bool discordChanged = false;
        if (o["discordEnabled"] is JsonValue discordOn)
        {
            _settings.DiscordEnabled = discordOn.GetValue<bool>();
            discordChanged = true;
        }
        if (o["discordAppId"] is JsonValue discordId)
        {
            // Application IDs are long numbers. Anything else is a paste gone wrong, so it isn't kept.
            var value = discordId.GetValue<string>().Trim();
            _settings.DiscordAppId = value.Length is >= 15 and <= 22 && value.All(char.IsAsciiDigit) ? value : null;
            discordChanged = true;
        }

        _settings.Save();
        if (linksChanged) LinkHandler.Sync(_settings.HandleLinks, _settings.HandleAppLinks);
        if (foldersChanged) _library.Rescan();
        if (discordChanged) _discord.Reconfigure();
    }

    async Task<object> PickKey()
    {
        var file = await _host.PickKeyFile();
        if (file == null) return new { ok = false, cancelled = true };
        try
        {
            var info = new FileInfo(file);
            if (info.Length > 16 * 1024) throw new InvalidDataException("That file is too large to be a MusicKit key.");
            var pem = File.ReadAllText(file);
            AppleToken.Validate(pem);
            var previous = _settings.ApplePrivateKeyProtected;
            _settings.ApplePrivateKeyProtected = Settings.Protect(pem);
            Settings.Forget(previous);

            // Apple names the download AuthKey_<KeyID>.p8, so the Key ID can usually be filled in for free.
            string? keyId = null;
            var name = Path.GetFileNameWithoutExtension(file);
            if (name.StartsWith("AuthKey_", StringComparison.OrdinalIgnoreCase) && name.Length == 18)
            {
                keyId = name[8..];
                if (string.IsNullOrEmpty(_settings.AppleKeyId)) _settings.AppleKeyId = keyId;
            }
            _settings.Save();
            return new { ok = true, keyId };
        }
        catch (Exception ex)
        {
            return new { ok = false, error = "That doesn't look like a MusicKit private key (.p8). " + ex.Message };
        }
    }

    static Color? ParseColor(string? hex)
    {
        if (hex == null || hex.Length != 7 || hex[0] != '#') return null;
        return int.TryParse(hex.AsSpan(1), System.Globalization.NumberStyles.HexNumber, null, out var rgb)
            ? Color.FromArgb(255, (rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255)
            : null;
    }

    static async Task WriteJson(HttpListenerResponse res, object payload)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(payload, Json);
        res.ContentType = "application/json; charset=utf-8";
        res.ContentLength64 = bytes.Length;
        await res.OutputStream.WriteAsync(bytes);
    }

    public void Dispose()
    {
        try { _listener?.Close(); } catch { }
    }
}
