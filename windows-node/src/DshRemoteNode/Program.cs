using System.Text;
using System.Text.Json.Nodes;
using DshRemoteNode.App;
using DshRemoteNode.Core;
using DshRemoteNode.Net;

namespace DshRemoteNode;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        var opts = CliOptions.Parse(args);
        if (opts.DataDir != null) AppPaths.SetDataDirOverride(opts.DataDir);
        AppPaths.EnsureDataDirs();
        var settings = SettingsStore.Load();
        Log.Init(AppPaths.LogDir, opts.LogLevel ?? settings.LogLevel);
        InstallGlobalExceptionHandlers();

        try
        {
            AppPaths.EnsureDataDirs();
            if (opts.Help)
            {
                ConsoleOut.TryWriteLine(CliOptions.Usage);
                return 0;
            }

            if (opts.Uninstall) return Admin.UninstallAsync().GetAwaiter().GetResult();
            if (opts.UninstallTaskOnly) return RunUninstallTaskOnly();
            if (opts.InstallAutostart) return RunInstallAutostart(settings);
            if (opts.Quit) return RunQuit();
            if (opts.StatusJsonPath != null) return RunStatusJson(opts, settings);
            if (opts.Unpair) return RunUnpair(settings);
            if (opts.SetUrl != null) return RunSetUrl(settings, opts.SetUrl);
            if (opts.IsHeadlessPair) return RunPair(opts, settings);
            if (opts.TestCaptureDir != null) return RunTestCapture(opts);
            if (opts.TestHeadless) return RunHeadlessAsync(opts, settings).GetAwaiter().GetResult();
            if (!string.IsNullOrEmpty(opts.PairCode))
            {
                ConsoleOut.TryWriteLine("--pair-code requires --test-headless (or use --pair <url> <code>)");
                return 2;
            }
            return RunTray(opts, settings);
        }
        catch (Exception ex)
        {
            Log.Exception("main", ex);
            ConsoleOut.TryWriteLine("error: " + ex.Message);
            return 1;
        }
    }

    private static void InstallGlobalExceptionHandlers()
    {
        try
        {
            Application.ThreadException += (_, e) => Log.Exception("ui thread exception", e.Exception);
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        }
        catch
        {
            // WinForms may not be initialized yet in some modes
        }
        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
        {
            var ex = e.ExceptionObject as Exception;
            if (ex != null) Log.Exception("unhandled", ex);
            else Log.Error("unhandled non-exception object");
        };
        TaskScheduler.UnobservedTaskException += (_, e) =>
        {
            Log.Exception("unobserved task", e.Exception);
            e.SetObserved();
        };
    }

    // ------------------------------------------------------------ tray

    private static int RunTray(CliOptions opts, NodeSettings settings)
    {
        using var mutex = new Mutex(true, AppPaths.MutexName, out var createdNew);
        if (!createdNew)
        {
            // Second launch: focus the running instance's status window and exit.
            PipeClient.Send(J.Obj(("cmd", "show")), 2500);
            return 0;
        }
        try
        {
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
            SettingsStore.EnsureBridgeToken(settings);
            if (opts.BridgePort is { } port) settings.Bridge.Port = port;
            SettingsStore.Save(settings);

            var credentials = SettingsStore.LoadCredentials(settings);
            var controller = new NodeController(settings, credentials, headless: false, testMode: false,
                urlOverride: null, insecureTls: opts.InsecureTls || settings.InsecureTls, exitOnDisconnect: false,
                bridgePortOverride: opts.BridgePort);
            controller.StartAsync().GetAwaiter().GetResult();
            using var tray = new TrayApp(controller);
            Application.Run(tray);
            Log.Info("tray application exited");
            return 0;
        }
        finally
        {
            try
            {
                mutex.ReleaseMutex();
            }
            catch
            {
                // ignore
            }
        }
    }

    // ------------------------------------------------------------ headless / tests

    private static async Task<int> RunHeadlessAsync(CliOptions opts, NodeSettings settings)
    {
        var credentials = SettingsStore.LoadCredentials(settings);
        if (opts.Name != null && opts.Name.Trim().Length > 0) settings.NodeName = opts.Name.Trim();
        var controller = new NodeController(settings, credentials, headless: true, testMode: true,
            urlOverride: opts.UrlOverride, insecureTls: opts.InsecureTls || settings.InsecureTls,
            exitOnDisconnect: opts.TestExitOnDisconnect, bridgePortOverride: opts.BridgePort);
        var cts = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            cts.Cancel();
        };
        try
        {
            await controller.StartAsync().ConfigureAwait(false);
            Log.Info("headless node started");
            ConsoleOut.TryWriteLine($"headless: started run_id={controller.NodeRunId}");
            if (!string.IsNullOrEmpty(opts.PairCode))
            {
                var url = opts.UrlOverride ?? settings.DshUrl;
                if (string.IsNullOrWhiteSpace(url))
                {
                    ConsoleOut.TryWriteLine("headless: no URL for pairing (pass --url)");
                    return 2;
                }
                try
                {
                    controller.BeginPairing(url, opts.PairCode, opts.Name);
                }
                catch (Exception ex)
                {
                    ConsoleOut.TryWriteLine("headless: pairing failed to start: " + ex.Message);
                    return 2;
                }
            }
            else if (credentials is not { IsValid: true })
            {
                ConsoleOut.TryWriteLine("headless: no credentials; pass --pair-code <code> [--url <url>]");
                return 2;
            }

            var waitTasks = new List<Task>();
            if (opts.TestExitAfterMs is { } exitMs && exitMs > 0)
                waitTasks.Add(Task.Delay(exitMs, cts.Token));
            if (opts.TestExitOnDisconnect)
                waitTasks.Add(controller.ClientLoopEnded.Task);
            if (waitTasks.Count == 0)
                waitTasks.Add(Task.Delay(Timeout.Infinite, cts.Token));
            await Task.WhenAny(waitTasks).ConfigureAwait(false);
            Log.Info("headless node exiting");
            return 0;
        }
        finally
        {
            try
            {
                await controller.ShutdownAsync("user_exit").ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                Log.Exception("headless shutdown", ex);
            }
        }
    }

    /// <summary>Headless CLI pairing without a modal UI.</summary>
    private static int RunPair(CliOptions opts, NodeSettings settings)
    {
        var url = opts.PairUrl!;
        var code = opts.PairCode!;
        if (!UrlUtil.TryNormalizeServerUrl(url, out var normalized))
        {
            ConsoleOut.TryWriteLine("pair: failed (invalid server URL)");
            return 2;
        }
        if (opts.Name != null && opts.Name.Trim().Length > 0) settings.NodeName = opts.Name.Trim();
        var credentials = SettingsStore.LoadCredentials(settings);
        var controller = new NodeController(settings, credentials, headless: true, testMode: true,
            urlOverride: null, insecureTls: opts.InsecureTls || settings.InsecureTls, exitOnDisconnect: false,
            pairOnly: true);
        try
        {
            // Pairing does not need the local browser bridge.
            controller.StartAsync(startBridge: false).GetAwaiter().GetResult();
            var ok = controller.PairAndWaitAsync(normalized, code, opts.Name, 35000).GetAwaiter().GetResult();
            if (ok)
            {
                Log.Info("CLI pairing succeeded");
                ConsoleOut.TryWriteLine($"pair: ok node_id={controller.Credentials?.NodeId}");
                return 0;
            }
            // A pairing failure may also end with a stored credentials state; never print secrets.
            ConsoleOut.TryWriteLine($"pair: failed code={controller.LastErrorCode ?? "timeout"}");
            return 1;
        }
        finally
        {
            controller.ShutdownAsync("pair_exit").GetAwaiter().GetResult();
        }
    }

    private static int RunTestCapture(CliOptions opts)
    {
        try
        {
            Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        }
        catch
        {
            // ignore
        }
        return TestCapture.Run(opts.TestCaptureDir!);
    }

    // ------------------------------------------------------------ status / quit

    private static int RunStatusJson(CliOptions opts, NodeSettings settings)
    {
        var path = Path.GetFullPath(opts.StatusJsonPath!);
        JsonObject status;
        var response = PipeClient.Send(J.Obj(("cmd", "status")), 3000);
        if (response != null && Msg.Bool(response, "ok", false) && Msg.Obj(response, "status") is { } live)
        {
            status = live;
        }
        else
        {
            var credentials = SettingsStore.LoadCredentials(settings);
            status = NodeController.OfflineStatus(settings, credentials);
        }
        var parent = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
        File.WriteAllText(path,
            status.ToJsonString(new System.Text.Json.JsonSerializerOptions { WriteIndented = true }),
            new UTF8Encoding(false));
        return 0;
    }

    private static int RunQuit()
    {
        var response = PipeClient.Send(J.Obj(("cmd", "quit")), 3000);
        var ok = response != null && Msg.Bool(response, "ok", false);
        // Give the instance a moment to close its windows and pools.
        Thread.Sleep(ok ? 800 : 0);
        return 0;
    }

    private static int RunUnpair(NodeSettings settings)
    {
        SettingsStore.ClearCredentials(settings);
        SettingsStore.Save(settings);
        Log.Info("credentials cleared by --unpair");
        ConsoleOut.TryWriteLine("unpair: ok");
        return 0;
    }

    private static int RunSetUrl(NodeSettings settings, string url)
    {
        if (!UrlUtil.TryNormalizeServerUrl(url, out var normalized))
        {
            ConsoleOut.TryWriteLine("set-url: invalid URL");
            return 2;
        }
        settings.DshUrl = normalized;
        SettingsStore.Save(settings);
        ConsoleOut.TryWriteLine($"set-url: ok {normalized}");
        return 0;
    }

    // ------------------------------------------------------------ admin commands

    private static int RunInstallAutostart(NodeSettings settings)
    {
        if (!Admin.IsElevated)
        {
            if (!Admin.RelaunchElevated("--install-autostart"))
            {
                ConsoleOut.TryWriteLine("autostart: elevation refused");
                return 1;
            }
            return 0;
        }
        var (ok, output) = Admin.CreateScheduledTask(AppPaths.AppExePath);
        if (ok)
        {
            settings.Autostart = true;
            SettingsStore.Save(settings);
        }
        else
        {
            Log.Warn("autostart task creation failed");
            ConsoleOut.TryWriteLine("autostart: failed");
            ConsoleOut.TryWriteLine(output);
        }
        if (ok) ConsoleOut.TryWriteLine("autostart: enabled");
        return ok ? 0 : 1;
    }

    private static int RunUninstallTaskOnly()
    {
        if (!Admin.IsElevated)
        {
            Admin.RelaunchElevated("--uninstall-task-only");
            return 0;
        }
        var (ok, _) = Admin.DeleteScheduledTask();
        var settings = SettingsStore.Load();
        settings.Autostart = false;
        SettingsStore.Save(settings);
        ConsoleOut.TryWriteLine(ok ? "autostart: disabled" : "autostart: task not found");
        return 0;
    }
}
