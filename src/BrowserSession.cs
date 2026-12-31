using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;

namespace Tint;

/// <summary>One cookie of a YouTube or Google sign-in, as Tint passes it to the host and to yt-dlp's keeping.</summary>
sealed record SessionCookie(string Domain, string Path, bool Secure, bool HttpOnly, long Expires, string Name, string Value);

/// <summary>
/// A problem with reading or importing a sign-in that the person can act on. The message is shown
/// as it is, so it never holds a cookie's value (nor anything read from one).
/// </summary>
sealed class CookieImportException(string message) : Exception(message);

/// <summary>Which cookies Tint will take from anywhere but its own browser: YouTube's and Google's, and nothing else.</summary>
static class CookieAllowlist
{
    public static bool Allowed(string? host)
    {
        if (string.IsNullOrWhiteSpace(host)) return false;
        var h = host.Trim().TrimStart('.').ToLowerInvariant();
        return h is "youtube.com" or "google.com" || h.EndsWith(".youtube.com", StringComparison.Ordinal) || h.EndsWith(".google.com", StringComparison.Ordinal);
    }

    public static bool IsSessionCookie(string name) => name is "SAPISID" or "__Secure-3PAPISID";

    /// <summary>
    /// The one gate every source goes through: only allowed hosts, sane text (a tab or a line break
    /// would forge lines in yt-dlp's cookie file), none already expired, and a real sign-in among them.
    /// </summary>
    public static List<SessionCookie> Finish(IEnumerable<SessionCookie> cookies, string noSessionMessage)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var kept = new Dictionary<string, SessionCookie>();
        foreach (var c in cookies)
        {
            if (!Allowed(c.Domain) || c.Name.Length == 0 || !c.Path.StartsWith('/')) continue;
            if (Unsafe(c.Domain) || Unsafe(c.Path) || Unsafe(c.Name) || Unsafe(c.Value)) continue;
            if (c.Expires > 0 && c.Expires <= now) continue;
            if (kept.Count >= 500) break;
            kept[c.Domain.ToLowerInvariant() + "\t" + c.Path + "\t" + c.Name] = c with { Domain = c.Domain.ToLowerInvariant() };
        }
        if (!kept.Values.Any(c => IsSessionCookie(c.Name))) throw new CookieImportException(noSessionMessage);
        return kept.Values.ToList();
    }

    static bool Unsafe(string s) => s.Any(ch => ch is '\t' or '\r' or '\n' or '\0' || char.IsControl(ch));
}

/// <summary>Reads a Netscape cookies.txt (what browser extensions and yt-dlp export).</summary>
static class NetscapeCookies
{
    public const int MaxBytes = 2 * 1024 * 1024;
    public const int MaxLines = 20000;
    public const string NoSession = "That file has no YouTube sign-in in it (no SAPISID or __Secure-3PAPISID cookie for youtube.com or google.com). Export it again while signed in to music.youtube.com.";

    public static List<SessionCookie> ParseFile(string path)
    {
        FileInfo info;
        try { info = new FileInfo(path); } catch { throw new CookieImportException("Tint couldn't open that file."); }
        if (!info.Exists) throw new CookieImportException("That file doesn't exist any more.");
        if (info.Length > MaxBytes) throw new CookieImportException("That file is too big to be a cookies.txt (over 2 MB). Export only YouTube's cookies.");
        byte[] bytes;
        try { bytes = File.ReadAllBytes(path); }
        catch { throw new CookieImportException("Tint couldn't read that file."); }
        return Parse(bytes);
    }

    public static List<SessionCookie> Parse(byte[] bytes)
    {
        if (bytes.Length > MaxBytes) throw new CookieImportException("That file is too big to be a cookies.txt (over 2 MB). Export only YouTube's cookies.");
        if (Array.IndexOf(bytes, (byte)0) >= 0) throw new CookieImportException("That isn't a cookies.txt: it looks like a binary file.");
        return Parse(Encoding.UTF8.GetString(bytes));
    }

