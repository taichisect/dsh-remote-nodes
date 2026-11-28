using System.Diagnostics;
using System.Reflection;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32;

namespace DshRemoteNodeSetup;

internal static class Program
{
    internal const string ProductName = "DSH Remote Node";
    internal const string AppExeName = "DshRemoteNode.exe";
    internal const string Version = "1.3.2";

    [STAThread]
    private static int Main(string[] args)
    {
        var silent = args.Any(a => a.Equals("/S", StringComparison.OrdinalIgnoreCase) ||
                                   a.Equals("-s", StringComparison.OrdinalIgnoreCase) ||
                                   a.Equals("--silent", StringComparison.OrdinalIgnoreCase));
        try
        {
            if (!IsElevated)
            {
                if (!silent) RelaunchElevated();
                return silent ? 3 : 0;
            }
            if (silent)
            {
                var ok = Installer.Install(new InstallOptions
                {
                    CreateDesktopShortcut = true,
                    LaunchAfterInstall = false,
                    Progress = null,
                });
                return ok ? 0 : 1;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            try
            {
                Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
            }
            catch
            {
                // already initialized
            }
            Application.Run(new InstallerForm());
            return Environment.ExitCode;
        }
        catch (Exception ex)
        {
            Installer.Log("fatal: " + ex);
            if (!silent)
            {
                MessageBox.Show("安装失败：" + ex.Message + "\n\n详细信息已写入 " + Installer.LogPath,
                    "DSH Remote Node 安装程序", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            return 1;
        }
    }

    internal static bool IsElevated
    {
        get
        {
            try
            {
                using var identity = WindowsIdentity.GetCurrent();
                return new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
            }
            catch
            {
                return false;
            }
        }
    }

    private static void RelaunchElevated()
    {
        try
        {
            var exe = Environment.ProcessPath ?? Application.ExecutablePath;
            Process.Start(new ProcessStartInfo
            {
                FileName = exe,
                UseShellExecute = true,
                Verb = "runas",
            });
        }
        catch
        {
            // user refused UAC
        }
    }
}

internal sealed class InstallOptions
{
    public bool CreateDesktopShortcut { get; init; }
    public bool LaunchAfterInstall { get; init; }
    public Action<string>? Progress { get; init; }
}

internal static class Installer
{
    internal static string InstallDir => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), Program.ProductName);

    internal static string InstalledExe => Path.Combine(InstallDir, Program.AppExeName);

    internal static string StartMenuShortcut => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.Programs), Program.ProductName,
        Program.ProductName + ".lnk");

    internal static string DesktopShortcut => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), Program.ProductName + ".lnk");

    internal static string ScheduledTaskName =>
        $"DSH Remote Node (DSH Remote Node - {Environment.UserName})";

    internal static string ArpKey => @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\DshRemoteNode";

    internal static string LogPath => Path.Combine(Path.GetTempPath(), "DshRemoteNodeSetup.log");

    internal static void Log(string message)
    {
        try
        {
            File.AppendAllText(LogPath,
                $"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss.fff} {message}{Environment.NewLine}");
        }
        catch
        {
            // ignore
        }
    }

    internal static bool Install(InstallOptions options)
    {
        var progress = options.Progress ?? (_ => { });
        Log("install start silent=" + (options.Progress == null));

        progress("正在检查运行中的实例…");
        if (!StopRunningInstances(interactive: options.Progress != null))
        {
            Log("install aborted: running instances did not stop");
            return false;
        }

        progress("正在创建安装目录…");
        Directory.CreateDirectory(InstallDir);

        progress("正在释放程序文件…");
        ExtractPayload(options.Progress);

        progress("正在创建快捷方式…");
        CreateShortcuts(options.CreateDesktopShortcut);

        progress("正在写入卸载信息…");
        WriteArpEntry();

        progress("正在配置开机启动计划任务…");
        if (!CreateScheduledTask())
        {
            Log("scheduled task creation failed (install continues; user can enable later)");
        }

        progress("安装完成");
        Log("install done dir=" + InstallDir);

        if (options.LaunchAfterInstall)
        {
            try
            {
                Process.Start(new ProcessStartInfo { FileName = InstalledExe, UseShellExecute = true });
            }
            catch (Exception ex)
            {
                Log("launch after install failed: " + ex.Message);
            }
        }
        return true;
    }

    private static bool StopRunningInstances(bool interactive)
    {
        var attempts = 0;
        while (attempts < 2)
        {
            var processes = Process.GetProcessesByName("DshRemoteNode");
            if (processes.Length == 0)
            {
                foreach (var p in processes) p.Dispose();
                return true;
            }
            foreach (var process in processes)
            {
                try
                {
                    var path = process.MainModule?.FileName;
                    if (!string.IsNullOrEmpty(path))
                    {
                        // Ask the running instance to exit gracefully.
                        Process.Start(new ProcessStartInfo
                        {
                            FileName = path,
                            Arguments = "--quit",
                            UseShellExecute = false,
                            CreateNoWindow = true,
                        });
                    }
                }
                catch (Exception ex)
                {
                    Log("quit request failed: " + ex.Message);
                }
                finally
                {
                    process.Dispose();
                }
            }
            var deadline = Environment.TickCount64 + 10000;
            while (Environment.TickCount64 < deadline)
            {
                var remaining = Process.GetProcessesByName("DshRemoteNode");
                foreach (var p in remaining) p.Dispose();
                if (remaining.Length == 0) return true;
                Thread.Sleep(300);
            }
            attempts++;
        }
        if (interactive)
        {
            MessageBox.Show("DSH Remote Node 正在运行且无法自动关闭，请先右键托盘图标选择“退出”，然后重试安装。",
                Program.ProductName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        return false;
    }

    private static void ExtractPayload(Action<string>? progress)
    {
        var assembly = Assembly.GetExecutingAssembly();
        var resourceNames = assembly.GetManifestResourceNames();
        foreach (var resourceName in resourceNames)
        {
            if (!resourceName.StartsWith("payload/", StringComparison.Ordinal)) continue;
            var relative = resourceName["payload/".Length..].Replace('/', '\\');
            var target = Path.Combine(InstallDir, relative);
            var dir = Path.GetDirectoryName(target);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            using var stream = assembly.GetManifestResourceStream(resourceName);
            if (stream == null) continue;
            var tmp = target + ".tmp";
            using (var file = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None))
            {
                stream.CopyTo(file);
            }
            File.Move(tmp, target, overwrite: true);
            progress?.Invoke("正在释放 " + relative);
            Log("extracted " + relative);
        }
    }

    private static void CreateShortcuts(bool includeDesktop)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(StartMenuShortcut)!);
        var script = new StringBuilder();
        script.AppendLine("$ErrorActionPreference = 'Stop'");
        script.AppendLine("$ws = New-Object -ComObject WScript.Shell");
        script.AppendLine("function New-Lnk([string]$path, [string]$target, [string]$workdir, [string]$desc) {");
        script.AppendLine("  $dir = Split-Path -Parent $path");
        script.AppendLine("  if (!(Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }");
        script.AppendLine("  $s = $ws.CreateShortcut($path)");
        script.AppendLine("  $s.TargetPath = $target");
        script.AppendLine("  $s.WorkingDirectory = $workdir");
        script.AppendLine("  $s.Description = $desc");
        script.AppendLine("  $s.IconLocation = $target");
        script.AppendLine("  $s.Save()");
        script.AppendLine("}");
        script.AppendLine($"New-Lnk '{StartMenuShortcut}' '{InstalledExe}' '{InstallDir}' '{Program.ProductName}'");
        if (includeDesktop)
            script.AppendLine($"New-Lnk '{DesktopShortcut}' '{InstalledExe}' '{InstallDir}' '{Program.ProductName}'");
        var scriptPath = Path.Combine(Path.GetTempPath(), "dsh-node-shortcuts-" + Guid.NewGuid().ToString("n")[..8] + ".ps1");
        File.WriteAllText(scriptPath, script.ToString(), new UTF8Encoding(false));
        var result = RunProcess("powershell.exe",
            $"-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"{scriptPath}\"", 60000);
        try
        {
            File.Delete(scriptPath);
        }
        catch
        {
            // ignore
        }
        if (result.ExitCode != 0) Log("shortcut script failed: " + result.Output);
    }

    private static void WriteArpEntry()
    {
        using var key = Registry.LocalMachine.CreateSubKey(ArpKey, writable: true);
        if (key == null) throw new InvalidOperationException("cannot create ARP key");
        key.SetValue("DisplayName", Program.ProductName);
        key.SetValue("DisplayVersion", Program.Version);
        key.SetValue("Publisher", "DSH Remote Nodes");
        key.SetValue("InstallLocation", InstallDir);
        key.SetValue("DisplayIcon", InstalledExe + ",0");
        key.SetValue("UninstallString", $"\"{InstalledExe}\" --uninstall");
        key.SetValue("QuietUninstallString", $"\"{InstalledExe}\" --uninstall");
        key.SetValue("InstallDate", DateTime.Now.ToString("yyyyMMdd"));
        key.SetValue("NoModify", 1, RegistryValueKind.DWord);
        key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
        try
        {
            var sizeKb = new FileInfo(InstalledExe).Length / 1024 + 2048;
            key.SetValue("EstimatedSize", (int)sizeKb, RegistryValueKind.DWord);
        }
        catch
        {
            // ignore
        }
        Log("ARP entry written");
    }

    private static bool CreateScheduledTask()
    {
        var xml = BuildTaskXml();
        var xmlPath = Path.Combine(Path.GetTempPath(), "dsh-node-task-" + Guid.NewGuid().ToString("n")[..8] + ".xml");
        File.WriteAllText(xmlPath, xml, Encoding.Unicode);
        var result = RunProcess("schtasks.exe",
            $"/create /tn \"{ScheduledTaskName}\" /xml \"{xmlPath}\" /f", 30000);
        try
        {
            File.Delete(xmlPath);
        }
        catch
        {
            // ignore
        }
        if (result.ExitCode != 0) Log("schtasks failed: " + result.Output);
        return result.ExitCode == 0;
    }

    private static string BuildTaskXml()
    {
        var user = WindowsIdentity.GetCurrent().Name;
        var escapedUser = System.Security.SecurityElement.Escape(user) ?? user;
        var escapedExe = System.Security.SecurityElement.Escape(InstalledExe) ?? InstalledExe;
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

    internal sealed record ProcessResult(int ExitCode, string Output);

    internal static ProcessResult RunProcess(string fileName, string arguments, int timeoutMs)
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
}

