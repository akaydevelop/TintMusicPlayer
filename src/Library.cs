using System.Collections.Concurrent;
#if WINDOWS
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
#endif
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Tint;

sealed class Track
{
    public string Id { get; set; } = "";
    public string Path { get; set; } = "";
    public long Size { get; set; }
    public long MTime { get; set; }
    public long Added { get; set; }
    public string Title { get; set; } = "";
    public string Artist { get; set; } = "";
    public string? AlbumArtist { get; set; }
    public string? Album { get; set; }
    public string? Genre { get; set; }
    public int TrackNo { get; set; }
    public int DiscNo { get; set; }
    public int Year { get; set; }
    public double Duration { get; set; }
    public bool HasArt { get; set; }
    public string? ArtKey { get; set; }
    public string? ArtSource { get; set; }
    public bool Playable { get; set; } = true;
    public string? Reason { get; set; }
    /// <summary>Which version of <see cref="Library"/>'s tag reader filled this in. Older cache entries are read again.</summary>
    public int Reader { get; set; }
}

/// <summary>The music files on this PC: scanned once, cached, and kept fresh by folder watchers.</summary>
sealed partial class Library : IDisposable
{
    internal static readonly HashSet<string> AudioExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".mp3", ".m4a", ".m4b", ".aac", ".flac", ".wav", ".ogg", ".oga", ".opus", ".m4p",
    };

    static readonly string[] FolderArtNames = { "cover", "folder", "front", "album", "artwork" };
    static readonly HashSet<string> ImageExtensions = new(StringComparer.OrdinalIgnoreCase) { ".jpg", ".jpeg", ".png" };

    // An album with no picture in its files or beside them takes its cover from Apple's public
    // catalog by name (CoverLookup). Its ArtSource is this prefix, the artist and the album.
    const string OnlineArt = "online:";
    static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(15) };

    readonly Settings _settings;
    readonly object _gate = new();
    readonly List<FileSystemWatcher> _watchers = new();
    readonly System.Threading.Timer _debounce;
    readonly SemaphoreSlim _artGate = new(3);

    volatile Track[] _tracks = Array.Empty<Track>();
    Dictionary<string, Track> _byId = new();
    Dictionary<string, string> _artSources = new();
    ulong _fingerprint;
    readonly ConcurrentDictionary<string, DateTime> _onlineMisses = new();
    bool _scanning, _rescanQueued;

    /// <summary>Public covers found by album name, for albums without their own and for the Discord status.</summary>
    public CoverLookup Covers { get; } = new();

    public int Version { get; private set; }
    public int Protected { get; private set; }
    public int Done { get; private set; }
    public int Total { get; private set; }
    public bool Scanning { get { lock (_gate) return _scanning; } }
    public Track[] Tracks => _tracks;

    public Library(Settings settings)
    {
        _settings = settings;
        _debounce = new System.Threading.Timer(_ => Rescan(), null, Timeout.Infinite, Timeout.Infinite);
    }

    static Track[]? ReadCached()
    {
        try { return JsonSerializer.Deserialize<Track[]>(File.ReadAllBytes(Paths.LibraryFile)); }
        catch { return null; }
    }

    public void Start()
    {
        // Runs on the host's startup thread (Chrome host).
        var cached = ReadCached();
        if (cached != null) Publish(cached);
        Rescan();
    }

    /// <summary>Reads and deserializes the cached library off the caller's thread so window creation isn't held up.</summary>
    public async Task StartAsync()
    {
        var cached = await Task.Run(ReadCached).ConfigureAwait(false);
        if (cached != null) Publish(cached);
        Rescan();
    }

    public Track? Find(string id)
    {
        lock (_gate) return _byId.GetValueOrDefault(id);
    }

    public void Rescan()
    {
        lock (_gate)
        {
            if (_scanning) { _rescanQueued = true; return; }
            _scanning = true;
        }
        Task.Run(ScanLoop);
    }

    void ScanLoop()
    {
        while (true)
        {
            try { Scan(); }
            catch { /* a failed scan leaves the previous library in place */ }

            lock (_gate)
            {
                if (_rescanQueued) { _rescanQueued = false; continue; }
                // Version only advances when the tracks themselves change (Publish), so a scan that
                // finds nothing new doesn't make every client download and rebuild the whole library.
                _scanning = false;
                return;
            }
        }
    }

    void Scan()
    {
        var folders = _settings.Folders.ToArray();
        ResetWatchers(folders);

        var known = _tracks.ToDictionary(t => t.Path, StringComparer.OrdinalIgnoreCase);
        var files = new List<FileInfo>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var options = new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = true, AttributesToSkip = FileAttributes.System };
        foreach (var folder in folders)
        {
            if (!Directory.Exists(folder)) continue;
            foreach (var file in new DirectoryInfo(folder).EnumerateFiles("*", options))
            {
                if (AudioExtensions.Contains(file.Extension) && seen.Add(file.FullName))
                    files.Add(file);
            }
        }

        Total = files.Count;
        Done = 0;
        var bag = new ConcurrentBag<Track>();
        int protectedCount = 0, done = 0;

        Parallel.ForEach(files, new ParallelOptions { MaxDegreeOfParallelism = Math.Clamp(Environment.ProcessorCount / 2, 1, 4) }, file =>
        {
            try
            {
                if (file.Extension.Equals(".m4p", StringComparison.OrdinalIgnoreCase))
                {
                    // Subscription downloads are locked to Apple's own apps. They play through the Apple Music side instead.
                    Interlocked.Increment(ref protectedCount);
                    return;
                }

                var mtime = file.LastWriteTimeUtc.Ticks;
                if (known.TryGetValue(file.FullName, out var cached) && cached.Size == file.Length && cached.MTime == mtime && cached.Reader == ReaderVersion)
                {
                    bag.Add(cached);
                    return;
                }
                bag.Add(Read(file, mtime));
            }
            catch
            {
                // Unreadable file: skip it rather than fail the scan.
            }
            finally
            {
                Done = Interlocked.Increment(ref done);
            }
        });

        var tracks = bag.ToArray();
        // Canonical order keeps the fingerprint and the on-disk cache stable between scans.
        Array.Sort(tracks, (a, b) => string.CompareOrdinal(a.Id, b.Id));
        AssignArt(tracks);
        var fingerprint = Fingerprint(tracks, protectedCount);
        if (fingerprint == _fingerprint) return;

        Protected = protectedCount;
        Publish(tracks);

        try
        {
            var tmp = Paths.LibraryFile + ".tmp";
            File.WriteAllBytes(tmp, JsonSerializer.SerializeToUtf8Bytes(tracks));
            File.Move(tmp, Paths.LibraryFile, overwrite: true);
        }
        catch
        {
            // The cache only speeds up the next launch.
        }
    }

    /// <summary>Bump when <see cref="Read"/> learns to find more, so cached tracks are read again.</summary>
    const int ReaderVersion = 2;

    static Track Read(FileInfo file, long mtime)
    {
        var track = new Track
        {
            Id = Hash(file.FullName.ToLowerInvariant()),
            Path = file.FullName,
            Size = file.Length,
            MTime = mtime,
            Added = new DateTimeOffset(file.CreationTimeUtc).ToUnixTimeSeconds(),
            Title = CleanFileTitle(System.IO.Path.GetFileNameWithoutExtension(file.Name)),
            Artist = "Unknown artist",
            Reader = ReaderVersion,
        };

        try
        {
            using var tagged = TagLib.File.Create(file.FullName, TagLib.ReadStyle.Average | TagLib.ReadStyle.PictureLazy);
            var tag = tagged.Tag;
            // Some iTunes Store purchases arrive with only the "sort as" names filled in, so those stand in for the real ones.
            var title = FirstNonEmpty(tag.Title, tag.TitleSort);
            if (title != null) track.Title = title;
            track.Artist = FirstNonEmpty(tag.FirstPerformer, tag.FirstAlbumArtist, tag.FirstPerformerSort, tag.FirstAlbumArtistSort) ?? "Unknown artist";
            track.AlbumArtist = FirstNonEmpty(tag.FirstAlbumArtist, tag.FirstAlbumArtistSort);
            track.Album = FirstNonEmpty(tag.Album, tag.AlbumSort);
            track.Genre = FirstNonEmpty(tag.FirstGenre);
            track.TrackNo = (int)tag.Track;
            track.DiscNo = (int)tag.Disc;

            if (track.AlbumArtist == null && track.Album != null && string.IsNullOrWhiteSpace(tag.Album))
            {
                // Without an album artist, a guest on one song would split it into its own album.
                // Apple files purchases as <artist>\<album>\<song>, so the folders name the album's artist.
                var albumDir = file.Directory;
                if (albumDir?.Parent != null && string.Equals(albumDir.Name.TrimEnd('.', '_'), SafeFolderName(track.Album), StringComparison.OrdinalIgnoreCase))
                    track.AlbumArtist = albumDir.Parent.Name;
            }
            track.Year = (int)tag.Year;
            track.HasArt = tag.Pictures.Length > 0;

            var props = tagged.Properties;
            if (props != null)
            {
                track.Duration = props.Duration.TotalSeconds;
                var codecs = string.Join(" ", props.Codecs.Where(c => c != null).Select(c => c.Description)).ToLowerInvariant();
                if (codecs.Contains("(drms)"))
                {
                    track.Playable = false;
                    track.Reason = "Protected by Apple. Play it from Apple Music instead.";
                }
                else if (codecs.Contains("(alac)"))
                {
                    track.Playable = false;
                    track.Reason = "Apple Lossless files can't be played yet.";
                }
            }
        }
        catch
        {
            // Tags are optional. The file name stands in for the title.
        }

        if (track.TrackNo == 0)
        {
            // "05 Caramel" or "1-05 Caramel": the number in front is the track's place on the album.
            var m = TrackPrefixRegex().Match(System.IO.Path.GetFileNameWithoutExtension(file.Name));
            if (m.Success)
            {
                track.TrackNo = int.Parse(m.Groups[2].Value);
                if (track.DiscNo == 0 && m.Groups[1].Success) track.DiscNo = int.Parse(m.Groups[1].Value);
            }
        }
        return track;
    }

    /// <summary>A name as Apple shortens it for a folder: characters Windows refuses become underscores.</summary>
    static string SafeFolderName(string name)
    {
        var bad = System.IO.Path.GetInvalidFileNameChars();
        return new string(name.Select(c => Array.IndexOf(bad, c) >= 0 ? '_' : c).ToArray()).TrimEnd('.', ' ', '_');
    }

    /// <summary>
    /// Gives every track in an album folder the same artwork, from embedded pictures or a cover image
    /// beside the files, or failing both, the album's cover found online when it is first shown.
    /// </summary>
    static void AssignArt(Track[] tracks)
    {
        foreach (var group in tracks.GroupBy(t => (Dir: System.IO.Path.GetDirectoryName(t.Path) ?? "", Album: t.Album ?? ""), new DirAlbumComparer()))
        {
            string? source = group.OrderBy(t => t.DiscNo).ThenBy(t => t.TrackNo).FirstOrDefault(t => t.HasArt)?.Path;
            if (source == null && group.Key.Dir.Length > 0)
            {
                try
                {
                    source = Directory.EnumerateFiles(group.Key.Dir)
                        .Where(f => ImageExtensions.Contains(System.IO.Path.GetExtension(f)))
                        .OrderBy(f => Array.IndexOf(FolderArtNames, System.IO.Path.GetFileNameWithoutExtension(f).ToLowerInvariant()) is var i && i >= 0 ? i : 99)
                        .FirstOrDefault();
                }
                catch { }
            }

            string? key = null;
            if (source != null)
            {
                long stamp = 0;
                try { stamp = File.GetLastWriteTimeUtc(source).Ticks; } catch { }
                key = Hash(source.ToLowerInvariant() + "|" + stamp);
            }
            else if (group.Key.Album.Length > 0)
            {
                var first = group.First();
                var artist = first.AlbumArtist ?? first.Artist;
                if (artist == "Unknown artist") artist = "";
                source = OnlineArt + artist + "\n" + group.Key.Album;
                key = Hash(source.ToLowerInvariant());
            }
            foreach (var t in group)
            {
                t.ArtKey = key;
                t.ArtSource = source;
            }
        }
    }

    sealed class DirAlbumComparer : IEqualityComparer<(string Dir, string Album)>
    {
        public bool Equals((string Dir, string Album) a, (string Dir, string Album) b) =>
            string.Equals(a.Dir, b.Dir, StringComparison.OrdinalIgnoreCase) && string.Equals(a.Album, b.Album, StringComparison.Ordinal);
        public int GetHashCode((string Dir, string Album) v) =>
            HashCode.Combine(StringComparer.OrdinalIgnoreCase.GetHashCode(v.Dir), v.Album);
    }

    void Publish(Track[] tracks)
    {
        var byId = new Dictionary<string, Track>(tracks.Length);
        var art = new Dictionary<string, string>();
        foreach (var t in tracks)
        {
            byId[t.Id] = t;
            if (t.ArtKey != null && t.ArtSource != null) art[t.ArtKey] = t.ArtSource;
        }
        lock (_gate)
        {
            _tracks = tracks;
            _byId = byId;
            _artSources = art;
            _fingerprint = Fingerprint(tracks, Protected);
            Version++;
        }
    }

    static ulong Fingerprint(Track[] tracks, int protectedCount)
    {
        ulong hash = 14695981039346656037UL;
        void Bytes(string? s)
        {
            if (s != null) foreach (char c in s) { hash ^= c; hash *= 1099511628211UL; }
            hash ^= 0xFF; hash *= 1099511628211UL;
        }
        void Number(long n) { hash ^= unchecked((ulong)n); hash *= 1099511628211UL; }

        Number(tracks.Length);
        foreach (var t in tracks)
        {
            Bytes(t.Id); Bytes(t.Path); Number(t.Size); Number(t.MTime); Number(t.Added);
            Bytes(t.Title); Bytes(t.Artist); Bytes(t.AlbumArtist); Bytes(t.Album); Bytes(t.Genre);
            Number(t.TrackNo); Number(t.DiscNo); Number(t.Year);
            Number(BitConverter.DoubleToInt64Bits(t.Duration)); Number(t.HasArt ? 1 : 0);
            Bytes(t.ArtKey); Bytes(t.ArtSource); Number(t.Playable ? 1 : 0); Bytes(t.Reason); Number(t.Reader);
        }
        Number(protectedCount);
        return hash;
    }

    [System.Text.RegularExpressions.GeneratedRegex(@"^(?:(\d{1,2})-)?(\d{1,3})[ ._-]")]
    private static partial System.Text.RegularExpressions.Regex TrackPrefixRegex();

    // ---- artwork -------------------------------------------------------------------------------

    public static int SnapArtSize(int requested) => requested <= 128 ? 96 : requested <= 400 ? 320 : 640;

    /// <summary>Returns the path of a cached JPEG thumbnail for an album cover, creating it on first use.</summary>
    public async Task<string?> ArtFile(string key, int size)
    {
        if (key.Length != 16 || !key.All(Uri.IsHexDigit)) return null;
        size = SnapArtSize(size);
        var file = System.IO.Path.Combine(Paths.Art, $"{key}_{size}.jpg");
        if (File.Exists(file)) return file;

        string? source;
        lock (_gate) source = _artSources.GetValueOrDefault(key);
        if (source == null) return null;

        if (source.StartsWith(OnlineArt, StringComparison.Ordinal) &&
            _onlineMisses.TryGetValue(key, out var missed) && DateTime.UtcNow - missed < TimeSpan.FromMinutes(10)) return null;

        await _artGate.WaitAsync();
        try
        {
            if (File.Exists(file)) return file;
            byte[]? data = null;
            if (source.StartsWith(OnlineArt, StringComparison.Ordinal))
            {
                var (artist, album) = source[OnlineArt.Length..].Split('\n') is [var a, var b] ? (a, b) : ("", "");
                var url = await Covers.Find(artist, album);
                if (url == null) { _onlineMisses[key] = DateTime.UtcNow; return null; }
                try { data = await Http.GetByteArrayAsync(url.Replace("512x512", "640x640")); }
                catch { _onlineMisses[key] = DateTime.UtcNow; return null; }
            }
            else if (ImageExtensions.Contains(System.IO.Path.GetExtension(source)))
            {
                data = await File.ReadAllBytesAsync(source);
            }
            else
            {
                using var tagged = TagLib.File.Create(source, TagLib.ReadStyle.Average);
                var picture = tagged.Tag.Pictures.FirstOrDefault(p => p.Type == TagLib.PictureType.FrontCover) ?? tagged.Tag.Pictures.FirstOrDefault();
                data = picture?.Data?.Data;
            }
            if (data == null || data.Length == 0) return null;

            var thumbnail = await Thumbnail(data, size);
            if (thumbnail == null || thumbnail.Length == 0) return null;
            var tmp = file + "." + Environment.CurrentManagedThreadId + ".tmp";
            await File.WriteAllBytesAsync(tmp, thumbnail);
            File.Move(tmp, file, overwrite: true);
            return file;
        }
        catch
        {
            return null;
        }
        finally
        {
            _artGate.Release();
        }
    }

    /// <summary>
    /// Makes a JPEG thumbnail. Elsewhere than Windows there is no GDI+ to draw it with; there the
    /// host does it (the Chrome build has the browser draw it, see ChromeHost.Thumbnail).
    /// </summary>
    public Func<byte[], int, Task<byte[]?>>? Thumbnailer { get; set; }

    Task<byte[]?> Thumbnail(byte[] data, int size)
    {
#if WINDOWS
        return Task.FromResult<byte[]?>(DrawThumbnail(data, size));
#else
        return Thumbnailer?.Invoke(data, size) ?? Task.FromResult<byte[]?>(null);
#endif
    }

