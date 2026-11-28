using System.Text;
using System.Text.Json.Nodes;
using DshRemoteNode.Net;
using DshRemoteNode.Pools;

namespace DshRemoteNode.Terminal;

/// <summary>Bounded raw VT buffer with absolute offsets for reconnect reads.</summary>
internal sealed class TerminalBuffer
{
    private readonly byte[] _buffer;
    private readonly object _gate = new();
    private int _start;
    private int _count;
    private long _end;

    public TerminalBuffer(int capacity)
    {
        _buffer = new byte[Math.Max(4096, capacity)];
    }

    public long FirstAvailable
    {
        get
        {
            lock (_gate) return _end - _count;
        }
    }

    public long End
    {
        get
        {
            lock (_gate) return _end;
        }
    }

    public void Append(byte[] data, int offset, int count)
    {
        if (count <= 0) return;
        lock (_gate)
        {
            if (count >= _buffer.Length)
            {
                var start = offset + count - _buffer.Length;
                Buffer.BlockCopy(data, start, _buffer, 0, _buffer.Length);
                _start = 0;
                _count = _buffer.Length;
                _end += count;
                return;
            }
            var overflow = Math.Max(0, _count + count - _buffer.Length);
            if (overflow > 0)
            {
                _start = (_start + overflow) % _buffer.Length;
                _count -= overflow;
            }
            var write = (_start + _count) % _buffer.Length;
            var first = Math.Min(count, _buffer.Length - write);
            Buffer.BlockCopy(data, offset, _buffer, write, first);
            if (first < count) Buffer.BlockCopy(data, offset + first, _buffer, 0, count - first);
            _count += count;
            _end += count;
        }
    }

    public byte[] Read(long offset, int maxBytes, out long nextOffset, out bool gap)
    {
        lock (_gate)
        {
            var first = _end - _count;
            var from = Math.Max(offset, first);
            gap = offset < first;
            nextOffset = from;
            if (from >= _end) return Array.Empty<byte>();
            var available = _end - from;
            var length = (int)Math.Min(Math.Max(1, maxBytes), available);
            var result = new byte[length];
            var index = (int)((from - first + _start) % _buffer.Length);
            var firstPart = Math.Min(length, _buffer.Length - index);
            Buffer.BlockCopy(_buffer, index, result, 0, firstPart);
            if (firstPart < length) Buffer.BlockCopy(_buffer, 0, result, firstPart, length - firstPart);
            nextOffset = from + length;
            return result;
        }
    }
}

/// <summary>One user-facing sidebar terminal owned by a DSH session.</summary>
internal sealed class TerminalSession : IDisposable
{
    private readonly object _gate = new();
    private readonly TerminalBuffer _buffer;
    private readonly ConPtyProcess _process;
    private readonly TerminalProfile _profile;
    private bool _closed;
    private string _status = "running";
    private int? _exitCode;
    private DateTimeOffset _lastActivity;

    public TerminalSession(string id, string sessionId, string title, string cwd,
        TerminalProfile profile, int columns, int rows, ConPtyProcess process)
    {
        Id = id;
        SessionId = sessionId;
        Title = title;
        Cwd = cwd;
        Columns = columns;
        Rows = rows;
        _profile = profile;
        _process = process;
        Pid = process.Pid;
        CreatedAt = DateTimeOffset.Now;
        _lastActivity = CreatedAt;
        _buffer = new TerminalBuffer(2 * 1024 * 1024);
        _process.Output += OnOutput;
        _process.Exited += OnExited;
    }

    public string Id { get; }
    public string SessionId { get; }
    public string Title { get; }
    public string Cwd { get; }
    public int Columns { get; private set; }
    public int Rows { get; private set; }
    public int Pid { get; }
    public DateTimeOffset CreatedAt { get; }
    public TerminalProfile Profile => _profile;

    public string Status
    {
        get
        {
            lock (_gate) return _status;
        }
    }

    public int? ExitCode
    {
        get
        {
            lock (_gate) return _exitCode;
        }
    }

    public bool IsRunning
    {
        get
        {
            lock (_gate) return _status == "running";
        }
    }

    public event Action<string, long, byte[]>? Output;
    public event Action<string, int?>? Exited;

    private void OnOutput(byte[] data, int count)
    {
        if (count <= 0) return;
        var payload = new byte[count];
        Buffer.BlockCopy(data, 0, payload, 0, count);
        long offset;
        lock (_gate)
        {
            if (_closed) return;
            offset = _buffer.End;
            _buffer.Append(payload, 0, payload.Length);
            _lastActivity = DateTimeOffset.Now;
        }
        try
        {
            Output?.Invoke(Id, offset, payload);
        }
        catch (Exception ex)
        {
            Log.Exception("terminal output handler", ex);
        }
    }

    private void OnExited(ConPtyProcess process)
    {
        int? exitCode;
        lock (_gate)
        {
            if (_status == "closed") return;
            _status = "exited";
            _exitCode = process.ExitCode;
            exitCode = _exitCode;
        }
        try
        {
            Exited?.Invoke(Id, exitCode);
        }
        catch (Exception ex)
        {
            Log.Exception("terminal exit handler", ex);
        }
    }

    public void Write(byte[] data)
    {
        lock (_gate)
        {
            if (_closed || _status != "running")
                throw new OpException("terminal_not_found", "terminal is not running");
        }
        _process.Write(data);
    }

    public void Resize(int columns, int rows)
    {
        columns = Math.Clamp(columns, 20, 500);
        rows = Math.Clamp(rows, 5, 200);
        lock (_gate)
        {
            Columns = columns;
            Rows = rows;
        }
        _process.Resize(columns, rows);
    }

    public JsonObject Read(long offset, int maxBytes)
    {
        var data = _buffer.Read(offset, Math.Clamp(maxBytes <= 0 ? 65536 : maxBytes, 1, 1024 * 1024),
            out var nextOffset, out var gap);
        lock (_gate)
        {
            return J.Obj(
                ("terminal_id", Id),
                ("offset", offset),
                ("next_offset", nextOffset),
                ("data_b64", Convert.ToBase64String(data)),
                ("gap", gap),
                ("eof", _status != "running"),
                ("status", _status),
                ("exit_code", _exitCode),
                ("cols", Columns),
                ("rows", Rows));
        }
    }

    public JsonObject ListJson()
    {
        lock (_gate)
        {
            return J.Obj(
                ("terminal_id", Id),
                ("title", Title),
                ("session_id", SessionId),
                ("cwd", Cwd),
                ("pid", Pid),
                ("status", _status),
                ("exit_code", _exitCode),
                ("cols", Columns),
                ("rows", Rows),
                ("created_at", CreatedAt.ToString("o")),
                ("last_activity", _lastActivity.ToString("o")),
                ("terminal", _profile.ToActiveJson(null)));
        }
    }

    public JsonObject Close()
    {
        lock (_gate)
        {
            if (_status == "closed") return J.Obj(("closed", true));
            _status = "closed";
            _closed = true;
        }
        try { _process.Close(); } catch { /* already gone */ }
        try { Exited?.Invoke(Id, _exitCode); } catch { /* ignore */ }
        return J.Obj(("closed", true));
    }

    public void Dispose()
    {
        try { _process.Dispose(); } catch { /* ignore */ }
    }
}
