using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using DshRemoteNode.Net;
using DshRemoteNode.Win32;
using Microsoft.Win32.SafeHandles;

namespace DshRemoteNode.Pools;

/// <summary>
/// One Windows ConPTY session. The pseudoconsole owns a real console, so the
/// output is a raw VT stream and the child keeps normal terminal behavior
/// (full-screen programs, resize, Ctrl-C through input bytes).
/// </summary>
internal sealed class ConPtyProcess : IDisposable
{
    private readonly IntPtr _pseudoConsole;
    private readonly IntPtr _processHandle;
    private readonly SafeFileHandle _inputRead;
    private readonly SafeFileHandle _outputWrite;
    private readonly SafeFileHandle _inputWrite;
    private readonly SafeFileHandle _outputRead;
    private readonly FileStream _input;
    private readonly FileStream _output;
    private readonly Task _readTask;
    private readonly Task _waitTask;
    private readonly object _gate = new();
    private bool _closed;
    private bool _exited;
    private int? _exitCode;

    private ConPtyProcess(IntPtr pseudoConsole, IntPtr processHandle, int pid,
        SafeFileHandle inputRead, SafeFileHandle outputWrite,
        SafeFileHandle inputWrite, SafeFileHandle outputRead)
    {
        _pseudoConsole = pseudoConsole;
        _processHandle = processHandle;
        _inputRead = inputRead;
        _outputWrite = outputWrite;
        _inputWrite = inputWrite;
        _outputRead = outputRead;
        Pid = pid;
        _input = new FileStream(inputWrite, FileAccess.Write, 16384, isAsync: false);
        _output = new FileStream(outputRead, FileAccess.Read, 16384, isAsync: false);
        _readTask = Task.Factory.StartNew(ReadLoop, TaskCreationOptions.LongRunning);
        _waitTask = Task.Factory.StartNew(WaitLoop, TaskCreationOptions.LongRunning);
    }

    public int Pid { get; }

    public bool IsAlive
    {
        get
        {
            lock (_gate) return !_exited;
        }
    }

    public int? ExitCode
    {
        get
        {
            lock (_gate) return _exitCode;
        }
    }

    /// <summary>Raw VT output bytes from the pseudoconsole.</summary>
    public event Action<byte[], int>? Output;

    /// <summary>Fired once the child process exits.</summary>
    public event Action<ConPtyProcess>? Exited;

