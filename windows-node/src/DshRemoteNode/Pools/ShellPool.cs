using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading;
using System.Text.RegularExpressions;
using DshRemoteNode.Net;
using DshRemoteNode.Terminal;
using DshRemoteNode.Win32;
using Microsoft.Win32.SafeHandles;

namespace DshRemoteNode.Pools;

/// <summary>Process-wide Job Object with kill-on-close: shells/browsers never outlive the node.</summary>
public sealed class JobObject : IDisposable
{
    private IntPtr _handle;
    private bool _disposed;

    public JobObject()
    {
        _handle = Native.CreateJobObjectW(IntPtr.Zero, null);
        if (_handle == IntPtr.Zero) throw new InvalidOperationException("CreateJobObject failed");
        var info = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        var size = Marshal.SizeOf<Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION>();
        var ptr = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(info, ptr, false);
            Native.SetInformationJobObject(_handle, Native.JobObjectExtendedLimitInformation, ptr, (uint)size);
        }
        finally
        {
            Marshal.FreeHGlobal(ptr);
        }
    }

    public void Assign(IntPtr processHandle)
    {
        if (_handle == IntPtr.Zero || processHandle == IntPtr.Zero) return;
        try
        {
            Native.AssignProcessToJobObject(_handle, processHandle);
        }
        catch
        {
            // ignore; explicit kill paths exist as well
        }
    }

    public void Assign(Process process)
    {
        try
        {
            Assign(process.Handle);
        }
        catch
        {
            // process already gone
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (_handle != IntPtr.Zero)
        {
            Native.CloseHandle(_handle);
            _handle = IntPtr.Zero;
        }
    }
}

/// <summary>Fixed-size byte ring buffer that drops the oldest bytes on overflow.</summary>
public sealed class RingBuffer
{
    private readonly byte[] _buffer;
    private int _start;
    private int _count;
    private long _dropped;

    public RingBuffer(int capacity) => _buffer = new byte[capacity];

    public int Count => _count;
    public long DroppedBytes => _dropped;
    public int Capacity => _buffer.Length;

    public void Append(byte[] data, int offset, int count)
    {
        if (count <= 0) return;
        while (count > 0)
        {
            if (_count == _buffer.Length)
            {
                // drop one oldest byte
                _start = (_start + 1) % _buffer.Length;
                _count--;
                _dropped++;
            }
            var write = (_start + _count) % _buffer.Length;
            var chunk = Math.Min(count, _buffer.Length - _count);
            chunk = Math.Min(chunk, _buffer.Length - write);
            Buffer.BlockCopy(data, offset, _buffer, write, chunk);
            _count += chunk;
            offset += chunk;
            count -= chunk;
        }
    }

    /// <summary>Remove and return up to maxBytes from the oldest end.</summary>
    public byte[] Take(int maxBytes)
    {
        var n = Math.Min(maxBytes, _count);
        if (n <= 0) return Array.Empty<byte>();
        var result = new byte[n];
        var first = Math.Min(n, _buffer.Length - _start);
        Buffer.BlockCopy(_buffer, _start, result, 0, first);
        if (first < n) Buffer.BlockCopy(_buffer, 0, result, first, n - first);
        _start = (_start + n) % _buffer.Length;
        _count -= n;
        return result;
    }

    public void Clear()
    {
        _start = 0;
        _count = 0;
    }
}

/// <summary>
/// The OEM code page cmd.exe uses for redirected stdin/stdout. cmd switches to
/// UTF-8 through `chcp 65001` cannot be used with a redirected stdin pipe:
/// non-ASCII input then triggers the built-in `More?` continuation prompt.
/// </summary>
internal static class CmdText
{
    public static readonly Encoding Encoding = CreateEncoding();

    private static Encoding CreateEncoding()
    {
        try
        {
            Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
            var codePage = (int)Native.GetOEMCP();
            if (codePage <= 0) return Encoding.UTF8;
            return Encoding.GetEncoding(codePage, EncoderFallback.ReplacementFallback,
                DecoderFallback.ReplacementFallback);
        }
        catch (Exception ex)
        {
            Log.Exception("cmd OEM encoding", ex);
            return Encoding.UTF8;
        }
    }
}

