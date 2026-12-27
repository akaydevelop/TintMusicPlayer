using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Tint;

/// <summary>
/// Keeps Tint's small secrets (Apple Music key and token, Spotify refresh token, YouTube's
/// cookies) out of plain text at rest. On Windows the current user's DPAPI encrypts them. On
/// Linux the desktop's Secret Service keyring (libsecret's secret-tool) keeps them when it is
/// available; otherwise they go into owner-only files in Tint's data folder, encrypted with a
/// local key, and Tint says so in Settings and on stderr.
/// </summary>
static class SecretStore
{
    public const string PlainPrefix = "plain:";

#if WINDOWS
    public static void Initialize() { }

    public static string StoreLabel => "Windows DPAPI";
    public static string? Warning => null;

    public static string Protect(string plain) =>
        Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(plain), null, DataProtectionScope.CurrentUser));

    public static string? Unprotect(string? stored)
    {
        if (string.IsNullOrEmpty(stored)) return null;
        try
        {
            if (stored.StartsWith(PlainPrefix, StringComparison.Ordinal))
                return Encoding.UTF8.GetString(Convert.FromBase64String(stored[PlainPrefix.Length..].Trim()));
            return Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(stored), null, DataProtectionScope.CurrentUser));
        }
        catch
        {
            return null;
        }
    }

    public static void Forget(string? stored) { }

    public static string? Migrate(string? stored, out bool changed)
    {
        changed = false;
        if (string.IsNullOrEmpty(stored) || !stored.StartsWith(PlainPrefix, StringComparison.Ordinal)) return stored;
        try
        {
            var plain = Encoding.UTF8.GetString(Convert.FromBase64String(stored[PlainPrefix.Length..].Trim()));
            changed = true;
            return Protect(plain);
        }
        catch
        {
            return stored;
        }
    }
