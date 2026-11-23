using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;
using DshRemoteNode.Net;

namespace DshRemoteNode.Core;

/// <summary>Named-pipe IPC used by --status-json / --quit / single-instance focus.</summary>
public sealed class PipeServer : IDisposable
{
    private readonly Func<JsonObject, JsonObject> _handler;
    private readonly string _name = AppPaths.PipeName;
    private CancellationTokenSource? _cts;
    private Task? _acceptTask;

    public PipeServer(Func<JsonObject, JsonObject> handler) => _handler = handler;

    public void Start()
    {
        _cts = new CancellationTokenSource();
        _acceptTask = Task.Run(() => AcceptLoopAsync(_cts.Token));
    }

    private async Task AcceptLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            NamedPipeServerStream server;
            try
            {
                // Several instances so a freshly accepted connection never blocks the
                // next listener from being created while a handler is still replying.
                server = new NamedPipeServerStream(_name, PipeDirection.InOut, 8, PipeTransmissionMode.Byte,
                    PipeOptions.Asynchronous);
            }
            catch (Exception ex)
            {
                Log.Exception("pipe create", ex);
                try
                {
                    await Task.Delay(1000, ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                continue;
            }
            try
            {
                await server.WaitForConnectionAsync(ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                server.Dispose();
                break;
            }
            catch (Exception)
            {
                server.Dispose();
                continue;
            }
            _ = Task.Run(() => HandleConnectionAsync(server), CancellationToken.None);
        }
    }

    private async Task HandleConnectionAsync(NamedPipeServerStream server)
    {
        try
        {
            using var reader = new StreamReader(server, Encoding.UTF8, false, 4096, leaveOpen: true);
            using var writer = new StreamWriter(server, new UTF8Encoding(false), 4096, leaveOpen: true)
            {
                AutoFlush = true,
            };
            var line = await reader.ReadLineAsync().ConfigureAwait(false);
            JsonObject response;
            if (line == null)
            {
                response = J.Obj(("ok", false), ("error", "empty request"));
            }
            else
            {
                JsonObject? request = null;
                try
                {
                    request = JsonNode.Parse(line) as JsonObject;
                }
                catch
                {
                    // ignored
                }
                response = request == null
                    ? J.Obj(("ok", false), ("error", "bad request"))
                    : _handler(request);
            }
            await writer.WriteLineAsync(response.ToJsonString()).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            Log.Debug($"pipe connection ended: {ex.GetType().Name}");
        }
        finally
        {
            try
            {
                server.Dispose();
            }
            catch
            {
                // ignore
            }
        }
    }

    public void Dispose()
    {
        try
        {
            _cts?.Cancel();
        }
        catch
        {
            // ignore
        }
        _cts?.Dispose();
        _ = _acceptTask;
    }
}

/// <summary>Client side of the named-pipe IPC (raw stream I/O; simple and robust).</summary>
public static class PipeClient
{
    public static JsonObject? Send(JsonObject request, int timeoutMs = 3000)
    {
        try
        {
            using var pipe = new NamedPipeClientStream(".", AppPaths.PipeName, PipeDirection.InOut, PipeOptions.None);
            pipe.Connect(timeoutMs);
            var payload = Encoding.UTF8.GetBytes(request.ToJsonString() + "\n");
            pipe.Write(payload, 0, payload.Length);
            pipe.Flush();
            var buffer = new byte[16384];
            using var ms = new MemoryStream();
            while (true)
            {
                var n = pipe.Read(buffer, 0, buffer.Length);
                if (n <= 0) break;
                ms.Write(buffer, 0, n);
                var current = ms.ToArray();
                if (Array.IndexOf(current, (byte)'\n') >= 0) break;
            }
            var text = Encoding.UTF8.GetString(ms.ToArray()).Trim();
            if (text.Length == 0) return null;
            return JsonNode.Parse(text) as JsonObject;
        }
        catch (Exception ex)
        {
            Log.Warn($"pipe client failed: {ex.GetType().Name}: {ex.Message}");
            return null;
        }
    }
}

/// <summary>Console output for headless CLI modes (the app is a WinExe, so attach first).</summary>
public static class ConsoleOut
{
    private static readonly object Gate = new();
    private static bool _initialized;
    private static bool _available;