    /// <summary>
    /// Start one interactive shell in a fresh pseudoconsole.
    /// </summary>
    public static ConPtyProcess Start(string executable, string arguments, string? workingDirectory,
        int columns, int rows, JobObject? job)
    {
        var sa = new Native.SECURITY_ATTRIBUTES
        {
            nLength = Marshal.SizeOf<Native.SECURITY_ATTRIBUTES>(),
            bInheritHandle = false,
        };
        if (!Native.CreatePipe(out var inputRead, out var inputWrite, ref sa, 65536))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(conpty stdin) failed");
        if (!Native.CreatePipe(out var outputRead, out var outputWrite, ref sa, 65536))
        {
            Native.CloseHandle(inputRead);
            Native.CloseHandle(inputWrite);
            throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(conpty stdout) failed");
        }

        IntPtr pseudoConsole = IntPtr.Zero;
        IntPtr processHandle = IntPtr.Zero;
        IntPtr attributeList = IntPtr.Zero;
        try
        {
            var size = new Native.COORD
            {
                X = (short)Math.Clamp(columns, 20, 500),
                Y = (short)Math.Clamp(rows, 5, 200),
            };
            var result = Native.CreatePseudoConsole(size, inputRead, outputWrite, 0, out pseudoConsole);
            if (result != 0)
                throw new Win32Exception(result, $"CreatePseudoConsole failed (0x{result:X8})");

            var attributeSize = IntPtr.Zero;
            // First call is expected to fail and return the required byte count.
            Native.InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attributeSize);
            if (attributeSize == IntPtr.Zero)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "failed to size pseudoconsole attribute list");
            attributeList = Marshal.AllocHGlobal(attributeSize);
            if (!Native.InitializeProcThreadAttributeList(attributeList, 1, 0, ref attributeSize))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "failed to initialize pseudoconsole attribute list");
            if (!Native.UpdateProcThreadAttribute(attributeList, 0,
                    (IntPtr)Native.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, pseudoConsole,
                    (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "failed to attach pseudoconsole attribute");

            var startup = new Native.STARTUPINFOEX();
            startup.StartupInfo.cb = Marshal.SizeOf<Native.STARTUPINFOEX>();
            startup.lpAttributeList = attributeList;
            var commandLine = new StringBuilder("\"" + executable + "\" " + arguments);
            if (!Native.CreateProcessW(null, commandLine, IntPtr.Zero, IntPtr.Zero, false,
                    Native.EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero,
                    string.IsNullOrWhiteSpace(workingDirectory) ? null : workingDirectory,
                    ref startup, out var processInfo))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcess(conpty) failed");
            }
            processHandle = processInfo.hProcess;
            Native.CloseHandle(processInfo.hThread);
            job?.Assign(processHandle);

            var inputReadHandle = new SafeFileHandle(inputRead, ownsHandle: true);
            var outputWriteHandle = new SafeFileHandle(outputWrite, ownsHandle: true);
            var inputWriteHandle = new SafeFileHandle(inputWrite, ownsHandle: true);
            var outputReadHandle = new SafeFileHandle(outputRead, ownsHandle: true);
            inputRead = IntPtr.Zero;
            outputWrite = IntPtr.Zero;
            inputWrite = IntPtr.Zero;
            outputRead = IntPtr.Zero;
            var process = new ConPtyProcess(pseudoConsole, processHandle, processInfo.dwProcessId,
                inputReadHandle, outputWriteHandle, inputWriteHandle, outputReadHandle);
            pseudoConsole = IntPtr.Zero;
            processHandle = IntPtr.Zero;
            return process;
        }
        finally
        {
            if (attributeList != IntPtr.Zero)
            {
                Native.DeleteProcThreadAttributeList(attributeList);
                Marshal.FreeHGlobal(attributeList);
            }
            if (pseudoConsole != IntPtr.Zero) Native.ClosePseudoConsole(pseudoConsole);
            if (processHandle != IntPtr.Zero) Native.CloseHandle(processHandle);
            if (inputRead != IntPtr.Zero) Native.CloseHandle(inputRead);
            if (inputWrite != IntPtr.Zero) Native.CloseHandle(inputWrite);
            if (outputRead != IntPtr.Zero) Native.CloseHandle(outputRead);
            if (outputWrite != IntPtr.Zero) Native.CloseHandle(outputWrite);
        }
    }

    public void Write(byte[] data)
    {
        if (data.Length == 0) return;
        lock (_gate)
        {
            if (_closed) throw new OpException("terminal_not_found", "terminal is closed");
        }
        try
        {
            _input.Write(data, 0, data.Length);
            _input.Flush();
        }
        catch (Exception ex)
        {
            throw new OpException("terminal_not_found", $"terminal input is closed: {ex.GetType().Name}");
        }
    }

    public void Resize(int columns, int rows)
    {
        var size = new Native.COORD
        {
            X = (short)Math.Clamp(columns, 20, 500),
            Y = (short)Math.Clamp(rows, 5, 200),
        };
        Native.ResizePseudoConsole(_pseudoConsole, size);
    }

    private void ReadLoop()
    {
        var buffer = new byte[16384];
        try
        {
            while (true)
            {
                var n = _output.Read(buffer, 0, buffer.Length);
                if (n <= 0) break;
                try
                {
                    Output?.Invoke(buffer, n);
                }
                catch (Exception ex)
                {
                    Log.Exception("conpty output handler", ex);
                }
            }
        }
        catch
        {
            // Output pipe closed while the terminal is being torn down.
        }
    }

    private void WaitLoop()
    {
        try
        {
            Native.WaitForSingleObject(_processHandle, Native.INFINITE);
            Native.GetExitCodeProcess(_processHandle, out var code);
            lock (_gate)
            {
                _exited = true;
                _exitCode = unchecked((int)code);
            }
        }
        catch
        {
            lock (_gate) _exited = true;
        }
        finally
        {
            try
            {
                Exited?.Invoke(this);
            }
            catch (Exception ex)
            {
                Log.Exception("conpty exit handler", ex);
            }
        }
    }

    public void Close()
    {
        bool first;
        lock (_gate)
        {
            first = !_closed;
            _closed = true;
        }
        if (!first) return;

        try { _input.Dispose(); } catch { /* ignore */ }
        // ClosePseudoConsole can block until conhost exits; run it off this
        // thread while the reader drains the output pipe to EOF.
        var closeTask = Task.Run(() =>
        {
            try { Native.ClosePseudoConsole(_pseudoConsole); } catch { /* ignore */ }
        });
        try { _waitTask.Wait(5000); } catch { /* ignore */ }
        if (!_exited) KillTree();
        try { closeTask.Wait(5000); } catch { /* ignore */ }
        try { _output.Dispose(); } catch { /* ignore */ }
        try { _inputRead.Dispose(); } catch { /* ignore */ }
        try { _outputWrite.Dispose(); } catch { /* ignore */ }
        try { _inputWrite.Dispose(); } catch { /* ignore */ }
        try { _outputRead.Dispose(); } catch { /* ignore */ }
        try { Native.CloseHandle(_processHandle); } catch { /* ignore */ }
        _ = _readTask;
    }

    private void KillTree()
    {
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
            using var process = Process.Start(psi);
            process?.WaitForExit(5000);
        }
        catch (Exception ex)
        {
            Log.Exception("conpty taskkill", ex);
        }
        try { Native.TerminateProcess(_processHandle, 1); } catch { /* ignore */ }
    }

    public void Dispose()
    {
        Close();
    }
}