#else
    const string KeyringPrefix = "keyring:";
    const string FilePrefix = "file:";
    const string ProbeId = "__tint_keyring_probe__";
    static readonly object Gate = new();

    static bool _initialized;
    static bool _keyring;
    static string? _tool;
    static string? _warning;
    static string? _keyringFailure;

    static string FallbackFile => Path.Combine(Paths.Data, "secrets.dat");
    static string FallbackKeyFile => Path.Combine(Paths.Data, "secrets.key");

    /// <summary>Finds the keyring tool once and decides whether secrets can live there.</summary>
    public static void Initialize()
    {
        if (_initialized) return;
        lock (Gate)
        {
            if (_initialized) return;
            _initialized = true;
            _tool = FindSecretTool();
            if (_tool == null)
            {
                DisableKeyring("libsecret's secret-tool isn't installed");
            }
            else if (!ProbeKeyring(_tool))
            {
                DisableKeyring("the Secret Service keyring didn't answer");
            }
            else
            {
                _keyring = true;
                _keyringFailure = null;
                _warning = null;
            }
        }
    }

    public static string StoreLabel
    {
        get
        {
            Initialize();
            return _keyring ? "System keyring (libsecret)" : "Restricted files (no system keyring)";
        }
    }

    public static string? Warning
    {
        get
        {
            Initialize();
            return _warning;
        }
    }

    static void DisableKeyring(string why)
    {
        _keyring = false;
        _keyringFailure = why;
        var message = $"Tint couldn't use a system keyring ({why}). Sign-ins and YouTube cookies are kept in owner-only files in {Paths.Data} instead; install libsecret-tools and a Secret Service keyring (GNOME Keyring, KWallet) for stronger protection.";
        if (_warning == null)
        {
            _warning = message;
            try { Console.Error.WriteLine("Tint: " + message); } catch { }
        }
        else
        {
            _warning = message;
        }
    }

    static string? FindSecretTool()
    {
        var name = OperatingSystem.IsWindows() ? "secret-tool.exe" : "secret-tool";
        foreach (var folder in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            try
            {
                var candidate = Path.Combine(folder, name);
                if (File.Exists(candidate)) return candidate;
            }
            catch { }
        }
        return null;
    }

    static (int Code, string Output, string Error) RunTool(string tool, string[] arguments, string? input = null, int timeoutMs = 12000)
    {
        var start = new ProcessStartInfo(tool)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        using var process = Process.Start(start);
        if (process == null) return (-1, "", "couldn't start secret-tool");
        try
        {
            if (input != null) process.StandardInput.Write(input);
            process.StandardInput.Close();
            var output = process.StandardOutput.ReadToEndAsync();
            var error = process.StandardError.ReadToEndAsync();
            if (!process.WaitForExit(timeoutMs))
            {
                try { process.Kill(entireProcessTree: true); } catch { }
                return (-1, "", "secret-tool timed out");
            }
            output.Wait(timeoutMs);
            error.Wait(1000);
            return (process.ExitCode, output.IsCompletedSuccessfully ? output.Result : "", error.IsCompletedSuccessfully ? error.Result : "");
        }
        catch
        {
            try { if (!process.HasExited) process.Kill(entireProcessTree: true); } catch { }
            return (-1, "", "secret-tool failed");
        }
    }

    static bool ProbeKeyring(string tool)
    {
        try
        {
            var stored = RunTool(tool, ["store", "--label=Tint keyring check", "application", "tint", "key", ProbeId], "cHJvYmU=");
            if (stored.Code != 0) return false;
            RunTool(tool, ["clear", "application", "tint", "key", ProbeId]);
            return true;
        }
        catch
        {
            return false;
        }
    }

    static bool KeyringStore(string id, string plain)
    {
        if (_tool == null) return false;
        var encoded = Convert.ToBase64String(Encoding.UTF8.GetBytes(plain));
        var result = RunTool(_tool, ["store", "--label=Tint", "application", "tint", "key", id], encoded);
        return result.Code == 0;
    }

    static string? KeyringLookup(string id)
    {
        if (_tool == null) return null;
        var result = RunTool(_tool, ["lookup", "application", "tint", "key", id]);
        if (result.Code != 0) return null;
        try { return Encoding.UTF8.GetString(Convert.FromBase64String(result.Output.Trim())); }
        catch { return null; }
    }

    static void KeyringForget(string id)
    {
        if (_tool == null) return;
        RunTool(_tool, ["clear", "application", "tint", "key", id]);
    }

    public static string Protect(string plain)
    {
        Initialize();
        lock (Gate)
        {
            if (_keyring)
            {
                var id = Guid.NewGuid().ToString("N");
                if (KeyringStore(id, plain)) return KeyringPrefix + id;
                // A working keyring can go away (daemon stopped, locked): keep working with the fallback.
                DisableKeyring(_keyringFailure ?? "the Secret Service keyring didn't accept a secret");
            }
            return FilePrefix + FallbackPut(plain);
        }
    }

    public static string? Unprotect(string? stored)
    {
        if (string.IsNullOrEmpty(stored)) return null;
        try
        {
            if (stored.StartsWith(PlainPrefix, StringComparison.Ordinal))
                return Encoding.UTF8.GetString(Convert.FromBase64String(stored[PlainPrefix.Length..].Trim()));
            if (stored.StartsWith(KeyringPrefix, StringComparison.Ordinal))
            {
                Initialize();
                return KeyringLookup(stored[KeyringPrefix.Length..]);
            }
            if (stored.StartsWith(FilePrefix, StringComparison.Ordinal))
                return FallbackGet(stored[FilePrefix.Length..]);
            return null;
        }
        catch
        {
            return null;
        }
    }

    public static void Forget(string? stored)
    {
        if (string.IsNullOrEmpty(stored)) return;
        try
        {
            if (stored.StartsWith(KeyringPrefix, StringComparison.Ordinal))
            {
                Initialize();
                KeyringForget(stored[KeyringPrefix.Length..]);
            }
            else if (stored.StartsWith(FilePrefix, StringComparison.Ordinal))
            {
                lock (Gate) FallbackRemove(stored[FilePrefix.Length..]);
            }
        }
        catch { }
    }

    /// <summary>
    /// Brings an older value up to the current store: legacy "plain:" becomes protected, and a
    /// fallback file entry moves into the system keyring once one is available.
    /// </summary>
    public static string? Migrate(string? stored, out bool changed)
    {
        changed = false;
        if (string.IsNullOrEmpty(stored)) return stored;
        try
        {
            if (stored.StartsWith(PlainPrefix, StringComparison.Ordinal))
            {
                var plain = Encoding.UTF8.GetString(Convert.FromBase64String(stored[PlainPrefix.Length..].Trim()));
                var next = Protect(plain);
                changed = true;
                return next;
            }
            Initialize();
            if (stored.StartsWith(FilePrefix, StringComparison.Ordinal) && _keyring)
            {
                lock (Gate)
                {
                    var plain = FallbackGet(stored[FilePrefix.Length..]);
                    if (plain != null)
                    {
                        var next = Protect(plain);
                        if (next.StartsWith(KeyringPrefix, StringComparison.Ordinal))
                        {
                            FallbackRemove(stored[FilePrefix.Length..]);
                            changed = true;
                            return next;
                        }
                        Forget(next); // the keyring failed mid-move: drop the new fallback entry and keep the old one
                    }
                }
            }
        }
        catch { }
        return stored;
    }

    static void Restrict(string path) => Paths.Restrict(path);

    static byte[] FallbackKey(bool create)
    {
        if (File.Exists(FallbackKeyFile))
        {
            var existing = File.ReadAllBytes(FallbackKeyFile);
            if (existing.Length == 32) return existing;
        }
        if (!create) throw new InvalidDataException("The fallback secret key is missing.");
        var key = RandomNumberGenerator.GetBytes(32);
        var tmp = FallbackKeyFile + "." + Guid.NewGuid().ToString("N") + ".tmp";
        File.WriteAllBytes(tmp, key);
        Restrict(tmp);
        File.Move(tmp, FallbackKeyFile, overwrite: true);
        Restrict(FallbackKeyFile);
        return key;
    }

    static Dictionary<string, string> ReadFallback()
    {
        try
        {
            if (!File.Exists(FallbackFile)) return new Dictionary<string, string>(StringComparer.Ordinal);
            var parsed = JsonSerializer.Deserialize<Dictionary<string, string>>(File.ReadAllText(FallbackFile, Encoding.UTF8));
            return parsed == null ? new Dictionary<string, string>(StringComparer.Ordinal) : new Dictionary<string, string>(parsed, StringComparer.Ordinal);
        }
        catch
        {
            return new Dictionary<string, string>(StringComparer.Ordinal);
        }
    }

    static void WriteFallback(Dictionary<string, string> entries)
    {
        if (entries.Count == 0)
        {
            try { File.Delete(FallbackFile); } catch { }
            try { File.Delete(FallbackKeyFile); } catch { }
            return;
        }
        Directory.CreateDirectory(Paths.Data);
        var tmp = FallbackFile + "." + Guid.NewGuid().ToString("N") + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(entries), new UTF8Encoding(false));
        Restrict(tmp);
        File.Move(tmp, FallbackFile, overwrite: true);
        Restrict(FallbackFile);
    }

    static string FallbackPut(string plain)
    {
        var key = FallbackKey(create: true);
        var entries = ReadFallback();
        var id = Guid.NewGuid().ToString("N");
        var nonce = RandomNumberGenerator.GetBytes(12);
        var data = Encoding.UTF8.GetBytes(plain);
        var cipher = new byte[data.Length];
        var tag = new byte[16];
        using (var aes = new AesGcm(key, 16))
            aes.Encrypt(nonce, data, cipher, tag);
        var packed = new byte[nonce.Length + tag.Length + cipher.Length];
        Buffer.BlockCopy(nonce, 0, packed, 0, nonce.Length);
        Buffer.BlockCopy(tag, 0, packed, nonce.Length, tag.Length);
        Buffer.BlockCopy(cipher, 0, packed, nonce.Length + tag.Length, cipher.Length);
        entries[id] = Convert.ToBase64String(packed);
        WriteFallback(entries);
        return id;
    }

    static string? FallbackGet(string id)
    {
        var entries = ReadFallback();
        if (!entries.TryGetValue(id, out var packedText)) return null;
        var key = FallbackKey(create: false);
        var packed = Convert.FromBase64String(packedText);
        if (packed.Length < 12 + 16) return null;
        var nonce = packed.AsSpan(0, 12).ToArray();
        var tag = packed.AsSpan(12, 16).ToArray();
        var cipher = packed.AsSpan(28).ToArray();
        var data = new byte[cipher.Length];
        using (var aes = new AesGcm(key, 16))
            aes.Decrypt(nonce, cipher, tag, data);
        return Encoding.UTF8.GetString(data);
    }

    static void FallbackRemove(string id)
    {
        var entries = ReadFallback();
        if (entries.Remove(id)) WriteFallback(entries);
    }
#endif
}