    public static List<SessionCookie> Parse(string text)
    {
        var lines = text.Split('\n');
        if (lines.Length > MaxLines) throw new CookieImportException("That file has too many lines to be a cookies.txt. Export only YouTube's cookies.");
        var found = new List<SessionCookie>();
        var bad = 0;
        foreach (var raw in lines)
        {
            var line = raw.TrimEnd('\r');
            if (line.Trim().Length == 0) continue;
            var httpOnly = false;
            if (line.StartsWith("#HttpOnly_", StringComparison.Ordinal)) { httpOnly = true; line = line[10..]; }
            else if (line.StartsWith('#')) continue;
            var cookie = ParseLine(line, httpOnly);
            if (cookie == null) bad++; else found.Add(cookie);
        }
        if (found.Count == 0)
            throw new CookieImportException("That doesn't look like a cookies.txt in Netscape format (seven columns separated by tabs). Export it again with a cookies.txt extension.");
        return CookieAllowlist.Finish(found, NoSession);
    }

    static SessionCookie? ParseLine(string line, bool httpOnly)
    {
        var parts = line.Split('\t');
        if (parts.Length < 6) parts = Regex.Split(line.Trim(), @"\s+", RegexOptions.None, TimeSpan.FromMilliseconds(200));
        if (parts.Length is < 6 or > 7 && !(parts.Length > 7 && Regex.IsMatch(line, @"\s"))) return null;
        if (parts.Length > 7) parts = [..parts.Take(6), string.Join(" ", parts.Skip(6))];
        var domain = parts[0].Trim();
        var subdomains = parts[1].Trim().Equals("TRUE", StringComparison.OrdinalIgnoreCase);
        if (domain.Length == 0 || (!subdomains && !parts[1].Trim().Equals("FALSE", StringComparison.OrdinalIgnoreCase))) return null;
        var path = parts[2].Trim();
        var secure = parts[3].Trim().Equals("TRUE", StringComparison.OrdinalIgnoreCase);
        if (!secure && !parts[3].Trim().Equals("FALSE", StringComparison.OrdinalIgnoreCase)) return null;
        if (!long.TryParse(parts[4].Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var expires)) return null;
        var name = parts[5].Trim();
        var value = parts.Length == 7 ? parts[6] : "";
        if (subdomains && !domain.StartsWith('.')) domain = "." + domain;
        if (expires > 253402300799) expires = 0;
        return new SessionCookie(domain, path, secure, httpOnly, expires, name, value);
    }
}

/// <summary>Everything about the machine that reading a browser's sign-in depends on, so tests can stand in for it.</summary>
sealed class SessionEnvironment
{
    public bool Windows;
    public bool Kde;
    public string Home = "";
    public string ConfigHome = "";
    public string AppData = "";
    public string LocalAppData = "";
    public string TempRoot = "";
    /// <summary>The default browser's desktop-file id (Linux) or ProgId (Windows); null when it can't be told.</summary>
    public Func<string?> DefaultBrowser = () => null;
    /// <summary>The secret a Chromium on Linux keeps its cookie key in (Secret Service). variant is "v10" or "v11"; null when there is none to be had.</summary>
    public Func<string, string, string?> ChromiumPassword = (_, _) => null;
    /// <summary>The same secret from KWallet: (folder, entry). Null when the wallet is closed, missing or can't be asked.</summary>
    public Func<string, string, string?> KWalletPassword = (_, _) => null;

    public static SessionEnvironment Real()
    {
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        return new SessionEnvironment
        {
            Windows = OperatingSystem.IsWindows(),
            Kde = (Environment.GetEnvironmentVariable("XDG_CURRENT_DESKTOP") ?? "").Contains("KDE", StringComparison.OrdinalIgnoreCase),
            Home = home,
            ConfigHome = Environment.GetEnvironmentVariable("XDG_CONFIG_HOME") is { Length: > 0 } x ? x : Path.Combine(home, ".config"),
            AppData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            LocalAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            TempRoot = Path.GetTempPath(),
            DefaultBrowser = BrowserSession.DetectDefaultBrowser,
            ChromiumPassword = BrowserSession.KeyringPassword,
            KWalletPassword = BrowserSession.KWalletPassword,
        };
    }
}

/// <summary>One browser Tint knows about. Paths start with ~ (home), $CFG (XDG config), $APPDATA or $LOCAL.</summary>
sealed record BrowserDef(string Id, string Name, string Family, string[] Hints, string[] LinuxRoots, string[] WindowsRoots, string[] KeyringApps, string Product);