/// <summary>A persistent cmd.exe process with redirected pipes and a hidden console.</summary>
internal sealed class ShellProcess : IDisposable
{
    private readonly Action<byte[], int> _onOutput;
    private readonly FileStream _stdin;
    private readonly FileStream _stdout;
    private readonly Task _readerTask;
    private readonly Task _waitTask;
    private readonly ManualResetEventSlim _readGate;
    private readonly object _gate = new();
    private bool _disposed;

    public int Pid { get; }
    public IntPtr ProcessHandle { get; }
    public bool Exited { get; private set; }
    public int? ExitCode { get; private set; }

    public event Action<ShellProcess>? ProcessExited;

    private ShellProcess(IntPtr processHandle, IntPtr threadHandle, int pid,
        SafeFileHandle stdinWrite, SafeFileHandle stdoutRead, Action<byte[], int> onOutput,
        bool startReading = true)
    {
        Pid = pid;
        ProcessHandle = processHandle;
        Native.CloseHandle(threadHandle);
        _onOutput = onOutput;
        _stdin = new FileStream(stdinWrite, FileAccess.Write, 16384, isAsync: false);
        _stdout = new FileStream(stdoutRead, FileAccess.Read, 16384, isAsync: false);
        _readGate = new ManualResetEventSlim(startReading);
        _readerTask = Task.Factory.StartNew(ReadLoop, TaskCreationOptions.LongRunning);
        _waitTask = Task.Factory.StartNew(WaitLoop, TaskCreationOptions.LongRunning);
    }

    /// <summary>Allow the reader thread to drain the pipe after the shell is registered in the pool.</summary>
    public void StartReading() => _readGate.Set();

    public static ShellProcess Spawn(string? workingDirectory, Action<byte[], int> onOutput)
    {
        var comspec = Environment.GetEnvironmentVariable("COMSPEC");
        if (string.IsNullOrWhiteSpace(comspec) || !File.Exists(comspec))
            comspec = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        return SpawnCommand(comspec, "/Q /D /V:ON /K", workingDirectory, onOutput);
    }

    public static ShellProcess SpawnPowerShell(string executable, string token, string? workingDirectory,
        Action<byte[], int> onOutput)
    {
        return SpawnCommand(executable, PowerShellStartupArguments(token), workingDirectory, onOutput, startReading: false);
    }

