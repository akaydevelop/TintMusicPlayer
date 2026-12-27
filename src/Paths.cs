namespace Tint;

static class Paths
{
    /// <summary>
    /// Where Tint keeps its settings, library and caches: %LOCALAPPDATA%\Tint on Windows,
    /// ~/.local/share/Tint on Linux. TINT_DATA points it elsewhere, for trying a build out
    /// without touching the settings of the copy in daily use.
    /// </summary>
    public static readonly string Data = Private(Directory.CreateDirectory(
        Environment.GetEnvironmentVariable("TINT_DATA") is { Length: > 0 } custom
            ? custom
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolderOption.Create), "Tint")).FullName);

    /// <summary>
    /// The folder holds sign-ins (YouTube's cookies, Apple's tokens). On Windows the profile folder
    /// is the person's own already; elsewhere it is made so here.
    /// </summary>
    static string Private(string folder)
    {
        RestrictFolder(folder);
        return folder;
    }

    /// <summary>On Linux, makes a folder readable and writable by its owner alone.</summary>
    public static void RestrictFolder(string folder)
    {
        if (OperatingSystem.IsWindows()) return;
        try { File.SetUnixFileMode(folder, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute); }
        catch { /* a folder Tint doesn't own (TINT_DATA): leave it be */ }
    }

    /// <summary>On Linux, makes a file readable and writable by its owner alone (0600).</summary>
    public static void Restrict(string file)
    {
        if (OperatingSystem.IsWindows()) return;
        try { File.SetUnixFileMode(file, UnixFileMode.UserRead | UnixFileMode.UserWrite); }
        catch { }
    }

    public static readonly string Art = Directory.CreateDirectory(Path.Combine(Data, "art")).FullName;
    public static readonly string WebViewData = Path.Combine(Data, "WebView2");
    /// <summary>The browser profile of the Chrome-hosted build: its own, never the person's everyday one.</summary>
    public static readonly string BrowserData = Path.Combine(Data, "browser");
    /// <summary>A second profile, only for Google's sign-in, which Google refuses in a browser Tint drives. Deleted once the sign-in is copied out.</summary>
    public static readonly string SignInData = Path.Combine(Data, "google-signin");
    public static readonly string SettingsFile = Path.Combine(Data, "settings.json");
    public static readonly string LibraryFile = Path.Combine(Data, "library.json");
    /// <summary>Playlists saved in Tint, with their pins and tags (collection.js keeps the shape).</summary>
    public static readonly string CollectionFile = Path.Combine(Data, "collection.json");

    /// <summary>The folder the UI is served from. In dev mode this is the source tree, so edits show up on reload.</summary>
    public static string WebRoot(bool dev)
    {
        if (dev)
        {
            for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
            {
                if (File.Exists(Path.Combine(dir.FullName, "Tint.csproj")))
                    return Path.Combine(dir.FullName, "wwwroot");
            }
        }
        return Path.Combine(AppContext.BaseDirectory, "wwwroot");
    }
}