/// <summary>What the browser menu shows for one browser: found or not, and whether Tint can really read it here.</summary>
sealed record BrowserInfo(string Id, string Name, string Family, string Status, string Note, bool Default);

sealed record BrowserList(List<BrowserInfo> Browsers, string? Default);

/// <summary>
/// "Use browser session": one read of one browser's YouTube/Google cookies, only when the person
/// asks for it. The profile is never written to (its cookie database is copied to a private
/// temporary folder that is deleted right after), nothing but youtube.com and google.com cookies
/// leaves this class, and nothing read is logged or put in an error.
/// </summary>
static class BrowserSession
{
    const string ImportHint = " Use “Import cookies.txt…” instead.";
    const string NoSession = "That browser has no YouTube sign-in. Sign in to music.youtube.com in it first, or use “Import cookies.txt…”.";
    static bool _sqliteReady;

    const string Gecko = "gecko", Chromium = "chromium", Unsupported = "unsupported";

    static BrowserDef G(string id, string name, string[] hints, string[] linux, string[] windows) => new(id, name, Gecko, hints, linux, windows, [], "");
    static BrowserDef C(string id, string name, string[] hints, string[] linux, string[] windows, string[] apps, string product) => new(id, name, Chromium, hints, linux, windows, apps, product);

    /// <summary>
    /// Everything Tint can name, most specific hint first (so "ungoogled-chromium" isn't taken for "chromium").
    /// Paths are the browsers' usual ones, Flatpak and Snap included; the ones for smaller browsers are
    /// from their documentation and have not been checked on a real install.
    /// </summary>
    public static readonly BrowserDef[] Catalog =
    [
        G("tor", "Tor Browser", ["tor-browser", "torbrowser", "tor_browser"],
            ["~/.local/share/torbrowser/tbb/x86_64/tor-browser/Browser/TorBrowser/Data/Browser/profile.default", "~/.tor-browser/Browser/TorBrowser/Data/Browser/profile.default", "~/.var/app/org.torproject.torbrowser-launcher/data/torbrowser/tbb/x86_64/tor-browser/Browser/TorBrowser/Data/Browser/profile.default"],
            ["~/Desktop/Tor Browser/Browser/TorBrowser/Data/Browser/profile.default"]),
        G("librewolf", "LibreWolf", ["librewolf"], ["~/.librewolf", "$CFG/librewolf/librewolf", "~/.var/app/io.gitlab.librewolf-community/.librewolf"], ["$APPDATA/librewolf"]),
        G("floorp", "Floorp", ["floorp"], ["~/.floorp", "$CFG/floorp", "~/.var/app/one.ablaze.floorp/.floorp"], ["$APPDATA/Floorp"]),
        G("waterfox", "Waterfox", ["waterfox"], ["~/.waterfox", "~/.var/app/net.waterfox.waterfox/.waterfox"], ["$APPDATA/Waterfox"]),
        G("zen", "Zen Browser", ["zen"], ["~/.zen", "$CFG/zen", "~/.var/app/app.zen_browser.zen/.zen"], ["$APPDATA/zen"]),
        G("firefox", "Firefox", ["firefox"],
            ["~/.mozilla/firefox", "$CFG/mozilla/firefox", "~/snap/firefox/common/.mozilla/firefox", "~/.var/app/org.mozilla.firefox/.mozilla/firefox"], ["$APPDATA/Mozilla/Firefox"]),

        C("operagx", "Opera GX", ["operagx", "opera-gx", "opera_gx"], [], ["$APPDATA/Opera Software/Opera GX Stable"], ["opera"], "Opera"),
        C("opera", "Opera", ["opera"], ["$CFG/opera", "~/.var/app/com.opera.Opera/config/opera"], ["$APPDATA/Opera Software/Opera Stable"], ["opera"], "Opera"),
        C("vivaldi", "Vivaldi", ["vivaldi"], ["$CFG/vivaldi", "~/.var/app/com.vivaldi.Vivaldi/config/vivaldi"], ["$LOCAL/Vivaldi/User Data"], ["vivaldi"], "Vivaldi"),
        C("brave", "Brave", ["brave"], ["$CFG/BraveSoftware/Brave-Browser", "~/.var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser"], ["$LOCAL/BraveSoftware/Brave-Browser/User Data"], ["brave"], "Brave"),
        C("edge", "Microsoft Edge", ["edge"], ["$CFG/microsoft-edge", "~/.var/app/com.microsoft.Edge/config/microsoft-edge"], ["$LOCAL/Microsoft/Edge/User Data"], ["microsoft-edge"], "Microsoft Edge"),
        C("thorium", "Thorium", ["thorium"], ["$CFG/thorium", "~/.var/app/com.github.Alex313031.Thorium/config/thorium"], ["$LOCAL/Thorium/User Data"], ["thorium", "chromium"], "Chromium"),
        C("helium", "Helium", ["helium"], ["$CFG/net.imput.helium", "$CFG/helium"], ["$LOCAL/imput/Helium/User Data"], ["helium", "chromium"], "Chromium"),
        C("arc", "Arc", ["arc-browser", "thebrowsercompany"], [], ["$LOCAL/Packages/TheBrowserCompany.Arc_ttt1ap7aakyb4/LocalCache/Local/Arc/User Data"], ["chromium"], "Chromium"),
        C("ungoogled", "Ungoogled Chromium", ["ungoogled"], ["~/.var/app/io.github.ungoogled_software.ungoogled_chromium/config/chromium"], ["$LOCAL/Chromium/User Data"], ["chromium"], "Chromium"),
        C("chromium", "Chromium", ["chromium"], ["$CFG/chromium", "~/.var/app/org.chromium.Chromium/config/chromium"], ["$LOCAL/Chromium/User Data"], ["chromium"], "Chromium"),
        C("chrome", "Google Chrome", ["chrome", "google-chrome"], ["$CFG/google-chrome", "~/.var/app/com.google.Chrome/config/google-chrome"], ["$LOCAL/Google/Chrome/User Data"], ["chrome"], "Chrome"),

        new("ardia", "Ardia", Unsupported, ["ardia"], [], [], [], ""),
    ];

