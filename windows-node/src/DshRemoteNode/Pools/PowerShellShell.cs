using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using DshRemoteNode.Net;
using DshRemoteNode.Terminal;

namespace DshRemoteNode.Pools;

/// <summary>
/// Persistent Windows PowerShell shell over redirected stdin/stdout.
///
/// The startup script pins UTF-8, installs a prompt function that prints a
/// unique marker with `$?`/`$LASTEXITCODE`, and prints a ready marker. Each
/// command is one line; multi-line blocks are not supported by this line shell.
/// </summary>
internal sealed class PowerShellShell : IShellSession
{
    private const int BufferCapacity = 1024 * 1024;

    private readonly object _gate = new();
    private readonly RingBuffer _buffer = new(BufferCapacity);
    private readonly ShellProcess _process;
    private readonly PoolShellOwner _owner;
    private readonly TerminalProfile _terminal;
    private readonly string _token;
    private readonly Regex _promptRegex;
    private readonly Regex _readyRegex;
    private readonly System.Text.Decoder _decoder = new UTF8Encoding(false).GetDecoder();
    private readonly char[] _charBuffer = new char[16384];
    private string _scanTail = "";
    private bool _gap;
    private bool _closed;
    private ShellCommandRecord? _active;
    private ShellCommandRecord? _last;
    private TaskCompletionSource<bool>? _startupPromptTcs;
    private long _streamLen;
    private long _promptCountedUntil;
    private int _promptCount;

    public PowerShellShell(string shellId, string sessionId, string title, string cwd, TerminalProfile terminal,
        string token, ShellProcess process, PoolShellOwner owner)
    {
        ShellId = shellId;
        SessionId = sessionId;
        Title = title;
        Cwd = cwd;
        _terminal = terminal;
        _token = token;
        _process = process;
        _owner = owner;
        _promptRegex = new Regex(
            "__DSHNODE_PROMPT_" + Regex.Escape(token) + "__\\s+(True|False)\\s+(-?\\d+)?",
            RegexOptions.Compiled | RegexOptions.CultureInvariant);
        _readyRegex = new Regex("__DSHNODE_READY_" + Regex.Escape(token) + "__");
        CreatedAt = DateTimeOffset.Now;
        _process.ProcessExited += OnProcessExited;
    }

    public string ShellId { get; }
    public string SessionId { get; }
    public string Title { get; private set; }
    public string Cwd { get; private set; }
    public DateTimeOffset CreatedAt { get; }
    public int Pid => _process.Pid;
    public TerminalProfile Terminal => _terminal;

    public bool IsClosed
    {
        get
        {
            lock (_gate) return _closed;
        }
    }

    public bool HasRunningCommand
    {
        get
        {
            lock (_gate) return _active is { Status: "running" };
        }
    }

    public int UnreadBytes
    {
        get
        {
            lock (_gate) return _buffer.Count;
        }
    }

    public bool Gap
    {
        get
        {
            lock (_gate) return _gap;
        }
    }

