using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

namespace DshRemoteNode;

/// <summary>Filesystem locations and per-user scope identifiers.</summary>
public static class AppPaths
{
    public const string ProductName = "DSH Remote Node";
    public const string AppVersion = "1.3.2";
    public const int DefaultBridgePort = 47831;

    private static string? _dataDirOverride;

    public static void SetDataDirOverride(string? dir)
    {
        _dataDirOverride = string.IsNullOrWhiteSpace(dir) ? null : Path.GetFullPath(dir);
    }

    public static string DefaultDataDir => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DshRemoteNode");

    public static string DataDir => _dataDirOverride ?? DefaultDataDir;

    public static string LogDir => Path.Combine(DataDir, "logs");

    public static string SettingsPath => Path.Combine(DataDir, "settings.json");

    /// <summary>Directory the running executable lives in (install dir when installed).</summary>
    public static string ExeDir
    {
        get
        {
            var d = AppContext.BaseDirectory;
            return string.IsNullOrEmpty(d) ? Directory.GetCurrentDirectory() : d.TrimEnd('\\', '/') + Path.DirectorySeparatorChar;
        }
    }

    public static string AppExePath => Environment.ProcessPath is { Length: > 0 } p
        ? p
        : Path.Combine(ExeDir, "DshRemoteNode.exe");

    public static string ChromeExtensionDir => Path.Combine(ExeDir, "chrome-extension");

    public static string ChromeProfileDir => Path.Combine(DataDir, "chrome-profile");

    public static string ProgramFilesInstallDir => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), ProductName);

    /// <summary>Short hash of the data directory, so test instances can run beside a real one.</summary>
    public static string ScopeKey
    {
        get
        {
            var normalized = DataDir.Replace('/', '\\').TrimEnd('\\').ToLowerInvariant();
            var hash = SHA256.HashData(Encoding.UTF8.GetBytes(normalized));
            return Convert.ToHexString(hash)[..8].ToLowerInvariant();
        }
    }

    public static string UserSid
    {
        get
        {
            try
            {
                using var id = WindowsIdentity.GetCurrent();
                return id.User?.Value ?? Environment.UserName;
            }
            catch
            {
                return Environment.UserName;
            }
        }
    }

    public static string MutexName => $@"Local\DshRemoteNode-{UserSid}-{ScopeKey}";

    public static string PipeName => $"DshRemoteNode-{UserSid}-{ScopeKey}";

    public static string MachineName => Environment.MachineName;

    public static string CurrentUserAccount
    {
        get
        {
            try
            {
                using var id = WindowsIdentity.GetCurrent();
                return id.Name;
            }
            catch
            {
                return $"{Environment.UserDomainName}\\{Environment.UserName}";
            }
        }
    }

    public static bool IsElevated
    {
        get
        {
            try
            {
                using var id = WindowsIdentity.GetCurrent();
                return new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator);
            }
            catch
            {
                return false;
            }
        }
    }

    public static void EnsureDataDirs()
    {
        Directory.CreateDirectory(DataDir);
        Directory.CreateDirectory(LogDir);
    }

    /// <summary>Timestamp (unix ms) helper used in JSON messages.</summary>
    public static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public static string Iso(DateTimeOffset value) => value.ToString("o");
}