    // Windows ProgIds that don't spell out the browser's name.
    static readonly (string ProgId, string Id)[] ProgIds = [("msedgehtm", "edge"), ("operastable", "opera"), ("operagx", "operagx"), ("firefoxurl", "firefox")];

    static BrowserDef? Match(string idLower)
    {
        foreach (var (progId, id) in ProgIds)
            if (idLower.Contains(progId)) return Catalog.First(d => d.Id == id);
        return Catalog.FirstOrDefault(d => d.Hints.Any(h => idLower.Contains(h)));
    }

    static string[] Roots(SessionEnvironment env, BrowserDef d) =>
        (env.Windows ? d.WindowsRoots : d.LinuxRoots).Select(r => Expand(env, r)).ToArray();

    static string Expand(SessionEnvironment env, string path)
    {
        string root;
        if (path.StartsWith("~/")) root = env.Home;
        else if (path.StartsWith("$CFG/")) root = env.ConfigHome;
        else if (path.StartsWith("$APPDATA/")) root = env.AppData;
        else if (path.StartsWith("$LOCAL/")) root = env.LocalAppData;
        else return path;
        return Path.Combine(root, path[(path.IndexOf('/') + 1)..].Replace('/', Path.DirectorySeparatorChar));
    }

    // ---- the browser menu ----------------------------------------------------------------------

    /// <summary>
    /// What the menu lists. Only looks at whether each browser's folder exists: nothing inside a
    /// profile is opened or read, so choosing from the menu reads nothing.
    /// </summary>
    public static BrowserList List(SessionEnvironment env)
    {
        var defaultId = env.DefaultBrowser()?.Trim() is { Length: > 0 } id ? Match(id.ToLowerInvariant())?.Id : null;
        var list = new List<BrowserInfo>();
        foreach (var d in Catalog)
        {
            if (d.Family != Unsupported && Roots(env, d).Length == 0) continue; // no build of it on this system
            string status, note;
            if (d.Family == Unsupported) { status = "needs-cookies"; note = "Not supported yet. Use Import cookies.txt…"; }
            else if (!Roots(env, d).Any(Directory.Exists)) { status = "not-found"; note = "Not found"; }
            else if (d.Family == Chromium && env.Windows) { status = "needs-cookies"; note = "Locks its cookies on Windows. Use Import cookies.txt…"; }
            else if (d.Family == Chromium) { status = "supported"; note = "Needs your keyring unlocked"; }
            else { status = "supported"; note = "Supported"; }
            list.Add(new BrowserInfo(d.Id, d.Name, d.Family, status, note, d.Id == defaultId));
        }
        return new BrowserList(list, defaultId);
    }