    private static ShellProcess SpawnCommand(string executable, string arguments, string? workingDirectory,
        Action<byte[], int> onOutput, bool startReading = true)
    {
        var sa = new Native.SECURITY_ATTRIBUTES
        {
            nLength = Marshal.SizeOf<Native.SECURITY_ATTRIBUTES>(),
            bInheritHandle = true,
        };

        if (!Native.CreatePipe(out var stdinRead, out var stdinWrite, ref sa, 65536))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(stdin) failed");
        if (!Native.CreatePipe(out var stdoutRead, out var stdoutWrite, ref sa, 65536))
        {
            Native.CloseHandle(stdinRead);
            Native.CloseHandle(stdinWrite);
            throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(stdout) failed");
        }

        try
        {
            // The child must inherit the read end of stdin and the write end of stdout;
            // our process must not inherit its ends of the pipes.
            Native.SetHandleInformation(stdinWrite, Native.HANDLE_FLAG_INHERIT, 0);
            Native.SetHandleInformation(stdoutRead, Native.HANDLE_FLAG_INHERIT, 0);

            var si = new Native.STARTUPINFO
            {
                cb = Marshal.SizeOf<Native.STARTUPINFO>(),
                dwFlags = (int)(Native.STARTF_USESTDHANDLES | Native.STARTF_USESHOWWINDOW),
                wShowWindow = Native.SW_HIDE,
                hStdInput = stdinRead,
                hStdOutput = stdoutWrite,
                hStdError = stdoutWrite,
            };
            var commandLine = new StringBuilder("\"" + executable + "\" " + arguments);
            // CREATE_NEW_CONSOLE gives the shell its own (hidden) console so that
            // GenerateConsoleCtrlEvent can deliver ctrl-c/ctrl-break to its process
            // group; CREATE_NEW_PROCESS_GROUP makes it a signalable group.
            var flags = Native.CREATE_NEW_CONSOLE | Native.CREATE_NEW_PROCESS_GROUP;
            if (!Native.CreateProcessW(executable, commandLine, IntPtr.Zero, IntPtr.Zero, true,
                    flags, IntPtr.Zero, string.IsNullOrEmpty(workingDirectory) ? null : workingDirectory,
                    ref si, out var pi))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), $"CreateProcess({Path.GetFileName(executable)}) failed");
            }

            var stdinHandle = new SafeFileHandle(stdinWrite, ownsHandle: true);
            var stdoutHandle = new SafeFileHandle(stdoutRead, ownsHandle: true);
            return new ShellProcess(pi.hProcess, pi.hThread, pi.dwProcessId, stdinHandle, stdoutHandle, onOutput, startReading);
        }
        finally
        {
            Native.CloseHandle(stdinRead);
            Native.CloseHandle(stdoutWrite);
        }
    }

    private static string PowerShellStartupArguments(string token)
    {
        var script = $$"""
chcp 65001 > $null
$enc = New-Object System.Text.UTF8Encoding $false
try { [Console]::InputEncoding = $enc } catch {}
try { [Console]::OutputEncoding = $enc } catch {}
$OutputEncoding = $enc
$ProgressPreference = 'SilentlyContinue'
$global:__DSHNODE_TOKEN = '{{token}}'
function prompt {
  $ok = $?
  $ec = $LASTEXITCODE
  Write-Host -NoNewline ("__DSHNODE_PROMPT_{0}__ {1} {2}`n" -f $global:__DSHNODE_TOKEN, $ok, $ec)
  $global:LASTEXITCODE = $null
  "PS> "
}
Write-Host -NoNewline ("__DSHNODE_READY_{0}__`n" -f $global:__DSHNODE_TOKEN)
""";
        var encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(script));
        return "-NoLogo -NoProfile -NoExit -EncodedCommand " + encoded;
    }

    private void ReadLoop()
    {
        var buffer = new byte[16384];
        try
        {
            _readGate.Wait();
            while (true)
            {
                var n = _stdout.Read(buffer, 0, buffer.Length);
                if (n <= 0) break;
                try
                {
                    _onOutput(buffer, n);
                }
                catch (Exception ex)
                {
                    Log.Exception("shell output handler", ex);
                }
            }
        }
        catch (Exception)
        {
            // Pipe closed while the shell is being torn down.
        }
    }

    private void WaitLoop()
    {
        try
        {
            Native.WaitForSingleObject(ProcessHandle, Native.INFINITE);
            Native.GetExitCodeProcess(ProcessHandle, out var code);
            lock (_gate)
            {
                Exited = true;
                ExitCode = unchecked((int)code);
            }
        }
        catch
        {
            lock (_gate)
            {
                Exited = true;
            }
        }
        finally
        {
            try
            {
                ProcessExited?.Invoke(this);
            }
            catch (Exception ex)
            {
                Log.Exception("shell exited handler", ex);
            }
        }
    }

    public bool IsAlive
    {
        get
        {
            lock (_gate) return !Exited;
        }
    }

    public void WriteRaw(byte[] data)
    {
        try
        {
            _stdin.Write(data, 0, data.Length);
            _stdin.Flush();
        }
        catch (Exception ex)
        {
            throw new OpException("shell_not_found", $"shell stdin is closed: {ex.GetType().Name}");
        }
    }

    public void WriteText(string text) => WriteRaw(Encoding.UTF8.GetBytes(text));

    /// <summary>Deliver a console control event to the shell's (hidden) console.</summary>
    public bool SendConsoleCtrl(bool breakEvent)
    {
        if (Exited) return false;
        // Protect our own process from the event we are about to raise.
        Native.SetConsoleCtrlHandler(IntPtr.Zero, true);
        try
        {
            if (!Native.AttachConsole((uint)Pid)) return false;
            try
            {
                var ok = Native.GenerateConsoleCtrlEvent(breakEvent ? Native.CTRL_BREAK_EVENT : Native.CTRL_C_EVENT,
                    breakEvent ? (uint)Pid : 0u);
                return ok;
            }
            finally
            {
                Native.FreeConsole();
            }
        }
        finally
        {
            Native.SetConsoleCtrlHandler(IntPtr.Zero, false);
        }
    }

    public void KillTree()
    {
        if (Exited) return;
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
                Arguments = $"/T /F /PID {Pid}",
                CreateNoWindow = true,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            using var p = Process.Start(psi);
            p?.WaitForExit(5000);
        }
        catch (Exception ex)
        {
            Log.Exception("taskkill", ex);
        }
        try
        {
            Native.TerminateProcess(ProcessHandle, 1);
        }
        catch
        {
            // already gone
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
        }
        try
        {
            _readGate.Set();
        }
        catch
        {
            // ignore
        }
        try
        {
            _stdin.Dispose();
        }
        catch
        {
            // ignore
        }
        try
        {
            _stdout.Dispose();
        }
        catch
        {
            // ignore
        }
        try
        {
            Native.CloseHandle(ProcessHandle);
        }
        catch
        {
            // ignore
        }
        _ = _readerTask;
        _ = _waitTask;
    }
}