    public async Task StartAsync(int timeoutMs = 10000)
    {
        var tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_gate)
        {
            _startupPromptTcs = tcs;
            _scanTail = "";
            _streamLen = 0;
            _promptCountedUntil = 0;
            _promptCount = 0;
        }
        _process.StartReading();
        var completed = await Task.WhenAny(tcs.Task, Task.Delay(timeoutMs)).ConfigureAwait(false);
        if (completed != tcs.Task)
            throw new OpException("timeout", "PowerShell did not become ready in time");
        lock (_gate)
        {
            _buffer.Clear();
            _gap = false;
            _startupPromptTcs = null;
            _scanTail = "";
            _streamLen = 0;
            _promptCountedUntil = 0;
        }
    }

    public void OnOutput(byte[] data, int count)
    {
        var chars = _charBuffer;
        int charCount;
        ShellCommandRecord? completedRecord = null;
        var completedExit = 0;
        TaskCompletionSource<bool>? startupPrompt = null;
        lock (_gate)
        {
            if (_closed) return;
            try
            {
                charCount = _decoder.GetChars(data, 0, count, chars, 0, false);
            }
            catch
            {
                charCount = Encoding.UTF8.GetCharCount(data, 0, count);
                chars = Encoding.UTF8.GetChars(data, 0, count);
            }

            var appendBytes = Encoding.UTF8.GetBytes(chars, 0, charCount);
            var droppedBefore = _buffer.DroppedBytes;
            _buffer.Append(appendBytes, 0, appendBytes.Length);
            if (_buffer.DroppedBytes > droppedBefore) _gap = true;

            var text = new string(chars, 0, charCount);
            var tailLen = _scanTail.Length;
            var window = _scanTail + text;
            var baseOffset = _streamLen - tailLen;
            _streamLen += text.Length;

            foreach (Match match in _promptRegex.Matches(window))
            {
                var absolute = baseOffset + match.Index;
                if (absolute < _promptCountedUntil) continue;
                _promptCountedUntil = absolute + match.Length;
                _promptCount++;
                if (_startupPromptTcs != null)
                {
                    startupPrompt = _startupPromptTcs;
                    _startupPromptTcs = null;
                    continue;
                }
                if (_active is not { Status: "running" } active) continue;
                active.PromptCount = _promptCount;
                active.ExitCode = ParseExitCode(match.Groups[1].Value, match.Groups[2].Value);
                active.Status = active.ExitCode == 0 ? "completed" : "failed";
                active.EndedAt = DateTimeOffset.Now;
                active.MarkerParsed = true;
                completedExit = active.ExitCode.Value;
                completedRecord = active;
                _last = active;
                _active = null;
                break;
            }

            const int tail = 192;
            _scanTail = window.Length > tail ? window[^tail..] : window;
            if (completedRecord != null)
            {
                _scanTail = "";
                _promptCountedUntil = _streamLen;
            }
        }

        if (startupPrompt != null) startupPrompt.TrySetResult(true);
        if (completedRecord != null) CompleteCommand(completedRecord, completedExit);
    }

    private static int ParseExitCode(string ok, string exitCode)
    {
        if (int.TryParse(exitCode, out var parsed)) return parsed;
        return string.Equals(ok, "True", StringComparison.OrdinalIgnoreCase) ? 0 : 1;
    }

    private void CompleteCommand(ShellCommandRecord record, int exitCode)
    {
        _owner.OnCommandCompleted(this, record);
        lock (_waitGate) _waiter?.TrySetResult(true);
        Log.Info($"powershell command completed id={ShellId} exit={exitCode}");
    }

    private readonly object _waitGate = new();
    private System.Threading.Tasks.TaskCompletionSource<bool>? _waiter;

    private void OnProcessExited(ShellProcess process)
    {
        ShellCommandRecord? record = null;
        lock (_gate)
        {
            if (_active != null)
            {
                _active.Status = "failed";
                _active.EndedAt = DateTimeOffset.Now;
                record = _active;
                _last = _active;
                _active = null;
            }
            _closed = true;
        }
        if (record != null) _owner.OnCommandCompleted(this, record);
        lock (_waitGate) _waiter?.TrySetResult(true);
        Log.Info($"powershell closed id={ShellId} pid={Pid} exit={_process.ExitCode}");
    }

    public async Task<JsonObject> ExecAsync(string requestId, string command, int waitMs, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(command)) throw new OpException("bad_request", "command is required");
        waitMs = Math.Clamp(waitMs <= 0 ? 15000 : waitMs, 1000, 120000);

        ShellCommandRecord record;
        var waiter = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_gate)
        {
            if (_closed) throw new OpException("shell_not_found", "shell is closed");
            if (_active is { Status: "running" })
                throw new OpException("shell_busy", "shell is still running a command");
            record = new ShellCommandRecord
            {
                RequestId = requestId,
                MarkerToken = _token,
                PromptToken = _token,
                PromptCount = _promptCount,
                Status = "running",
                StartedAt = DateTimeOffset.Now,
            };
            _active = record;
            _last = record;
            _promptCountedUntil = _streamLen;
            _scanTail = "";
        }
        lock (_waitGate) _waiter = waiter;

        try
        {
            // One line per command. The line shell does not implement a
            // continuation prompt; use ';' or a script file for multi-line work.
            _process.WriteText(command + "\r\n");
        }
        catch (OpException)
        {
            CompleteCommand(record, -1);
            throw;
        }

        using var cancelReg = ct.Register(() => waiter.TrySetResult(true));
        var completed = await Task.WhenAny(waiter.Task, Task.Delay(waitMs)).ConfigureAwait(false);

        string status;
        int? exitCode = null;
        bool outputGap;
        string output;
        lock (_gate)
        {
            outputGap = record.OutputGap;
            record.OutputGap = false;
        }
        if (completed == waiter.Task)
        {
            lock (_gate)
            {
                status = record.Status;
                exitCode = record.ExitCode;
            }
            output = ReadFromBuffer(256 * 1024, out var gapNow);
            outputGap |= gapNow;
        }
        else
        {
            status = "running";
            output = ReadFromBuffer(256 * 1024, out var gapNow);
            outputGap |= gapNow;
        }

        var result = J.Obj(
            ("request_id", requestId),
            ("status", status),
            ("output_gap", outputGap),
            ("shell_kind", Terminal.TypeKey),
            ("terminal", Terminal.ToActiveJson(null)));
        if (exitCode != null) result["exit_code"] = exitCode.Value;
        if (output.Length > 0) result["output"] = output;
        return result;
    }

    public JsonObject Read(string sessionId, string shellId, int maxBytes)
    {
        if (maxBytes <= 0) maxBytes = 256 * 1024;
        maxBytes = Math.Min(maxBytes, 1024 * 1024);
        string data;
        int unread;
        bool gap;
        string status;
        bool eof;
        lock (_gate)
        {
            gap = _gap;
            _gap = false;
            data = ReadFromBuffer(maxBytes, out _);
            unread = _buffer.Count;
            status = _active?.Status ?? _last?.Status ?? "idle";
            eof = _closed;
        }
        return J.Obj(
            ("data", data),
            ("eof", eof),
            ("gap", gap),
            ("unread_bytes", unread),
            ("status", status));
    }

    private string ReadFromBuffer(int maxBytes, out bool gap)
    {
        gap = false;
        if (_buffer.Count == 0) return "";
        var bytes = _buffer.Take(maxBytes);
        var text = Encoding.UTF8.GetString(bytes);
        text = _promptRegex.Replace(text, "");
        text = _readyRegex.Replace(text, "");
        text = text.Replace("\r\n", "\n");
        return text;
    }

    public JsonObject Result()
    {
        lock (_gate)
        {
            var record = _last;
            if (record == null) return J.Obj(("status", "idle"), ("output_gap", false));
            var o = J.Obj(
                ("request_id", record.RequestId),
                ("status", record.Status),
                ("output_gap", record.OutputGap),
                ("shell_kind", Terminal.TypeKey),
                ("terminal", Terminal.ToActiveJson(null)),
                ("started_at", record.StartedAt.ToString("o")));
            if (record.ExitCode != null) o["exit_code"] = record.ExitCode.Value;
            if (record.EndedAt != null) o["ended_at"] = record.EndedAt.Value.ToString("o");
            return o;
        }
    }

    public JsonObject Write(string data, bool newline)
    {
        var payload = data ?? "";
        if (newline) payload += "\r\n";
        _process.WriteText(payload);
        return J.Obj(("written", payload.Length));
    }

    public JsonObject Signal(string signal)
    {
        switch ((signal ?? "").Trim().ToLowerInvariant())
        {
            case "ctrl-c":
            case "ctrl-c-event":
            case "ctrlc":
                return CtrlEvent(false);
            case "ctrl-break":
            case "ctrl-break-event":
            case "ctrlbreak":
                return CtrlEvent(true);
            case "kill":
                _process.KillTree();
                return J.Obj(("delivered", true));
            default:
                throw new OpException("bad_request", "unknown signal");
        }
    }

    private JsonObject CtrlEvent(bool breakEvent)
    {
        var delivered = _process.SendConsoleCtrl(breakEvent);
        return delivered ? J.Obj(("delivered", true)) : J.Obj(("delivered", false), ("code", "no_console"));
    }

    public JsonObject ListEntry()
    {
        lock (_gate)
        {
            return J.Obj(
                ("shell_id", ShellId),
                ("title", Title),
                ("cwd", Cwd),
                ("status", _active?.Status ?? _last?.Status ?? "idle"),
                ("session_id", SessionId),
                ("created_at", CreatedAt.ToString("o")),
                ("unread_bytes", _buffer.Count),
                ("gap", _gap),
                ("shell_kind", Terminal.TypeKey),
                ("terminal", Terminal.ToActiveJson(null)));
        }
    }

    public void SetTitle(string? title)
    {
        if (!string.IsNullOrWhiteSpace(title)) Title = title.Trim();
    }

    public void SetCwd(string cwd) => Cwd = cwd;

    public void Dispose()
    {
        lock (_gate)
        {
            _closed = true;
            if (_active is { Status: "running" } active)
            {
                active.Status = "failed";
                active.EndedAt = DateTimeOffset.Now;
                _last = active;
                _active = null;
            }
        }
        lock (_waitGate) _waiter?.TrySetResult(true);
        try
        {
            _process.KillTree();
        }
        catch
        {
            // ignore
        }
        _process.Dispose();
    }
}