    public static List<SessionCookie> Read(SessionEnvironment env, string? browser = "auto")
    {
        BrowserDef def;
        if (string.IsNullOrWhiteSpace(browser) || browser == "auto")
        {
            var id = env.DefaultBrowser()?.Trim() ?? "";
            if (id.Length == 0) throw new CookieImportException("Tint couldn't tell which browser is your default. Pick one from the list, or use “Import cookies.txt…”.");
            def = Match(id.ToLowerInvariant())
                ?? throw new CookieImportException("Tint doesn't know how to read your default browser. Pick another one from the list." + ImportHint);
        }
        else def = Catalog.FirstOrDefault(d => d.Id == browser)
            ?? throw new CookieImportException("Tint doesn't know that browser. Pick one from the list." + ImportHint);

        return def.Family switch
        {
            Gecko => ReadGecko(env, def),
            Chromium => env.Windows
                ? throw new CookieImportException($"{def.Name} on Windows locks its cookies with App-Bound Encryption (Chrome 127 and newer and the browsers built on it), which only {def.Name} itself can open, and Tint won't try to get around that." + ImportHint)
                : ReadChromium(env, def),
            _ => throw new CookieImportException($"{def.Name} isn't supported yet: Tint can't read its sign-in." + ImportHint),
        };
    }

    // ---- default browser ---------------------------------------------------------------------

    public static string? DetectDefaultBrowser()
    {
        if (OperatingSystem.IsWindows())
        {
            try
            {
                using var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice");
                return key?.GetValue("ProgId") as string;
            }
            catch { return null; }
        }
        var answer = Capture("xdg-settings", ["get", "default-web-browser"], 4000);
        if (string.IsNullOrWhiteSpace(answer)) answer = Capture("xdg-mime", ["query", "default", "x-scheme-handler/https"], 4000);
        return string.IsNullOrWhiteSpace(answer) ? null : answer.Trim();
    }

    // ---- Firefox and the browsers built on it ----------------------------------------------------

    static List<SessionCookie> ReadGecko(SessionEnvironment env, BrowserDef def)
    {
        string? profile = null;
        foreach (var root in Roots(env, def))
        {
            if (File.Exists(Path.Combine(root, "profiles.ini"))) profile = FirefoxProfile(root);
            else if (File.Exists(Path.Combine(root, "cookies.sqlite"))) profile = root; // a portable profile (Tor Browser)
            if (profile != null) break;
        }
        if (profile == null)
            throw new CookieImportException($"Tint couldn't find {def.Name}'s profile. Open {def.Name} and sign in to music.youtube.com first, or use “Import cookies.txt…”.");
        var db = Path.Combine(profile, "cookies.sqlite");
        if (!File.Exists(db)) throw new CookieImportException($"{def.Name} has no cookies yet. Sign in to music.youtube.com in it first." + ImportHint);

        var rows = ReadRows(env, db,
            "SELECT host, name, value, path, expiry, isSecure, isHttpOnly FROM moz_cookies WHERE host LIKE '%youtube.com' OR host LIKE '%google.com'",
            r => (Host: r.GetString(0), Name: r.GetString(1), Value: r.GetString(2), Path: r.GetString(3), Expiry: r.GetInt64(4), Secure: r.GetInt64(5) != 0, HttpOnly: r.GetInt64(6) != 0));
        return CookieAllowlist.Finish(
            rows.Where(r => CookieAllowlist.Allowed(r.Host)).Select(r =>
                new SessionCookie(r.Host, r.Path, r.Secure, r.HttpOnly, r.Expiry > 100_000_000_000 ? r.Expiry / 1000 : r.Expiry, r.Name, r.Value)),
            NoSession);
    }

