using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Tint;

sealed class Settings
{
    public List<string> Folders { get; set; } = new();
    public bool FoldersInitialized { get; set; }
    public bool KeepDark { get; set; }
    public bool CoverBackdrop { get; set; }
    /// <summary>Opt-in test feature: register tint:// protocol handler so other apps can open links in Tint.</summary>
    public bool HandleLinks { get; set; }
    /// <summary>Opt-in test feature: also handle spotify:, music:, and itmss: links in Tint.</summary>
    public bool HandleAppLinks { get; set; }

    public string? AppleTeamId { get; set; }
    public string? AppleKeyId { get; set; }
    /// <summary>The MusicKit .p8 private key, kept with Protect.</summary>
    public string? ApplePrivateKeyProtected { get; set; }
    /// <summary>A ready-made developer token pasted by the user, kept with Protect.</summary>
    public string? AppleRawTokenProtected { get; set; }

    /// <summary>Include your Apple Music library and catalog in Home, Albums, Songs, Playlists and Search.</summary>
    public bool AppleEnabled { get; set; } = true;
    /// <summary>Use the token Apple's own web player ships with, for people without a developer key.</summary>
    public bool AppleUseWebToken { get; set; }

    public bool DiscordEnabled { get; set; }
    /// <summary>The ID of the Discord application whose name appears after "Listening to".</summary>
    public string? DiscordAppId { get; set; }

    /// <summary>Search YouTube Music's catalog and play from it (through yt-dlp).</summary>
    public bool YouTubeEnabled { get; set; }
    /// <summary>"page" plays YouTube songs in the site's own player, kept open out of sight; "ytdlp" always fetches them with yt-dlp.</summary>
    public string YouTubePlayer { get; set; } = "page";

    /// <summary>Search Spotify's catalog, browse library and play natively with Spotify Premium.</summary>
    public bool SpotifyEnabled { get; set; }
    /// <summary>Client ID from the user's Spotify Developer Dashboard app (PKCE, no secret needed).</summary>
    public string? SpotifyClientId { get; set; }
    /// <summary>OAuth refresh token for Spotify, kept with Protect.</summary>
    public string? SpotifyRefreshTokenProtected { get; set; }

    /// <summary>How long playing and pausing fade in and out, in milliseconds (0 cuts straight away).</summary>
    public int PauseFadeMs { get; set; } = 150;
    /// <summary>How long a skipped song fades into the next, in milliseconds (0 cuts straight away).</summary>
    public bool ShortSkip { get; set; } = true;
    public int CrossfadeMs { get; set; } = 800;

    /// <summary>Saved copies of pages not opened or played from for this many days are forgotten (0 keeps them).</summary>
    public int CacheKeepDays { get; set; } = 30;

    /// <summary>Where the music mostly comes from: "apple", "youtube" or "pc". Songs from elsewhere are looked for there first.</summary>
    public string MainService { get; set; } = "";
    /// <summary>Whether the first-run welcome was answered. Null in settings from before it existed.</summary>
    public bool? Welcomed { get; set; }
    /// <summary>Which welcome was last answered. Raising <see cref="WelcomeVersion"/> shows the welcome once more to everyone.</summary>
    public int WelcomeSeen { get; set; }
    public const int WelcomeVersion = 1;

    /// <summary>Whether the welcome is done with: answered, and in its current form.</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public bool WelcomeDone => Welcomed == true && WelcomeSeen >= WelcomeVersion;

    public int[]? Bounds { get; set; }
    public bool Maximized { get; set; }

    static readonly JsonSerializerOptions Json = new() { WriteIndented = true };
    readonly object _gate = new();

    public static Settings Load()
    {
        Settings s;
        bool fresh = !File.Exists(Paths.SettingsFile);
        try
        {
            s = JsonSerializer.Deserialize<Settings>(File.ReadAllText(Paths.SettingsFile), Json) ?? new Settings();
        }
        catch
        {
            s = new Settings();
        }

        if (!s.FoldersInitialized)
        {
            var music = Environment.GetFolderPath(Environment.SpecialFolder.MyMusic);
            // Windows: where iTunes and Apple Music keep their files. Elsewhere: the Music folder itself.
            var candidates = OperatingSystem.IsWindows() ? new[] { @"iTunes\iTunes Media", @"Apple Music\Media" } : new[] { "" };
            foreach (var candidate in candidates)
            {
                var path = Path.Combine(music, candidate).TrimEnd(Path.DirectorySeparatorChar);
                if (music.Length > 0 && Directory.Exists(path) && !s.Folders.Contains(path, StringComparer.OrdinalIgnoreCase))
                    s.Folders.Add(path);
            }
            s.FoldersInitialized = true;
            s.Save();
        }

        // Someone already using Tint isn't welcomed again; their main service is read from their setup.
        if (s.Welcomed is null)
        {
            s.Welcomed = !fresh;
            if (!fresh && s.MainService.Length == 0)
            {
                bool apple = s.AppleEnabled && (s.AppleUseWebToken || !string.IsNullOrEmpty(s.AppleRawTokenProtected) || !string.IsNullOrEmpty(s.ApplePrivateKeyProtected));
                s.MainService = apple ? "apple" : s.YouTubeEnabled ? "youtube" : "pc";
            }
            s.Save();
        }
        return s;
    }

    public void Save()
    {
        lock (_gate)
        {
            try
            {
                var tmp = Paths.SettingsFile + ".tmp";
                File.WriteAllText(tmp, JsonSerializer.Serialize(this, Json));
                File.Move(tmp, Paths.SettingsFile, overwrite: true);
            }
            catch
            {
                // Settings are a convenience; never take the player down over them.
            }
        }
    }

    // Kept stored values readable as what they are: "plain:" marks one that only file permissions guard.
    const string Plain = "plain:";

    /// <summary>
    /// On Windows, encrypted for the current Windows user (DPAPI). Linux has nothing built in to match
    /// it, so there the value is only encoded, and guarded by Tint's data folder being readable by
    /// its owner alone (see Paths).
    /// </summary>
    public static string Protect(string plain)
    {
#if WINDOWS
        return Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(plain), null, DataProtectionScope.CurrentUser));
#else
        return Plain + Convert.ToBase64String(Encoding.UTF8.GetBytes(plain));
#endif
    }

    public static string? Unprotect(string? stored)
    {
        if (string.IsNullOrEmpty(stored)) return null;
        try
        {
            if (stored.StartsWith(Plain, StringComparison.Ordinal))
                return Encoding.UTF8.GetString(Convert.FromBase64String(stored[Plain.Length..]));
#if WINDOWS
            return Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(stored), null, DataProtectionScope.CurrentUser));
#else
            return null;
#endif
        }
        catch
        {
            return null;
        }
    }
}
