using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Tint;

/// <summary>
/// Prepares the browser profile Tint owns before the browser starts. Chromium no longer honours
/// --disable-features=Translate for the page translation offer; the profile preference does.
/// Everything else already in the file is kept as it was.
/// </summary>
static class BrowserPreferences
{
    /// <summary>The profile file Tint's browser reads its preferences from.</summary>
    public static string ProfileFile(string browserData) =>
        Path.Combine(browserData, "Default", "Preferences");

    /// <summary>
    /// Sets translate.enabled to false in the profile, merging into the preferences already there.
    /// Returns false if the existing file is unreadable or not a JSON object, so a damaged file is
    /// left alone rather than replaced with an empty profile.
    /// </summary>
    public static bool DisableTranslate(string browserData)
    {
        var file = ProfileFile(browserData);
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            JsonObject preferences;
            if (File.Exists(file))
            {
                var text = File.ReadAllText(file);
                if (text.Length > 0)
                {
                    if (JsonNode.Parse(text) is not JsonObject existing) return false;
                    preferences = existing;
                }
                else
                {
                    preferences = new JsonObject();
                }
            }
            else
            {
                preferences = new JsonObject();
            }

            if (preferences["translate"] is not JsonObject translate)
            {
                translate = new JsonObject();
                preferences["translate"] = translate;
            }
            translate["enabled"] = false;

            WriteAtomically(file, preferences.ToJsonString(Compact));
            return true;
        }
        catch
        {
            // The browser still starts; at worst it offers to translate again.
            return false;
        }
    }

    static readonly JsonSerializerOptions Compact = new() { WriteIndented = false };

    /// <summary>Replaces the file in one step, so the browser never sees a half-written profile.</summary>
    static void WriteAtomically(string file, string json)
    {
        var folder = Path.GetDirectoryName(file)!;
        var temporary = Path.Combine(folder, $".Preferences.{Environment.ProcessId}.{Guid.NewGuid():N}.tmp");
        try
        {
            var bytes = Encoding.UTF8.GetBytes(json);
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
            {
                stream.Write(bytes);
                stream.Flush(flushToDisk: true);
            }
            Paths.Restrict(temporary);
            File.Move(temporary, file, overwrite: true);
        }
        finally
        {
            try { if (File.Exists(temporary)) File.Delete(temporary); } catch { }
        }
    }
}