    /// <summary>The default profile's folder: the install's own choice first, then the one marked Default=1, then the only one.</summary>
    public static string? FirefoxProfile(string root)
    {
        var sections = new List<(string Name, Dictionary<string, string> Keys)>();
        Dictionary<string, string>? current = null;
        foreach (var raw in File.ReadAllLines(Path.Combine(root, "profiles.ini")))
        {
            var line = raw.Trim();
            if (line.StartsWith('[') && line.EndsWith(']')) { current = new(StringComparer.OrdinalIgnoreCase); sections.Add((line[1..^1], current)); }
            else if (current != null && line.IndexOf('=') is var i and > 0) current[line[..i].Trim()] = line[(i + 1)..].Trim();
        }

        string? Resolve(Dictionary<string, string> s, string key)
        {
            if (!s.TryGetValue(key, out var path) || path.Length == 0) return null;
            var relative = !s.TryGetValue("IsRelative", out var rel) || rel != "0";
            var full = relative ? Path.Combine(root, path) : path;
            return Directory.Exists(full) ? full : null;
        }

        foreach (var s in sections.Where(s => s.Name.StartsWith("Install", StringComparison.OrdinalIgnoreCase)))
            if (Resolve(s.Keys, "Default") is { } p) return p;
        var profiles = sections.Where(s => s.Name.StartsWith("Profile", StringComparison.OrdinalIgnoreCase)).ToList();
        foreach (var s in profiles.Where(s => s.Keys.GetValueOrDefault("Default") == "1"))
            if (Resolve(s.Keys, "Path") is { } p) return p;
        if (profiles.Count == 1) return Resolve(profiles[0].Keys, "Path");
        return null;
    }

    // ---- Chromium family (Linux) ---------------------------------------------------------------

    static List<SessionCookie> ReadChromium(SessionEnvironment env, BrowserDef def)
    {
        var roots = Roots(env, def).Where(Directory.Exists).ToList();
        if (roots.Count == 0) throw new CookieImportException($"Tint couldn't find {def.Name}'s profile folder." + ImportHint);
        var db = roots.Select(FindCookieDb).FirstOrDefault(d => d != null);
        if (db == null) throw new CookieImportException($"{def.Name} has no cookies yet. Sign in to music.youtube.com in it first." + ImportHint);

        var rows = ReadRows(env, db,
            "SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly FROM cookies WHERE host_key LIKE '%youtube.com' OR host_key LIKE '%google.com'",
            r => (Host: r.GetString(0), Name: r.GetString(1), Value: r.GetString(2), Encrypted: (byte[])(r.IsDBNull(3) ? Array.Empty<byte>() : r[3]),
                  Path: r.GetString(4), Expires: r.GetInt64(5), Secure: r.GetInt64(6) != 0, HttpOnly: r.GetInt64(7) != 0));

        var keys = new Dictionary<string, byte[]>();
        var cookies = new List<SessionCookie>();
        // The host is filtered first: nothing outside the allowlist is ever decrypted.
        foreach (var r in rows.Where(r => CookieAllowlist.Allowed(r.Host)))
        {
            string value;
            if (r.Encrypted.Length == 0) value = r.Value;
            else
            {
                if (r.Encrypted.Length < 4 || r.Encrypted[0] != (byte)'v' || r.Encrypted[1] != (byte)'1' || r.Encrypted[2] is not ((byte)'0' or (byte)'1'))
                    throw new CookieImportException($"{def.Name} keeps its cookies in a format Tint doesn't understand." + ImportHint);
                var variant = r.Encrypted[2] == (byte)'0' ? "v10" : "v11";
                if (!keys.TryGetValue(variant, out var key))
                {
                    var password = FindPassword(env, def, variant);
                    if (password == null)
                        throw new CookieImportException($"Tint couldn't get {def.Name}'s cookie key from your keyring or KDE Wallet (locked, closed or not supported)." + ImportHint);
                    keys[variant] = key = DeriveKey(password);
                }
                value = Decrypt(r.Encrypted, key, r.Host, def.Name);
            }
            var expires = r.Expires == 0 ? 0 : r.Expires / 1_000_000 - 11644473600L;
            cookies.Add(new SessionCookie(r.Host, r.Path, r.Secure, r.HttpOnly, expires < 0 ? 0 : expires, r.Name, value));
        }
        return CookieAllowlist.Finish(cookies, NoSession);
    }