/// <summary>Single-screen elevated installer UI.</summary>
internal sealed class InstallerForm : Form
{
    private readonly Label _status;
    private readonly ProgressBar _progress;
    private readonly Button _installButton;
    private readonly Button _closeButton;
    private readonly CheckBox _desktopShortcut;
    private readonly CheckBox _launchAfter;
    private bool _installed;

    public InstallerForm()
    {
        Text = "DSH Remote Node 安装程序";
        ClientSize = new Size(560, 420);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        AutoScaleMode = AutoScaleMode.Dpi;

        var title = new Label
        {
            Text = "DSH Remote Node",
            Font = new Font("Segoe UI", 18f, FontStyle.Bold),
            AutoSize = true,
            Location = new Point(24, 20),
        };
        var note = new Label
        {
            Text = "本程序将安装一个 Windows 托盘应用，使你的 DeepSeek Harness 实例可以\n" +
                   "使用本机的 shell、文件系统、浏览器和桌面能力。\n" +
                   "安装需要管理员权限；应用本身以当前用户身份在登录时自动启动。",
            AutoSize = true,
            Location = new Point(24, 64),
        };
        var pathLabel = new Label
        {
            Text = "安装目录：" + Installer.InstallDir,
            AutoSize = true,
            Location = new Point(24, 140),
            ForeColor = Color.DimGray,
        };
        _desktopShortcut = new CheckBox
        {
            Text = "创建桌面快捷方式",
            Checked = true,
            AutoSize = true,
            Location = new Point(24, 172),
        };
        _launchAfter = new CheckBox
        {
            Text = "安装完成后启动 DSH Remote Node",
            Checked = true,
            AutoSize = true,
            Location = new Point(24, 198),
        };
        _status = new Label
        {
            Text = "准备就绪。安装完成后请登录 Windows，应用会随计划任务自动启动。",
            AutoSize = false,
            Location = new Point(24, 232),
            Size = new Size(510, 40),
        };
        _progress = new ProgressBar
        {
            Location = new Point(24, 276),
            Size = new Size(510, 20),
            Style = ProgressBarStyle.Marquee,
            MarqueeAnimationSpeed = 30,
            Visible = false,
        };
        _installButton = new Button
        {
            Text = "安装",
            Location = new Point(354, 320),
            Size = new Size(90, 32),
        };
        _installButton.Click += async (_, _) => await RunInstallAsync();
        _closeButton = new Button
        {
            Text = "取消",
            Location = new Point(450, 320),
            Size = new Size(90, 32),
        };
        _closeButton.Click += (_, _) =>
        {
            if (_installed) Environment.Exit(0);
            else Close();
        };
        CancelButton = _closeButton;

        Controls.AddRange(new Control[]
        {
            title, note, pathLabel, _desktopShortcut, _launchAfter, _status, _progress, _installButton, _closeButton,
        });
    }

