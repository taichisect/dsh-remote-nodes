using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace DshRemoteNode;

/// <summary>Settings file model (%LOCALAPPDATA%\DshRemoteNode\settings.json).</summary>
public sealed class NodeSettings
{
    [JsonPropertyName("version")] public int Version { get; set; } = 1;
    [JsonPropertyName("dsh_url")] public string DshUrl { get; set; } = "";
    [JsonPropertyName("node_name")] public string NodeName { get; set; } = AppPaths.MachineName;
    [JsonPropertyName("protected")] public string Protected { get; set; } = "";
    [JsonPropertyName("bridge")] public BridgeSettings Bridge { get; set; } = new();
    [JsonPropertyName("autostart")] public bool Autostart { get; set; }
    [JsonPropertyName("chrome_path")] public string? ChromePath { get; set; }
    [JsonPropertyName("log_level")] public string LogLevel { get; set; } = "info";
    [JsonPropertyName("browser_mode")] public string BrowserMode { get; set; } = "auto";
    [JsonPropertyName("browser_profile_dir")] public string? BrowserProfileDir { get; set; }
    [JsonPropertyName("insecure_tls")] public bool InsecureTls { get; set; }
    [JsonPropertyName("terminal")] public TerminalSettings Terminal { get; set; } = new();
}

/// <summary>Selected terminal profile; the profile list itself is detected by the node.</summary>
public sealed class TerminalSettings
{
    [JsonPropertyName("profile_id")] public string ProfileId { get; set; } = "powershell-5.1";
}

public sealed class BridgeSettings
{
    [JsonPropertyName("port")] public int Port { get; set; } = AppPaths.DefaultBridgePort;
    [JsonPropertyName("token")] public string Token { get; set; } = "";
}

/// <summary>Pairing credentials; only ever stored encrypted with DPAPI CurrentUser.</summary>
public sealed class PairCredentials
{
    [JsonPropertyName("node_id")] public string NodeId { get; set; } = "";
    [JsonPropertyName("token")] public string Token { get; set; } = "";
    [JsonPropertyName("instance_id")] public string InstanceId { get; set; } = "";
    [JsonPropertyName("paired_at_ms")] public long PairedAtMs { get; set; }

    public bool IsValid => !string.IsNullOrEmpty(NodeId) && !string.IsNullOrEmpty(Token);
}

public static class SettingsStore
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        WriteIndented = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.Never,
    };

    public static NodeSettings Load()
    {
        try
        {
            if (File.Exists(AppPaths.SettingsPath))
            {
                var text = File.ReadAllText(AppPaths.SettingsPath, Encoding.UTF8);
                var s = JsonSerializer.Deserialize<NodeSettings>(text, JsonOpts);
                if (s != null)
                {
                    Normalize(s);
                    return s;
                }
            }
        }
        catch (Exception ex)
        {
            Log.Exception("settings load", ex);
        }
        var fresh = new NodeSettings();
        Normalize(fresh);
        return fresh;
    }

    public static void Normalize(NodeSettings s)
    {
        s.Bridge ??= new BridgeSettings();
        s.Terminal ??= new TerminalSettings();
        s.Terminal.ProfileId = string.IsNullOrWhiteSpace(s.Terminal.ProfileId)
            ? "powershell-5.1"
            : s.Terminal.ProfileId.Trim();
        if (s.Bridge.Port is < 1024 or > 65535) s.Bridge.Port = AppPaths.DefaultBridgePort;
        s.NodeName = string.IsNullOrWhiteSpace(s.NodeName) ? AppPaths.MachineName : s.NodeName.Trim();
        s.DshUrl = s.DshUrl?.Trim() ?? "";
        var mode = (s.BrowserMode ?? "auto").Trim().ToLowerInvariant();
        s.BrowserMode = mode switch
        {
            "attach" or "attach_only" or "attachonly" => "attach_only",
            _ => "auto",
        };
        s.LogLevel = string.IsNullOrWhiteSpace(s.LogLevel) ? "info" : s.LogLevel.Trim().ToLowerInvariant();
    }

    public static void Save(NodeSettings s)
    {
        try
        {
            Normalize(s);
            AppPaths.EnsureDataDirs();
            var json = JsonSerializer.Serialize(s, JsonOpts);
            var tmp = AppPaths.SettingsPath + ".tmp";
            File.WriteAllText(tmp, json, new UTF8Encoding(false));
            File.Move(tmp, AppPaths.SettingsPath, overwrite: true);
        }
        catch (Exception ex)
        {
            Log.Exception("settings save", ex);
        }
    }

    /// <summary>Generate a bridge token once; return current token.</summary>
    public static string EnsureBridgeToken(NodeSettings s)
    {
        if (string.IsNullOrWhiteSpace(s.Bridge.Token))
        {
            var bytes = RandomNumberGenerator.GetBytes(32);
            s.Bridge.Token = Base64Url(bytes);
        }
        return s.Bridge.Token;
    }

    public static string Base64Url(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    public static PairCredentials? LoadCredentials(NodeSettings s)
    {
        if (string.IsNullOrWhiteSpace(s.Protected)) return null;
        try
        {
            var blob = Convert.FromBase64String(s.Protected);
            var plain = ProtectedData.Unprotect(blob, null, DataProtectionScope.CurrentUser);
            var creds = JsonSerializer.Deserialize<PairCredentials>(plain, JsonOpts);
            return creds is { IsValid: true } ? creds : null;
        }
        catch (Exception ex)
        {
            Log.Exception("credentials unprotect", ex);
            return null;
        }
    }

    public static void SetCredentials(NodeSettings s, PairCredentials creds)
    {
        var plain = JsonSerializer.SerializeToUtf8Bytes(creds, JsonOpts);
        var blob = ProtectedData.Protect(plain, null, DataProtectionScope.CurrentUser);
        s.Protected = Convert.ToBase64String(blob);
    }

    public static void ClearCredentials(NodeSettings s)
    {
        s.Protected = "";
    }
}
