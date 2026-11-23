namespace DshRemoteNode;

/// <summary>
/// Rolling, metadata-only logger. Never log command text, command output, file
/// content, URLs, tokens, DOM or user input (contract section 8).
/// </summary>
public static class Log
{
    private static readonly object Gate = new();
    private static readonly string[] Levels = { "debug", "info", "warn", "error" };
    private static string? _dir;
    private static int _minLevel = 1;

    public static void Init(string dir, string? level)
    {
        _dir = dir;
        _minLevel = LevelIndex(Normalize(level));
        try
        {
            Directory.CreateDirectory(dir);
            Cleanup(dir);
        }
        catch
        {
            // Logging must never take the app down.
        }
    }

    public static string LogDir => _dir ?? AppPaths.LogDir;

    public static void Debug(string message) => Write("debug", message);

    public static void Info(string message) => Write("info", message);

    public static void Warn(string message) => Write("warn", message);

    public static void Error(string message) => Write("error", message);

    public static void Exception(string context, Exception ex) =>
        Write("error", $"{context}: {ex.GetType().Name}: {Sanitize(ex.Message)}");

    private static string Sanitize(string message)
    {
        // Defensive: truncate and strip newlines so a stack message cannot
        // smuggle multi-line payloads into the metadata log.
        var s = message.Replace('\r', ' ').Replace('\n', ' ');
        return s.Length > 400 ? s[..400] : s;
    }

    private static string Normalize(string? level) =>
        string.IsNullOrWhiteSpace(level) ? "info" : level.Trim().ToLowerInvariant();

    private static int LevelIndex(string level)
    {
        var i = Array.IndexOf(Levels, level);
        return i < 0 ? 1 : i;
    }

    private static void Write(string level, string message)
    {
        if (LevelIndex(level) < _minLevel) return;
        var dir = _dir;
        if (dir == null) return;
        var line = $"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss.fff zzz} [{level.ToUpperInvariant()}] {message}";
        lock (Gate)
        {
            try
            {
                var file = Path.Combine(dir, $"node-{DateTime.Now:yyyyMMdd}.log");
                File.AppendAllText(file, line + Environment.NewLine);
            }
            catch
            {
                // ignore
            }
        }
    }

    private static void Cleanup(string dir)
    {
        var files = Directory.GetFiles(dir, "node-*.log")
            .Select(f => new FileInfo(f))
            .OrderByDescending(f => f.LastWriteTimeUtc)
            .ToList();
        var cutoff = DateTime.UtcNow.AddDays(-14);
        for (var i = 0; i < files.Count; i++)
        {
            try
            {
                if (i >= 10 || files[i].LastWriteTimeUtc < cutoff) files[i].Delete();
            }
            catch
            {
                // ignore
            }
        }
    }
}