    private async Task RunInstallAsync()
    {
        _installButton.Enabled = false;
        _desktopShortcut.Enabled = false;
        _closeButton.Enabled = false;
        _progress.Visible = true;
        var ok = false;
        try
        {
            var progress = new Progress<string>(text => _status.Text = text);
            ok = await Task.Run(() => Installer.Install(new InstallOptions
            {
                CreateDesktopShortcut = _desktopShortcut.Checked,
                LaunchAfterInstall = _launchAfter.Checked,
                Progress = text => ((IProgress<string>)progress).Report(text),
            }));
        }
        catch (Exception ex)
        {
            Installer.Log("install failed: " + ex);
            MessageBox.Show(this, "安装失败：" + ex.Message + "\n\n日志：" + Installer.LogPath,
                "安装失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        finally
        {
            _progress.Visible = false;
            _closeButton.Enabled = true;
        }
        if (ok)
        {
            _installed = true;
            _status.Text = "安装完成。已为当前用户配置登录时自动启动的计划任务；" +
                           "也可在托盘“设置”中关闭开机启动。";
            _installButton.Visible = false;
            _closeButton.Text = "完成";
            _closeButton.Enabled = true;
            _desktopShortcut.Enabled = false;
            _launchAfter.Enabled = false;
        }
        else
        {
            _installButton.Enabled = true;
            _desktopShortcut.Enabled = true;
            _closeButton.Enabled = true;
        }
    }
}