internal sealed class ShellCommandRecord
{
    public string RequestId = "";
    public string MarkerToken = "";
    public string Status = "running"; // running | completed | failed | cancelled | closed
    public int? ExitCode;
    public DateTimeOffset StartedAt = DateTimeOffset.Now;
    public DateTimeOffset? EndedAt;
    public bool OutputGap;
    /// <summary>Unique prompt token used for this command's pre/post prompt pair.</summary>
    public string PromptToken = "";
    /// <summary>How many times this command's prompt token was seen (1 = before the command, 2 = finished).</summary>
    public int PromptCount;
    /// <summary>The exit-code echo was requested; waiting for its output.</summary>
    public bool MarkerRequested;
    /// <summary>The exit-code echo was parsed.</summary>
    public bool MarkerParsed;
}

/// <summary>One long-lived cmd.exe owned by exactly one DSH session.</summary>
public sealed class Shell : IShellSession
{
    private const int BufferCapacity = 1024 * 1024;
    private static readonly Regex NoiseMarker = new(@"__DSHNODE_MARK_[0-9a-f]{6,40}__ ?-?\d*\r?\n?", RegexOptions.Compiled);
    private static readonly Regex NoisePrompt = new(@"__DSHNODE_PROMPT_[0-9a-f]{6,40}__>?", RegexOptions.Compiled);

    private readonly object _gate = new();
    private readonly RingBuffer _buffer = new(BufferCapacity);
    private readonly ShellProcess _process;
    private readonly PoolShellOwner _owner;
    private readonly System.Text.Decoder _decoder = CmdText.Encoding.GetDecoder();
    private readonly char[] _charBuffer = new char[16384];
    private string _scanTail = "";
    private bool _gap;
    private bool _closed;
    private ShellCommandRecord? _active;
    private ShellCommandRecord? _last;
    private TaskCompletionSource<bool>? _readyTcs;
    private TaskCompletionSource<bool>? _startupPromptTcs;
    private string _readyToken = "";
    private string _bootPromptToken = "";
    private long _streamLen;
    private long _promptCountedUntil;

    internal Shell(string shellId, string sessionId, string title, string cwd, TerminalProfile terminal,
        ShellProcess process, PoolShellOwner owner)
    {
        ShellId = shellId;
        SessionId = sessionId;
        Title = title;
        Cwd = cwd;
        Terminal = terminal;
        _process = process;
        _owner = owner;
        CreatedAt = DateTimeOffset.Now;
        _process.ProcessExited += OnProcessExited;
    }

    public string ShellId { get; }
    public string SessionId { get; }
    public TerminalProfile Terminal { get; }
    public string Title { get; private set; }
    public string Cwd { get; private set; }
    public DateTimeOffset CreatedAt { get; }
    public int Pid => _process.Pid;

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