    /// <summary>v10 is Chromium's built-in password. v11 comes from the Secret Service, or on KDE from KWallet.</summary>
    static string? FindPassword(SessionEnvironment env, BrowserDef def, string variant)
    {
        foreach (var app in def.KeyringApps)
            if (env.ChromiumPassword(variant, app) is { Length: > 0 } secret) return secret;
        if (variant == "v11" && env.Kde && def.Product.Length > 0)
            return env.KWalletPassword(def.Product + " Keys", def.Product + " Safe Storage") is { Length: > 0 } wallet ? wallet : null;
        return null;
    }

    /// <summary>Profile folder → its cookie database: the last used profile, then Default, then the folder itself (Opera).</summary>
    static string? FindCookieDb(string root)
    {
        var profiles = new List<string> { LastUsedProfile(root) };
        if (!profiles.Contains("Default")) profiles.Add("Default");
        var folders = profiles.Select(p => Path.Combine(root, p)).Append(root);
        foreach (var folder in folders)
            foreach (var relative in new[] { Path.Combine("Network", "Cookies"), "Cookies" })
                if (File.Exists(Path.Combine(folder, relative))) return Path.Combine(folder, relative);
        return null;
    }

    static string LastUsedProfile(string root)
    {
        try
        {
            var state = System.Text.Json.Nodes.JsonNode.Parse(File.ReadAllText(Path.Combine(root, "Local State")));
            var last = state?["profile"]?["last_used"]?.GetValue<string>();
            if (!string.IsNullOrEmpty(last) && last.IndexOfAny(['/', '\\']) < 0 && last != ".." && Directory.Exists(Path.Combine(root, last))) return last;
        }
        catch { }
        return "Default";
    }

    /// <summary>Chromium on Linux: PBKDF2-HMAC-SHA1 of the password, salt "saltysalt", one round, 16 bytes.</summary>
    public static byte[] DeriveKey(string password) =>
        Rfc2898DeriveBytes.Pbkdf2(Encoding.UTF8.GetBytes(password), "saltysalt"u8.ToArray(), 1, HashAlgorithmName.SHA1, 16);

    /// <summary>"v10"/"v11" + AES-128-CBC (IV of 16 spaces, PKCS7). Newer databases put SHA-256 of the host in front of the value.</summary>
    static string Decrypt(byte[] data, byte[] key, string host, string browser)
    {
        try
        {
            using var aes = Aes.Create();
            aes.Key = key;
            var plain = aes.DecryptCbc(data.AsSpan(3), Enumerable.Repeat((byte)' ', 16).ToArray(), PaddingMode.PKCS7);
            if (plain.Length >= 32 && plain.AsSpan(0, 32).SequenceEqual(SHA256.HashData(Encoding.UTF8.GetBytes(host)))) plain = plain[32..];
            return new UTF8Encoding(false, true).GetString(plain);
        }
        catch (Exception ex) when (ex is CryptographicException or ArgumentException)
        {
            throw new CookieImportException($"Tint couldn't decrypt {browser}'s cookies (the keyring key didn't match, or the format is newer than Tint knows)." + ImportHint);
        }
    }

    // ---- the SQLite copy ---------------------------------------------------------------------