    public static bool TryWriteLine(string line)
    {
        lock (Gate)
        {
            try
            {
                if (!_initialized)
                {
                    _initialized = true;
                    if (!NativeConsole.AttachConsole(NativeConsole.ATTACH_PARENT_PROCESS) &&
                        !NativeConsole.AttachConsole(0xFFFFFFFF))
                    {
                        _available = false;
                    }
                    else
                    {
                        NativeConsole.SetConsoleCtrlHandler(IntPtr.Zero, true);
                        var handle = NativeConsole.CreateFileW("CONOUT$", NativeConsole.GENERIC_WRITE,
                            NativeConsole.FILE_SHARE_WRITE, IntPtr.Zero, NativeConsole.OPEN_EXISTING, 0, IntPtr.Zero);
                        _available = true;
                        // Fall back to the standard stream if the handle could not be opened.
                        _ = handle;
                    }
                }
                Console.Out.WriteLine(line);
                Console.Out.Flush();
                return true;
            }
            catch
            {
                return false;
            }
        }
    }

    private static class NativeConsole
    {
        public const uint ATTACH_PARENT_PROCESS = 0xFFFFFFFF;
        public const uint GENERIC_WRITE = 0x40000000;
        public const uint FILE_SHARE_WRITE = 0x00000002;
        public const uint OPEN_EXISTING = 3;

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool AttachConsole(uint dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetConsoleCtrlHandler(IntPtr handlerRoutine,
            [MarshalAs(UnmanagedType.Bool)] bool add);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr CreateFileW(string fileName, uint desiredAccess, uint shareMode,
            IntPtr securityAttributes, uint creationDisposition, uint flagsAndAttributes, IntPtr templateFile);
    }
}

/// <summary>Autostart scheduled task + elevation helpers + the uninstaller.</summary>
public static class Admin
{
    public const string ArpKeyPath = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\DshRemoteNode";

    public static string ScheduledTaskName =>
        $"DSH Remote Node (DSH Remote Node - {Environment.UserName})";

    public static string StartMenuShortcutPath => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.Programs), "DSH Remote Node", "DSH Remote Node.lnk");

