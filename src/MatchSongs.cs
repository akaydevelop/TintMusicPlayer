namespace Tint;

/// <summary>Songs received from another PC in a Tint Match, kept under Music/Tint Match.</summary>
static class MatchSongs
{
    public const long MaxBytes = 128L * 1024 * 1024;

    public static string Folder
    {
        get
        {
            var music = Environment.GetFolderPath(Environment.SpecialFolder.MyMusic);
            if (string.IsNullOrEmpty(music))
                music = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Music");
            return Directory.CreateDirectory(Path.Combine(music, "Tint Match")).FullName;
        }
    }

    /// <summary>A safe file name with an audio extension, or null for anything else.</summary>
    public static string? FileName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name)) return null;
        var file = Path.GetFileName(name.Trim().Replace('\\', '/').Split('/').Last());
        var ext = Path.GetExtension(file).ToLowerInvariant();
        if (ext == ".m4p" || !Library.AudioExtensions.Contains(ext)) return null;
        var bad = Path.GetInvalidFileNameChars();
        var stem = new string(Path.GetFileNameWithoutExtension(file)
            .Select(c => c == '/' || c == '\\' || bad.Contains(c) || c < ' ' ? ' ' : c).ToArray());
        stem = string.Join(' ', stem.Split(' ', StringSplitOptions.RemoveEmptyEntries)).Trim().TrimEnd('.', ' ');
        if (stem.Length == 0) stem = "Song";
        if (stem.Length > 120) stem = stem[..120].TrimEnd('.', ' ');
        return stem + ext;
    }

    /// <summary>Streams a received song into the folder and returns the final path.</summary>
    public static async Task<string> Save(Stream body, string fileName, long declaredLength)
    {
        var clean = FileName(fileName) ?? throw new InvalidDataException("That file isn't a supported audio file.");
        if (declaredLength > MaxBytes) throw new InvalidDataException("That song is too large to receive.");

        var folder = Folder;
        var tmp = Path.Combine(folder, ".receive-" + Guid.NewGuid().ToString("N") + ".part");
        long total = 0;
        try
        {
            await using (var output = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                64 * 1024, FileOptions.Asynchronous))
            {
                var buffer = new byte[64 * 1024];
                int read;
                while ((read = await body.ReadAsync(buffer)) > 0)
                {
                    total += read;
                    if (total > MaxBytes) throw new InvalidDataException("That song is too large to receive.");
                    await output.WriteAsync(buffer.AsMemory(0, read));
                }
            }
            if (total == 0) throw new InvalidDataException("The song arrived empty.");

            var stem = Path.GetFileNameWithoutExtension(clean);
            var ext = Path.GetExtension(clean);
            for (int n = 1; ; n++)
            {
                var path = Path.Combine(folder, n == 1 ? clean : $"{stem} ({n}){ext}");
                try
                {
                    File.Move(tmp, path);
                    return path;
                }
                catch (IOException) when (File.Exists(path))
                {
                    // Same song name already there: try the next numbered name.
                }
            }
        }
        catch
        {
            try { File.Delete(tmp); } catch { /* already moved or gone */ }
            throw;
        }
    }
}