    static List<T> ReadRows<T>(SessionEnvironment env, string source, string sql, Func<SqliteDataReader, T> map)
    {
        if (!_sqliteReady) { SQLitePCL.Batteries_V2.Init(); _sqliteReady = true; }
        string? folder = null;
        try
        {
            folder = Path.Combine(env.TempRoot, "tint-session-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(folder);
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(folder, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            var copy = Path.Combine(folder, "cookies.sqlite");
            // Read-only copies of the database and its journal, so what the browser writes stays put.
            foreach (var suffix in new[] { "", "-wal" })
            {
                var from = source + suffix;
                if (!File.Exists(from)) continue;
                var to = copy + suffix;
                using (var input = new FileStream(from, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var output = new FileStream(to, FileMode.CreateNew, FileAccess.Write))
                    input.CopyTo(output);
                if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(to, UnixFileMode.UserRead | UnixFileMode.UserWrite);
            }
            using var db = new SqliteConnection($"Data Source={copy};Mode=ReadOnly;Pooling=False");
            db.Open();
            using var command = db.CreateCommand();
            command.CommandText = sql;
            using var reader = command.ExecuteReader();
            var rows = new List<T>();
            while (reader.Read()) rows.Add(map(reader));
            return rows;
        }
        catch (Exception ex) when (ex is SqliteException or IOException or UnauthorizedAccessException or InvalidCastException)
        {
            // Not ex.Message: it could carry a path or a row.
            throw new CookieImportException("Tint couldn't read the browser's cookie database (it may be locked or newer than Tint knows)." + ImportHint);
        }
        finally
        {
            if (folder != null) try { Directory.Delete(folder, recursive: true); } catch { }
        }
    }

    // ---- Linux keyrings ----------------------------------------------------------------------------

    /// <summary>v10 is Chromium's built-in password; v11 is the one in the keyring, asked for through secret-tool with a short timeout.</summary>
    public static string? KeyringPassword(string variant, string application)
    {
        if (variant == "v10") return "peanuts";
        var secret = Capture("secret-tool", ["lookup", "application", application], 6000, trim: false);
        return string.IsNullOrEmpty(secret) ? null : secret;
    }

    /// <summary>
    /// KWallet: kwallet-query (shipped with KWallet) asked for one named entry, with a timeout. It
    /// never lists or opens anything else; a closed wallet may make KDE ask for its password.
    /// </summary>
    public static string? KWalletPassword(string folder, string entry)
    {
        var secret = Capture("kwallet-query", ["-r", entry, "-f", folder, "kdewallet"], 8000, trim: false)?.TrimEnd('\r', '\n');
        return string.IsNullOrEmpty(secret) ? null : secret;
    }

    static string? Capture(string program, string[] arguments, int timeoutMs, bool trim = true)
    {
        try
        {
            var info = new ProcessStartInfo(program) { RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true, UseShellExecute = false };
            foreach (var a in arguments) info.ArgumentList.Add(a);
            using var process = Process.Start(info);
            if (process == null) return null;
            process.StandardInput.Close();
            var output = process.StandardOutput.ReadToEndAsync();
            _ = process.StandardError.ReadToEndAsync();
            if (!process.WaitForExit(timeoutMs))
            {
                try { process.Kill(entireProcessTree: true); } catch { }
                return null;
            }
            if (process.ExitCode != 0) return null;
            return trim ? output.Result.Trim() : output.Result;
        }
        catch { return null; }
    }
}

/// <summary>What the page is told about an import: never any cookie, only whether it worked and how many were kept.</summary>
sealed record ImportResult(bool Ok, bool Cancelled, string? Error, int Count);

/// <summary>Serialises the two "get a sign-in from outside" actions and turns their outcome into what the page shows.</summary>
sealed class SessionImporter(IHost host)
{
    readonly SemaphoreSlim _busy = new(1, 1);

    public Task<ImportResult> ImportFile() => Run(async () =>
    {
        var path = await host.PickCookieFile();
        if (string.IsNullOrWhiteSpace(path)) return new ImportResult(false, true, null, 0);
        var cookies = await Task.Run(() => NetscapeCookies.ParseFile(path));
        return await Apply(cookies);
    });

    public BrowserList Browsers(SessionEnvironment? env = null) => BrowserSession.List(env ?? SessionEnvironment.Real());

    public Task<ImportResult> UseBrowserSession(string? browser = "auto", SessionEnvironment? env = null) => Run(async () =>
    {
        var cookies = await Task.Run(() => BrowserSession.Read(env ?? SessionEnvironment.Real(), browser));
        return await Apply(cookies);
    });

    async Task<ImportResult> Apply(List<SessionCookie> cookies)
    {
        if (!await host.ApplyYouTubeCookies(cookies))
            throw new CookieImportException("Tint couldn't use that sign-in (YouTube didn't accept those cookies). Try “Import cookies.txt…” with a fresh export.");
        return new ImportResult(true, false, null, cookies.Count);
    }

    async Task<ImportResult> Run(Func<Task<ImportResult>> work)
    {
        if (!await _busy.WaitAsync(0))
            return new ImportResult(false, false, "Another sign-in import is still working.", 0);
        try { return await work(); }
        catch (CookieImportException ex) { return new ImportResult(false, false, ex.Message, 0); }
        catch { return new ImportResult(false, false, "Something went wrong while reading the sign-in. Use “Import cookies.txt…” instead.", 0); }
        finally { _busy.Release(); }
    }
}