    public static string DesktopShortcutPath => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "DSH Remote Node.lnk");

    public static string TempDir =>
        Path.Combine(Path.GetTempPath(), "DshRemoteNode");

    // ------------------------------------------------------------ elevation

    public static bool IsElevated => AppPaths.IsElevated;

    /// <summary>Relaunch ourselves elevated with the same arguments (UAC prompt).</summary>
    public static bool RelaunchElevated(string arguments)
    {
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = AppPaths.AppExePath,
                Arguments = arguments,
                UseShellExecute = true,
                Verb = "runas",
                WorkingDirectory = AppPaths.ExeDir,
            };
            Process.Start(psi);
            return true;
        }
        catch (Exception ex)
        {
            Log.Warn("elevation refused: " + ex.GetType().Name);
            return false;
        }
    }

    // ------------------------------------------------------------ scheduled task

    public static (bool Ok, string Output) CreateScheduledTask(string exePath)
    {
        try
        {
            Directory.CreateDirectory(TempDir);
            var xmlPath = Path.Combine(TempDir, "autostart-task.xml");
            File.WriteAllText(xmlPath, BuildTaskXml(exePath), Encoding.Unicode);
            var result = RunProcess("schtasks.exe",
                $"/create /tn \"{ScheduledTaskName}\" /xml \"{xmlPath}\" /f", 30000);
            Log.Info($"scheduled task create ok={result.ExitCode == 0}");
            return (result.ExitCode == 0, result.Output);
        }
        catch (Exception ex)
        {
            Log.Exception("scheduled task create", ex);
            return (false, ex.Message);
        }
    }

    public static (bool Ok, string Output) DeleteScheduledTask()
    {
        var result = RunProcess("schtasks.exe", $"/delete /tn \"{ScheduledTaskName}\" /f", 20000);
        Log.Info($"scheduled task delete ok={result.ExitCode == 0}");
        return (result.ExitCode == 0, result.Output);
    }

    public static bool ScheduledTaskExists()
    {
        var result = RunProcess("schtasks.exe", $"/query /tn \"{ScheduledTaskName}\"", 15000);
        return result.ExitCode == 0;
    }

    public static string BuildTaskXml(string exePath)
    {
        var user = AppPaths.CurrentUserAccount;
        var escapedUser = System.Security.SecurityElement.Escape(user) ?? user;
        var escapedExe = System.Security.SecurityElement.Escape(exePath) ?? exePath;
        return "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\n" +
               "<Task version=\"1.3\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">\n" +
               "  <RegistrationInfo>\n" +
               $"    <Description>DSH Remote Node 开机启动（用户 {escapedUser}）</Description>\n" +
               "  </RegistrationInfo>\n" +
               "  <Triggers>\n" +
               "    <LogonTrigger>\n" +
               "      <Enabled>true</Enabled>\n" +
               $"      <UserId>{escapedUser}</UserId>\n" +
               "    </LogonTrigger>\n" +
               "  </Triggers>\n" +
               "  <Principals>\n" +
               "    <Principal id=\"Author\">\n" +
               $"      <UserId>{escapedUser}</UserId>\n" +
               "      <LogonType>InteractiveToken</LogonType>\n" +
               "      <RunLevel>HighestAvailable</RunLevel>\n" +
               "    </Principal>\n" +
               "  </Principals>\n" +
               "  <Settings>\n" +
               "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\n" +
               "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\n" +
               "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\n" +
               "    <AllowHardTerminate>true</AllowHardTerminate>\n" +
               "    <StartWhenAvailable>false</StartWhenAvailable>\n" +
               "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>\n" +
               "    <IdleSettings>\n" +
               "      <StopOnIdleEnd>false</StopOnIdleEnd>\n" +
               "      <RestartOnIdle>false</RestartOnIdle>\n" +
               "    </IdleSettings>\n" +
               "    <AllowStartOnDemand>true</AllowStartOnDemand>\n" +
               "    <Enabled>true</Enabled>\n" +
               "    <Hidden>false</Hidden>\n" +
               "    <RunOnlyIfIdle>false</RunOnlyIfIdle>\n" +
               "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\n" +
               "    <Priority>7</Priority>\n" +
               "  </Settings>\n" +
               "  <Actions Context=\"Author\">\n" +
               "    <Exec>\n" +
               $"      <Command>{escapedExe}</Command>\n" +
               "    </Exec>\n" +
               "  </Actions>\n" +
               "</Task>\n";
    }

    // ------------------------------------------------------------ process helpers

    public sealed record ProcessResult(int ExitCode, string Output);

    public static ProcessResult RunProcess(string fileName, string arguments, int timeoutMs)
    {
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = fileName,
                Arguments = arguments,
                CreateNoWindow = true,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            using var process = Process.Start(psi);
            if (process == null) return new ProcessResult(-1, "failed to start process");
            var output = process.StandardOutput.ReadToEnd();
            var error = process.StandardError.ReadToEnd();
            if (!process.WaitForExit(timeoutMs))
            {
                try
                {
                    process.Kill(entireProcessTree: true);
                }
                catch
                {
                    // ignore
                }
                return new ProcessResult(-1, "timeout");
            }
            return new ProcessResult(process.ExitCode, string.IsNullOrEmpty(error) ? output : output + error);
        }
        catch (Exception ex)
        {
            return new ProcessResult(-1, ex.Message);
        }
    }

    // ------------------------------------------------------------ uninstaller

    public static async Task<int> UninstallAsync()
    {
        if (!IsElevated)
        {
            ConsoleOut.TryWriteLine("uninstall: requesting elevation");
            RelaunchElevated("--uninstall");
            return 0;
        }
        Log.Info("uninstall started");
        ConsoleOut.TryWriteLine("uninstall: stopping running instances");
        await StopInstancesAsync(force: true, timeoutMs: 10000).ConfigureAwait(false);

        DeleteScheduledTask();

        try
        {
            // Uninstall removes this user's local node identity, settings, logs and the
            // managed browser profile. The DSH-side node row can be revoked from the DSH
            // instance afterwards; uninstalling offline leaves an offline row by design.
            if (Directory.Exists(AppPaths.DataDir))
            {
                Directory.Delete(AppPaths.DataDir, recursive: true);
                ConsoleOut.TryWriteLine($"uninstall: removed {AppPaths.DataDir}");
            }
        }
        catch (Exception ex)
        {
            Log.Exception("uninstall data dir", ex);
        }

        try
        {
            foreach (var shortcut in new[] { StartMenuShortcutPath, DesktopShortcutPath })
            {
                if (File.Exists(shortcut)) File.Delete(shortcut);
            }
            var startMenuDir = Path.GetDirectoryName(StartMenuShortcutPath);
            if (startMenuDir != null && Directory.Exists(startMenuDir) && !Directory.EnumerateFileSystemEntries(startMenuDir).Any())
                Directory.Delete(startMenuDir);
        }
        catch (Exception ex)
        {
            Log.Exception("uninstall shortcuts", ex);
        }

        try
        {
            Microsoft.Win32.Registry.LocalMachine.DeleteSubKeyTree(ArpKeyPath, throwOnMissingSubKey: false);
            Log.Info("ARP entry removed");
        }
        catch (Exception ex)
        {
            Log.Exception("uninstall ARP", ex);
        }

        var installDir = Path.GetFullPath(AppPaths.ExeDir).TrimEnd('\\');
        var programFiles = Path.GetFullPath(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles))
            .TrimEnd('\\');
        if (installDir.StartsWith(programFiles + "\\", StringComparison.OrdinalIgnoreCase) &&
            File.Exists(Path.Combine(installDir, "DshRemoteNode.exe")))
        {
            ScheduleDirectoryRemoval(installDir);
            ConsoleOut.TryWriteLine($"uninstall: scheduled removal of {installDir}");
        }
        else
        {
            Log.Warn("uninstall: refusing to delete a non Program Files directory");
        }
        ConsoleOut.TryWriteLine("uninstall: done");
        return 0;
    }

    /// <summary>Stop DshRemoteNode instances of the current user (graceful --quit, optional force).</summary>
    public static async Task<int> StopInstancesAsync(bool force, int timeoutMs)
    {
        var selfPid = Environment.ProcessId;
        var mySid = AppPaths.UserSid;
        var targets = new List<Process>();
        foreach (var process in Process.GetProcessesByName("DshRemoteNode"))
        {
            if (process.Id == selfPid)
            {
                process.Dispose();
                continue;
            }
            if (!SameUser(process.Id, mySid))
            {
                process.Dispose();
                continue;
            }
            targets.Add(process);
        }
        if (targets.Count == 0) return 0;

        // One graceful quit reaches the single tray instance of this user.
        PipeClient.Send(J.Obj(("cmd", "quit")), 2000);
        var deadline = Environment.TickCount64 + timeoutMs;
        while (Environment.TickCount64 < deadline)
        {
            var alive = targets.Where(p => !HasExited(p)).ToList();
            if (alive.Count == 0) break;
            await Task.Delay(250).ConfigureAwait(false);
        }
        var remaining = targets.Where(p => !HasExited(p)).ToList();
        if (remaining.Count > 0 && force)
        {
            foreach (var process in remaining)
            {
                try
                {
                    process.Kill(entireProcessTree: true);
                    Log.Info($"force-killed instance pid={process.Id}");
                }
                catch
                {
                    // ignore
                }
            }
            await Task.Delay(500).ConfigureAwait(false);
        }
        foreach (var process in targets) process.Dispose();
        return remaining.Count;
    }

    private static bool HasExited(Process process)
    {
        try
        {
            return process.HasExited;
        }
        catch
        {
            return true;
        }
    }

    public static bool SameUser(int pid, string sid)
    {
        try
        {
            var handle = NativeProcess.OpenProcess(NativeProcess.PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)pid);
            if (handle == IntPtr.Zero) return false;
            try
            {
                if (!NativeProcess.OpenProcessToken(handle, NativeProcess.TOKEN_QUERY, out var token))
                    return false;
                try
                {
                    using var identity = new System.Security.Principal.WindowsIdentity(token);
                    return string.Equals(identity.User?.Value, sid, StringComparison.OrdinalIgnoreCase);
                }
                finally
                {
                    NativeProcess.CloseHandle(token);
                }
            }
            finally
            {
                NativeProcess.CloseHandle(handle);
            }
        }
        catch
        {
            return false;
        }
    }

    private static class NativeProcess
    {
        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        public const uint TOKEN_QUERY = 0x0008;

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint processAccess, bool inheritHandle, uint processId);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseHandle(IntPtr handle);
    }

    /// <summary>Delete the install directory after we exit (self-updating binaries).</summary>
    public static void ScheduleDirectoryRemoval(string dir)
    {
        try
        {
            Directory.CreateDirectory(TempDir);
            var batchPath = Path.Combine(TempDir, "uninstall-" + Guid.NewGuid().ToString("n")[..8] + ".cmd");
            var lines = new[]
            {
                "@echo off",
                "setlocal",
                "for /l %%i in (1,1,40) do (",
                "  if not exist \"" + dir + "\" goto :done",
                "  rd /s /q \"" + dir + "\" >nul 2>nul",
                "  ping -n 2 127.0.0.1 >nul",
                ")",
                ":done",
                "del /f /q \"%~f0\" >nul 2>nul",
            };
            File.WriteAllText(batchPath, string.Join("\r\n", lines) + "\r\n", Encoding.Default);
            var psi = new ProcessStartInfo
            {
                FileName = Path.Combine(Environment.SystemDirectory, "cmd.exe"),
                Arguments = "/c \"" + batchPath + "\"",
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = Path.GetTempPath(),
            };
            Process.Start(psi);
            Log.Info("install directory removal scheduled");
        }
        catch (Exception ex)
        {
            Log.Exception("schedule directory removal", ex);
        }
    }
}