    /// <summary>Start the shell and wait until cmd.exe is ready to accept commands.</summary>
    public async Task StartAsync(int timeoutMs = 10000)
    {
        var token = Guid.NewGuid().ToString("n")[..10];
        _readyToken = token;
        _bootPromptToken = Guid.NewGuid().ToString("n")[..10];
        var tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var promptTcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_gate)
        {
            _readyTcs = tcs;
            _startupPromptTcs = promptTcs;
            _scanTail = "";
            _streamLen = 0;
            _promptCountedUntil = 0;
        }
        WriteCommand("prompt __DSHNODE_PROMPT_" + _bootPromptToken + "__$G\r\necho __DSHNODE_READY_" + token + "__\r\n");
        var completed = await Task.WhenAny(tcs.Task, Task.Delay(timeoutMs)).ConfigureAwait(false);
        if (completed != tcs.Task)
            throw new OpException("timeout", "shell did not become ready in time");
        // Consume the idle prompt that follows the ready echo as well, so no stale
        // prompt can be mistaken for the completion of the first command.
        await Task.WhenAny(promptTcs.Task, Task.Delay(5000)).ConfigureAwait(false);
        lock (_gate)
        {
            // Drop handshake output (chcp noise / ready marker / prompt).
            _buffer.Clear();
            _gap = false;
            _readyTcs = null;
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
        TaskCompletionSource<bool>? ready = null;
        TaskCompletionSource<bool>? startupPrompt = null;
        string? writeMarker = null;
        lock (_gate)
        {
            if (_closed) return;
            try
            {
                charCount = _decoder.GetChars(data, 0, count, chars, 0, false);
            }
            catch
            {
                charCount = CmdText.Encoding.GetCharCount(data, 0, count);
                chars = CmdText.Encoding.GetChars(data, 0, count);
            }

            var appendBytes = Encoding.UTF8.GetBytes(chars, 0, charCount);
            var droppedBefore = _buffer.DroppedBytes;
            _buffer.Append(appendBytes, 0, appendBytes.Length);
            if (_buffer.DroppedBytes > droppedBefore)
            {
                // Overflow dropped oldest unread bytes.
                _gap = true;
            }

            var text = new string(chars, 0, charCount);
            var tailLen = _scanTail.Length;
            var window = _scanTail + text;
            var baseOffset = _streamLen - tailLen;
            _streamLen += text.Length;

            // Ready handshake?
            var readyIdx = window.IndexOf("__DSHNODE_READY_" + _readyToken + "__", StringComparison.Ordinal);
            if (readyIdx >= 0)
            {
                ready = _readyTcs;
                if (_startupPromptTcs != null && _bootPromptToken.Length > 0
                    && window.IndexOf("__DSHNODE_PROMPT_" + _bootPromptToken + "__", readyIdx, StringComparison.Ordinal) >= 0)
                    startupPrompt = _startupPromptTcs;
                _scanTail = "";
                _streamLen = 0;
                _promptCountedUntil = 0;
            }
            else if (_startupPromptTcs != null && _bootPromptToken.Length > 0
                     && window.Contains("__DSHNODE_PROMPT_" + _bootPromptToken + "__", StringComparison.Ordinal))
            {
                startupPrompt = _startupPromptTcs;
                _scanTail = "";
                _streamLen = 0;
                _promptCountedUntil = 0;
            }
            else if (_active is { Status: "running" } active)
            {
                if (active.PromptToken.Length > 0)
                {
                    // The command line starts by switching the prompt to a unique token.
                    // That token appears once before the command executes and once again
                    // after it finishes; the second occurrence means "command done".
                    var token = "__DSHNODE_PROMPT_" + active.PromptToken + "__";
                    var search = 0;
                    var promptCount = active.PromptCount;
                    while (true)
                    {
                        var idx = window.IndexOf(token, search, StringComparison.Ordinal);
                        if (idx < 0) break;
                        var absolute = baseOffset + idx;
                        if (absolute >= _promptCountedUntil)
                        {
                            promptCount++;
                            _promptCountedUntil = absolute + token.Length;
                        }
                        search = idx + token.Length;
                    }
                    active.PromptCount = promptCount;
                    if (active.PromptCount >= 2 && !active.MarkerRequested)
                    {
                        // The command is done (the completion prompt is back). The shell
                        // is idle again, so an exit-code echo line can be injected safely
                        // even for commands that consumed stdin or were interrupted.
                        active.MarkerRequested = true;
                        writeMarker = active.MarkerToken;
                    }
                }
                if (active.MarkerRequested && !active.MarkerParsed)
                {
                    var markerPrefix = "__DSHNODE_MARK_" + active.MarkerToken + "__";
                    var idx = window.IndexOf(markerPrefix, StringComparison.Ordinal);
                    if (idx >= 0)
                    {
                        var j = idx + markerPrefix.Length;
                        while (j < window.Length && window[j] == ' ') j++;
                        var startNum = j;
                        if (j < window.Length && window[j] == '-') j++;
                        while (j < window.Length && char.IsAsciiDigit(window[j])) j++;
                        var endNum = j;
                        while (j < window.Length && (window[j] == ' ' || window[j] == '\t')) j++;
                        if (endNum > startNum && (j >= window.Length || window[j] == '\r' || window[j] == '\n')
                            && int.TryParse(window[startNum..endNum], out var parsed))
                        {
                            active.MarkerParsed = true;
                            active.ExitCode = parsed;
                            completedExit = parsed;
                        }
                    }
                }
                if (active.MarkerParsed)
                {
                    completedRecord = active;
                }
                // Keep a small tail so tokens split across reads are still seen.
                const int tail = 160;
                _scanTail = window.Length > tail ? window[^tail..] : window;
                if (completedRecord != null)
                {
                    _scanTail = "";
                    _promptCountedUntil = _streamLen;
                }
            }
        }

        if (ready != null) ready.TrySetResult(true);
        if (startupPrompt != null) startupPrompt.TrySetResult(true);
        if (writeMarker != null)
        {
            try
            {
                WriteCommand("echo __DSHNODE_MARK_" + writeMarker + "__ %ERRORLEVEL%\r\n");
            }
            catch
            {
                // shell closing; OnProcessExited finalizes the record
            }
        }
        if (completedRecord != null) CompleteCommand(completedRecord.MarkerToken, completedExit);
    }

