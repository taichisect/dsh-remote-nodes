using System.Text.Json.Nodes;
using DshRemoteNode.Net;
using DshRemoteNode.Pools;

namespace DshRemoteNode.Terminal;

/// <summary>
/// User-facing sidebar terminals. They are separate from the agent's line
/// shells: each one is a real ConPTY and appears in the node resource view.
/// </summary>
public sealed class TerminalPool : IDisposable
{
    private readonly object _gate = new();
    private readonly Dictionary<string, TerminalSession> _sessions = new(StringComparer.Ordinal);
    private readonly JobObject _job;
    private readonly Func<TerminalProfile> _profile;
    private bool _disposed;

    public TerminalPool(JobObject job, Func<TerminalProfile> profile)
    {
        _job = job;
        _profile = profile;
    }

    /// <summary>Live raw VT output for the Host bridge.</summary>
    public event Action<string, long, byte[]>? Output;

    /// <summary>Terminal exit, including explicit close.</summary>
    public event Action<string, int?>? Exited;

    public int Count
    {
        get
        {
            lock (_gate) return _sessions.Count;
        }
    }

    public int RunningCount
    {
        get
        {
            lock (_gate) return _sessions.Values.Count(session => session.IsRunning);
        }
    }

    public JsonObject Open(string sessionId, string? cwd, string? title, int columns, int rows)
    {
        if (string.IsNullOrEmpty(sessionId)) throw new OpException("unknown_session", "missing session id");
        var profile = _profile();
        if (!profile.Available)
            throw new OpException("not_supported", $"terminal profile '{profile.Id}' is unavailable");
        var workDir = string.IsNullOrWhiteSpace(cwd) ? null : cwd.Trim();
        if (workDir != null && !Directory.Exists(workDir))
            throw new OpException("not_found", "working directory does not exist");
        if (workDir == null) workDir = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

        var arguments = profile.Type switch
        {
            TerminalType.PowerShell => "-NoLogo -NoProfile",
            TerminalType.Cmd => "/Q /D",
            _ => throw new OpException("not_supported", "terminal profile is not supported"),
        };
        columns = Math.Clamp(columns <= 0 ? 120 : columns, 20, 500);
        rows = Math.Clamp(rows <= 0 ? 30 : rows, 5, 200);
        var id = "term_" + Guid.NewGuid().ToString("n")[..12];
        ConPtyProcess process;
        try
        {
            process = ConPtyProcess.Start(profile.Executable, arguments, workDir, columns, rows, _job);
        }
        catch (Exception ex)
        {
            Log.Exception("terminal spawn", ex);
            throw new OpException("internal", $"failed to start {profile.TypeKey} terminal");
        }
        var terminalTitle = string.IsNullOrWhiteSpace(title) ? profile.Label : title.Trim();
        var session = new TerminalSession(id, sessionId, terminalTitle, workDir, profile, columns, rows, process);
        session.Output += (terminalId, offset, data) =>
        {
            try { Output?.Invoke(terminalId, offset, data); } catch (Exception ex) { Log.Exception("terminal output", ex); }
        };
        session.Exited += (terminalId, exitCode) =>
        {
            bool removed;
            lock (_gate) removed = _sessions.Remove(terminalId);
            try { Exited?.Invoke(terminalId, exitCode); } catch (Exception ex) { Log.Exception("terminal exit", ex); }
            if (removed) Log.Info($"terminal exited and removed id={terminalId} session={sessionId}");
            // The exit event can arrive on the ConPTY wait thread. Dispose from
            // the thread pool so Close() never waits on the task that raised it.
            _ = Task.Run(() =>
            {
                try { session.Dispose(); } catch (Exception ex) { Log.Exception("terminal dispose after exit", ex); }
            });
        };
        lock (_gate)
        {
            if (_disposed)
            {
                session.Dispose();
                throw new OpException("internal", "node is shutting down");
            }
            _sessions[id] = session;
        }
        Log.Info($"terminal open id={id} pid={process.Pid} session={sessionId} profile={profile.Id}");
        return J.Obj(
            ("terminal_id", id),
            ("title", terminalTitle),
            ("cwd", workDir),
            ("pid", process.Pid),
            ("cols", columns),
            ("rows", rows),
            ("status", "running"),
            ("terminal", profile.ToActiveJson(null)));
    }

    public JsonObject Write(string sessionId, string terminalId, byte[] data)
    {
        var session = Require(sessionId, terminalId);
        session.Write(data);
        return J.Obj(("written", data.Length));
    }

    public JsonObject Resize(string sessionId, string terminalId, int columns, int rows)
    {
        var session = Require(sessionId, terminalId);
        session.Resize(columns, rows);
        return J.Obj(("cols", session.Columns), ("rows", session.Rows));
    }

    public JsonObject Read(string sessionId, string terminalId, long offset, int maxBytes)
    {
        var session = Require(sessionId, terminalId);
        return session.Read(offset, maxBytes);
    }

    public JsonObject Close(string sessionId, string terminalId)
    {
        TerminalSession? session;
        lock (_gate)
        {
            _sessions.TryGetValue(terminalId, out session);
            if (session != null && session.SessionId == sessionId) _sessions.Remove(terminalId);
            else session = null;
        }
        if (session == null) throw new OpException("terminal_not_found", "terminal is not open in this session");
        var result = session.Close();
        session.Dispose();
        Log.Info($"terminal close id={terminalId} session={sessionId}");
        return result;
    }

    public JsonObject List(string sessionId)
    {
        List<TerminalSession> copy;
        lock (_gate)
        {
            copy = _sessions.Values.Where(session => session.SessionId == sessionId).ToList();
        }
        var array = new JsonArray();
        foreach (var session in copy) array.Add(session.ListJson());
        return J.Obj(("terminals", array));
    }

    /// <summary>Resource rows for `node.resources`; never includes line shells.</summary>
    public JsonArray ResourcesJson()
    {
        List<TerminalSession> copy;
        lock (_gate) copy = _sessions.Values.ToList();
        var array = new JsonArray();
        foreach (var session in copy) array.Add(session.ListJson());
        return array;
    }

    public int CloseSessionTerminals(string sessionId)
    {
        List<TerminalSession> targets;
        lock (_gate)
        {
            targets = _sessions.Values.Where(session => session.SessionId == sessionId).ToList();
            foreach (var session in targets) _sessions.Remove(session.Id);
        }
        foreach (var session in targets)
        {
            try { session.Close(); } catch { /* ignore */ }
            try { session.Dispose(); } catch { /* ignore */ }
        }
        return targets.Count;
    }

    public bool CloseAny(string terminalId)
    {
        TerminalSession? session;
        lock (_gate)
        {
            _sessions.TryGetValue(terminalId, out session);
            if (session != null) _sessions.Remove(terminalId);
        }
        if (session == null) return false;
        try { session.Close(); } catch { /* ignore */ }
        try { session.Dispose(); } catch { /* ignore */ }
        return true;
    }

    private TerminalSession Require(string sessionId, string terminalId)
    {
        lock (_gate)
        {
            if (!_sessions.TryGetValue(terminalId, out var session) || session.SessionId != sessionId)
                throw new OpException("terminal_not_found", "terminal is not open in this session");
            return session;
        }
    }

    public void Dispose()
    {
        List<TerminalSession> copy;
        lock (_gate)
        {
            _disposed = true;
            copy = _sessions.Values.ToList();
            _sessions.Clear();
        }
        foreach (var session in copy)
        {
            try { session.Close(); } catch { /* ignore */ }
            try { session.Dispose(); } catch { /* ignore */ }
        }
    }
}