#if WINDOWS
    static byte[] DrawThumbnail(byte[] data, int size)
    {
        using var input = new MemoryStream(data);
        using var source = Image.FromStream(input);
        var scale = Math.Min(1.0, (double)size / Math.Min(source.Width, source.Height));
        int w = Math.Max(1, (int)Math.Round(source.Width * scale)), h = Math.Max(1, (int)Math.Round(source.Height * scale));

        using var bitmap = new Bitmap(w, h, PixelFormat.Format24bppRgb);
        using (var g = Graphics.FromImage(bitmap))
        {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;
            using var wrap = new ImageAttributes();
            wrap.SetWrapMode(WrapMode.TileFlipXY);
            g.DrawImage(source, new Rectangle(0, 0, w, h), 0, 0, source.Width, source.Height, GraphicsUnit.Pixel, wrap);
        }

        var jpeg = ImageCodecInfo.GetImageEncoders().First(c => c.FormatID == ImageFormat.Jpeg.Guid);
        using var parameters = new EncoderParameters(1);
        parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 88L);
        using var output = new MemoryStream();
        bitmap.Save(output, jpeg, parameters);
        return output.ToArray();
    }
#endif

    // ---- watching ------------------------------------------------------------------------------

    void ResetWatchers(string[] folders)
    {
        lock (_watchers)
        {
            foreach (var w in _watchers) w.Dispose();
            _watchers.Clear();
            foreach (var folder in folders)
            {
                if (!Directory.Exists(folder)) continue;
                try
                {
                    var w = new FileSystemWatcher(folder)
                    {
                        IncludeSubdirectories = true,
                        NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size,
                    };
                    FileSystemEventHandler changed = (_, e) =>
                    {
                        if (e.FullPath.EndsWith(".tmp", StringComparison.OrdinalIgnoreCase) || !WatchedFile(e.FullPath)) return;
                        _debounce.Change(4000, Timeout.Infinite);
                    };
                    w.Created += changed;
                    w.Deleted += changed;
                    w.Changed += changed;
                    w.Renamed += (_, e) =>
                    {
                        if (WatchedFile(e.FullPath) || WatchedFile(e.OldFullPath)) _debounce.Change(4000, Timeout.Infinite);
                    };
                    w.EnableRaisingEvents = true;
                    _watchers.Add(w);
                }
                catch
                {
                    // Some drives can't be watched. "Scan again" in Settings still works.
                }
            }
        }
    }

    // ---- helpers -------------------------------------------------------------------------------

    static bool WatchedFile(string path)
    {
        var ext = System.IO.Path.GetExtension(path);
        return string.IsNullOrEmpty(ext) || AudioExtensions.Contains(ext) || ImageExtensions.Contains(ext);
    }

    static string? FirstNonEmpty(params string?[] values) =>
        values.FirstOrDefault(v => !string.IsNullOrWhiteSpace(v))?.Trim();

    /// <summary>"03 Song name" → "Song name", for files without tags.</summary>
    static string CleanFileTitle(string name)
    {
        int i = 0;
        while (i < name.Length && char.IsDigit(name[i])) i++;
        if (i is > 0 and <= 3 && i < name.Length && (name[i] is ' ' or '.' or '-' or '_'))
        {
            var rest = name[i..].TrimStart(' ', '.', '-', '_');
            if (rest.Length > 0) return rest;
        }
        return name;
    }

    static string Hash(string value) =>
        Convert.ToHexString(SHA1.HashData(Encoding.UTF8.GetBytes(value)), 0, 8).ToLowerInvariant();

    public void Dispose()
    {
        _debounce.Dispose();
        lock (_watchers)
        {
            foreach (var w in _watchers) w.Dispose();
            _watchers.Clear();
        }
    }
}