    internal void CompleteCommand(string markerToken, int exitCode)
    {
        ShellCommandRecord? record;
        lock (_gate)
        {
            if (_active is not { Status: "running" } active || active.MarkerToken != markerToken) return;
            active.Status = exitCode == 0 ? "completed" : "failed";
            active.ExitCode = exitCode;
            active.EndedAt = DateTimeOffset.Now;
            record = active;
            _last = active;
            _active = null;
        }
        _owner.OnCommandCompleted(this, record!);
        SignalWaiter(record!);
    }

    private readonly object _waitGate = new();
    private System.Threading.Tasks.TaskCompletionSource<bool>? _waiter;

    private void SignalWaiter(ShellCommandRecord record)
    {
        lock (_waitGate) _waiter?.TrySetResult(true);
    }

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
        if (record != null)
        {
            _owner.OnCommandCompleted(this, record);
            SignalWaiter(record);
        }
        lock (_waitGate) _waiter?.TrySetResult(true);
        Log.Info($"shell closed id={ShellId} pid={Pid} exit={_process.ExitCode}");
    }

    // ---------------------------------------------------------------- commands

    /// <summary>Write command bytes in cmd's OEM code page, not UTF-8.</summary>
    private void WriteCommand(string text) => _process.WriteRaw(CmdText.Encoding.GetBytes(text));

    public async Task<JsonObject> ExecAsync(string requestId, string command, int waitMs, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(command)) throw new OpException("bad_request", "command is required");
        waitMs = Math.Clamp(waitMs <= 0 ? 15000 : waitMs, 1000, 120000);

        ShellCommandRecord record;
        var marker = Guid.NewGuid().ToString("n")[..12];
        var waiter = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_gate)
        {
            if (_closed) throw new OpException("shell_not_found", "shell is closed");
            if (_active is { Status: "running" })
                throw new OpException("shell_busy", "shell is still running a command");
            record = new ShellCommandRecord
            {
                RequestId = requestId,
                MarkerToken = marker,
                PromptToken = Guid.NewGuid().ToString("n")[..10],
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
            // Each command runs as one cmd line:
            //   prompt <unique token>            (makes the completion prompt unique)
            //   vol>nul & <command> & prompt <token>
            // The exit code is fetched with a separate `echo ... %ERRORLEVEL%` line
            // written only after the completion prompt is observed, so the marker is
            // never part of the command's stdin and interactive commands can consume
            // shell.write input freely. `vol` resets ERRORLEVEL so builtins that do
            // not set it report success; delayed expansion is not used, keeping normal
            // cmd semantics for `!` in user commands.
            WriteCommand("prompt __DSHNODE_PROMPT_" + record.PromptToken + "__$G\r\n");
            WriteCommand("vol >nul & " + command + " & prompt __DSHNODE_PROMPT_" + record.PromptToken + "__$G\r\n");
        }
        catch (OpException)
        {
            CompleteCommand(marker, -1);
            throw;
        }

        // A cancelled shell.exec stops waiting but does not kill the command: the
        // caller uses shell.result/shell.signal afterwards (contract 4.1).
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
        text = StripNoise(text);
        return text;
    }

    private static string StripNoise(string text)
    {
        if (text.Length == 0) return text;
        if (text.Contains("__DSHNODE_MARK_", StringComparison.Ordinal))
            text = NoiseMarker.Replace(text, "");
        if (text.Contains("__DSHNODE_PROMPT_", StringComparison.Ordinal))
            text = NoisePrompt.Replace(text, "");
        return text;
    }

    public JsonObject Result()
    {
        lock (_gate)
        {
            var record = _last;
            if (record == null)
                return J.Obj(("status", "idle"), ("output_gap", false));
            var o = J.Obj(
                ("request_id", record.RequestId),
                ("status", record.Status),
                ("output_gap", record.OutputGap),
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
        // Raw stdin for interactive programs. Completion is detected from the
        // command prompt, so no marker line is injected into the input stream.
        WriteCommand(payload);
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
        if (!delivered) return J.Obj(("delivered", false), ("code", "no_console"));
        return J.Obj(("delivered", true));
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

/// <summary>Common surface the pool and the command records need from one shell dialect.</summary>
public interface IShellSession : IDisposable
{
    string ShellId { get; }
    string SessionId { get; }
    string Title { get; }
    string Cwd { get; }
    int Pid { get; }
    bool IsClosed { get; }
    bool HasRunningCommand { get; }
    int UnreadBytes { get; }
    bool Gap { get; }
    TerminalProfile Terminal { get; }
    Task StartAsync(int timeoutMs = 10000);
    Task<JsonObject> ExecAsync(string requestId, string command, int waitMs, CancellationToken ct);
    JsonObject Read(string sessionId, string shellId, int maxBytes);
    JsonObject Result();
    JsonObject Write(string data, bool newline);
    JsonObject Signal(string signal);
    JsonObject ListEntry();
    void SetTitle(string? title);
    void SetCwd(string cwd);
    void OnOutput(byte[] data, int count);
}

/// <summary>Callbacks from a shell to the pool (avoids capturing the pool in the shell).</summary>
internal interface PoolShellOwner
{
    void OnCommandCompleted(IShellSession shell, ShellCommandRecord record);
}

/// <summary>Pool of persistent shells keyed by DSH session.</summary>
public sealed class ShellPool : IDisposable, PoolShellOwner
{
    private readonly Dictionary<string, IShellSession> _shells = new(StringComparer.Ordinal);
    private readonly object _gate = new();
    private readonly JobObject _job;
    private readonly Func<TerminalProfile> _terminal;
    private bool _disposed;

    public ShellPool(JobObject job, Func<TerminalProfile> terminal)
    {
        _job = job;
        _terminal = terminal;
    }

    /// <summary>Raised when a long-running command completes asynchronously.</summary>
    internal event Action<string, ShellCommandRecord>? CommandCompleted;

    public int Count
    {
        get
        {
            lock (_gate) return _shells.Count;
        }
    }

    public int RunningCount
    {
        get
        {
            List<IShellSession> copy;
            lock (_gate) copy = _shells.Values.ToList();
            return copy.Count(s => s.HasRunningCommand);
        }
    }

    public async Task<JsonObject> OpenAsync(string sessionId, string? cwd, string? title)
    {
        if (string.IsNullOrEmpty(sessionId)) throw new OpException("unknown_session", "missing session id");
        var workDir = string.IsNullOrWhiteSpace(cwd) ? null : cwd.Trim();
        if (workDir != null && !Directory.Exists(workDir))
            throw new OpException("not_found", "working directory does not exist");
        var shellId = "sh_" + Guid.NewGuid().ToString("n")[..12];
        var terminal = _terminal();
        var effectiveCwd = workDir ?? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var effectiveTitle = string.IsNullOrWhiteSpace(title) ? terminal.Label : title.Trim();
        ShellProcess process;
        IShellSession shell;
        try
        {
            if (terminal.Type == TerminalType.PowerShell)
            {
                var token = Guid.NewGuid().ToString("n")[..12];
                process = ShellProcess.SpawnPowerShell(terminal.Executable, token, workDir,
                    (data, count) => OnShellOutput(shellId, data, count));
                shell = new PowerShellShell(shellId, sessionId, effectiveTitle, effectiveCwd, terminal, token, process, this);
            }
            else
            {
                process = ShellProcess.Spawn(workDir, (data, count) => OnShellOutput(shellId, data, count));
                shell = new Shell(shellId, sessionId, effectiveTitle, effectiveCwd, terminal, process, this);
            }
            _job.Assign(process.ProcessHandle);
        }
        catch (Exception ex)
        {
            Log.Exception("shell spawn", ex);
            throw new OpException("internal", $"failed to start {terminal.TypeKey}");
        }
        lock (_gate)
        {
            if (_disposed)
            {
                shell.Dispose();
                throw new OpException("internal", "node is shutting down");
            }
            _shells[shellId] = shell;
        }
        Log.Info($"shell open id={shellId} pid={process.Pid} session={sessionId}");
        try
        {
            await shell.StartAsync().ConfigureAwait(false);
        }
        catch
        {
            CloseShell(shell);
            throw;
        }
        return J.Obj(
            ("shell_id", shellId),
            ("cwd", effectiveCwd),
            ("title", shell.Title),
            ("shell_kind", shell.Terminal.TypeKey),
            ("terminal", shell.Terminal.ToActiveJson(null)));
    }

    private void OnShellOutput(string shellId, byte[] data, int count)
    {
        IShellSession? shell;
        lock (_gate) _shells.TryGetValue(shellId, out shell);
        shell?.OnOutput(data, count);
    }

    void PoolShellOwner.OnCommandCompleted(IShellSession shell, ShellCommandRecord record)
    {
        try
        {
            CommandCompleted?.Invoke(shell.ShellId, record);
        }
        catch (Exception ex)
        {
            Log.Exception("command completed handler", ex);
        }
    }

    public IShellSession Get(string sessionId, string shellId)
    {
        IShellSession? shell;
        lock (_gate) _shells.TryGetValue(shellId ?? "", out shell);
        if (shell == null || shell.SessionId != sessionId)
            throw new OpException("shell_not_found", "no shell with this id in the current session");
        return shell;
    }

    public List<JsonObject> List(string sessionId)
    {
        List<IShellSession> copy;
        lock (_gate) copy = _shells.Values.Where(s => s.SessionId == sessionId).ToList();
        return copy.Select(s => s.ListEntry()).ToList();
    }

    public List<JsonObject> Snapshot()
    {
        List<IShellSession> copy;
        lock (_gate) copy = _shells.Values.ToList();
        return copy.Select(s => s.ListEntry()).ToList();
    }

    public async Task<JsonObject> ExecAsync(string sessionId, string shellId, string command, int waitMs,
        string requestId, CancellationToken ct)
    {
        var shell = Get(sessionId, shellId);
        return await shell.ExecAsync(requestId, command, waitMs, ct).ConfigureAwait(false);
    }

    public JsonObject Read(string sessionId, string shellId, int maxBytes) =>
        Get(sessionId, shellId).Read(sessionId, shellId, maxBytes);

    public JsonObject Result(string sessionId, string shellId) => Get(sessionId, shellId).Result();

    public JsonObject Write(string sessionId, string shellId, string data, bool newline) =>
        Get(sessionId, shellId).Write(data, newline);

    public JsonObject Signal(string sessionId, string shellId, string signal) =>
        Get(sessionId, shellId).Signal(signal);

    public JsonObject Close(string sessionId, string shellId)
    {
        var shell = Get(sessionId, shellId);
        CloseShell(shell);
        return J.Obj(("closed", true));
    }

    private void CloseShell(IShellSession shell)
    {
        lock (_gate) _shells.Remove(shell.ShellId);
        Log.Info($"shell close id={shell.ShellId}");
        shell.Dispose();
    }

    /// <summary>Close every shell owned by a session (node.release scope=shell).</summary>
    public int CloseSessionShells(string sessionId)
    {
        List<IShellSession> targets;
        lock (_gate) targets = _shells.Values.Where(s => s.SessionId == sessionId).ToList();
        foreach (var shell in targets) CloseShell(shell);
        return targets.Count;
    }

    /// <summary>Kill all shells but keep the pool usable (system suspend).</summary>
    public void DisposeAll()
    {
        List<IShellSession> copy;
        lock (_gate)
        {
            copy = _shells.Values.ToList();
            _shells.Clear();
        }
        foreach (var shell in copy) shell.Dispose();
        Log.Info($"shell pool reset ({copy.Count} shells)");
    }

    /// <summary>Owner tray panel: close a shell by id across sessions.</summary>
    public bool CloseAny(string shellId)
    {
        IShellSession? shell;
        lock (_gate) _shells.TryGetValue(shellId ?? "", out shell);
        if (shell == null) return false;
        CloseShell(shell);
        return true;
    }

    public void Dispose()
    {
        List<IShellSession> copy;
        lock (_gate)
        {
            _disposed = true;
            copy = _shells.Values.ToList();
            _shells.Clear();
        }
        foreach (var shell in copy) shell.Dispose();
    }
}
