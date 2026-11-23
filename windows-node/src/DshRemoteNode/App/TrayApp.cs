using System.Diagnostics;
using Microsoft.Win32;
using System.Text.Json.Nodes;
using DshRemoteNode.Core;
using DshRemoteNode.Net;

namespace DshRemoteNode.App;

/// <summary>Tray-first application context: menu, state windows, system events.</summary>
public sealed class TrayApp : ApplicationContext
{
    private readonly NodeController _controller;
    private readonly SynchronizationContext _sync;
    private readonly NotifyIcon _tray;
    private readonly ContextMenuStrip _menu;
    private readonly ToolStripMenuItem _statusItem;
    private readonly ToolStripMenuItem _settingsItem;
    private readonly ToolStripMenuItem _resourcesItem;
    private readonly ToolStripMenuItem _reconnectItem;
    private readonly ToolStripMenuItem _logsItem;
    private readonly ToolStripMenuItem _exitItem;
    private readonly System.Windows.Forms.Timer _refreshTimer;
    private readonly PipeServer _pipe;
    private StatusForm? _statusForm;
    private SettingsForm? _settingsForm;
    private ResourcesForm? _resourcesForm;
    private bool _exiting;
    private bool _starting = true;

    public TrayApp(NodeController controller)
    {
        _controller = controller;
        _sync = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();

        _statusItem = new ToolStripMenuItem("状态(&S)");
        _settingsItem = new ToolStripMenuItem("设置(&O)…");
        _resourcesItem = new ToolStripMenuItem("资源(&R)…");
        _reconnectItem = new ToolStripMenuItem("立即重连(&C)");
        _logsItem = new ToolStripMenuItem("打开日志(&L)");
        _exitItem = new ToolStripMenuItem("退出(&X)");
        _statusItem.Click += (_, _) => ShowStatus();
        _settingsItem.Click += (_, _) => ShowSettings();
        _resourcesItem.Click += (_, _) => ShowResources();
        _reconnectItem.Click += (_, _) => _controller.RequestReconnect();
        _logsItem.Click += (_, _) => OpenLogs();
        _exitItem.Click += (_, _) => ExitApp();

        _menu = new ContextMenuStrip();
        _menu.Items.Add(_statusItem);
        _menu.Items.Add(_settingsItem);
        _menu.Items.Add(_resourcesItem);
        _menu.Items.Add(new ToolStripSeparator());
        _menu.Items.Add(_reconnectItem);
        _menu.Items.Add(new ToolStripSeparator());
        _menu.Items.Add(_logsItem);
        _menu.Items.Add(_exitItem);

        _tray = new NotifyIcon
        {
            Icon = TrayIcons.For(_controller.TrayState),
            Text = BuildTooltip(),
            Visible = true,
            ContextMenuStrip = _menu,
        };
        _tray.DoubleClick += (_, _) => ShowStatus();
        _tray.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left) ShowStatus();
        };

        _controller.StateChanged += OnControllerStateChanged;
        _controller.TrayStateChanged += _ => _sync.Post(_ => RefreshUi(), null);

        _refreshTimer = new System.Windows.Forms.Timer { Interval = 1500 };
        _refreshTimer.Tick += (_, _) => RefreshUi();
        _refreshTimer.Start();

        SystemEvents.PowerModeChanged += OnPowerModeChanged;
        SystemEvents.SessionSwitch += OnSessionSwitch;
        try
        {
            System.Net.NetworkInformation.NetworkChange.NetworkAvailabilityChanged += OnNetworkAvailabilityChanged;
        }
        catch
        {
            // ignore
        }

        _pipe = new PipeServer(HandlePipeRequest);
        _pipe.Start();

        RefreshUi();
        _starting = false;
        Log.Info("tray app started");
    }

    private void OnControllerStateChanged()
    {
        _sync.Post(_ => RefreshUi(), null);
    }

    private string BuildTooltip()
    {
        var text = $"{AppPaths.ProductName} - {_controller.TrayLabel}\n{_controller.Settings.NodeName}";
        if (text.Length > 120) text = text[..120];
        return text;
    }

    private void RefreshUi()
    {
        if (_exiting) return;
        try
        {
            var state = _controller.TrayState;
            _tray.Icon = TrayIcons.For(state);
            _tray.Text = BuildTooltip();
            var paired = _controller.Credentials is { IsValid: true };
            _reconnectItem.Enabled = paired && !_controller.IsConnected;
            _reconnectItem.Visible = paired && !_controller.IsConnected;
            _statusItem.Text = $"状态(&S) - {_controller.TrayLabel}";
            var statusForm = _statusForm;
            if (statusForm is { Visible: true }) statusForm.RefreshView();
            var resourcesForm = _resourcesForm;
            if (resourcesForm is { Visible: true }) resourcesForm.RefreshView();
        }
        catch (Exception ex)
        {
            Log.Exception("tray refresh", ex);
        }
    }

    private void ShowStatus()
    {
        _statusForm ??= new StatusForm(_controller, ShowSettings, ShowResources, OpenLogs);
        _statusForm.RefreshView();
        _statusForm.Show();
        if (_statusForm.WindowState == FormWindowState.Minimized) _statusForm.WindowState = FormWindowState.Normal;
        _statusForm.Activate();
    }

    private void ShowSettings()
    {
        _settingsForm ??= new SettingsForm(_controller);
        _settingsForm.ReloadFromSettings();
        _settingsForm.Show();
        if (_settingsForm.WindowState == FormWindowState.Minimized) _settingsForm.WindowState = FormWindowState.Normal;
        _settingsForm.Activate();
    }

    private void ShowResources()
    {
        _resourcesForm ??= new ResourcesForm(_controller);
        _resourcesForm.RefreshView();
        _resourcesForm.Show();
        if (_resourcesForm.WindowState == FormWindowState.Minimized) _resourcesForm.WindowState = FormWindowState.Normal;
        _resourcesForm.Activate();
    }

    private void OpenLogs()
    {
        try
        {
            Directory.CreateDirectory(Log.LogDir);
            Process.Start(new ProcessStartInfo
            {
                FileName = "explorer.exe",
                Arguments = "\"" + Log.LogDir + "\"",
                UseShellExecute = true,
            });
        }
        catch (Exception ex)
        {
            Log.Exception("open logs", ex);
        }
    }

    private JsonObject HandlePipeRequest(JsonObject request)
    {
        var cmd = Msg.Str(request, "cmd") ?? "";
        try
        {
            switch (cmd)
            {
                case "status":
                    return J.Obj(("ok", true), ("status", _controller.BuildStatus(true)));
                case "quit":
                    _sync.Post(_ => ExitApp(), null);
                    return J.Obj(("ok", true));
                case "show":
                    _sync.Post(_ => ShowStatus(), null);
                    return J.Obj(("ok", true));
                case "reconnect":
                    _sync.Post(_ => _controller.RequestReconnect(), null);
                    return J.Obj(("ok", true));
                case "unpair":
                    _sync.Post(_ => _controller.Unpair(), null);
                    return J.Obj(("ok", true));
                default:
                    return J.Obj(("ok", false), ("error", "unknown command"));
            }
        }
        catch (Exception ex)
        {
            Log.Exception("pipe request", ex);
            return J.Obj(("ok", false), ("error", "internal"));
        }
    }

    private void OnPowerModeChanged(object sender, PowerModeChangedEventArgs e)
    {
        Log.Info($"power mode {e.Mode}");
        if (e.Mode == PowerModes.Suspend)
        {
            try
            {
                _controller.SuspendAsync().GetAwaiter().GetResult();
            }
            catch (Exception ex)
            {
                Log.Exception("suspend handling", ex);
            }
        }
        else if (e.Mode == PowerModes.Resume)
        {
            _controller.Resume();
        }
    }

    private void OnSessionSwitch(object sender, SessionSwitchEventArgs e)
    {
        Log.Info($"session switch {e.Reason}");
        _controller.RaiseStateChanged();
    }

    private void OnNetworkAvailabilityChanged(object? sender, System.Net.NetworkInformation.NetworkAvailabilityEventArgs e)
    {
        if (e.IsAvailable && _controller.Credentials is { IsValid: true } && !_controller.IsConnected)
        {
            Log.Info("network available; reconnecting");
            _controller.RequestReconnect();
        }
    }

    private async void ExitApp()
    {
        if (_exiting) return;
        _exiting = true;
        Log.Info("tray exit requested");
        _refreshTimer.Stop();
        _tray.Visible = false;
        try
        {
            await _controller.ShutdownAsync("user_exit").ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            Log.Exception("shutdown", ex);
        }
        try
        {
            _pipe.Dispose();
        }
        catch
        {
            // ignore
        }
        try
        {
            SystemEvents.PowerModeChanged -= OnPowerModeChanged;
            SystemEvents.SessionSwitch -= OnSessionSwitch;
            System.Net.NetworkInformation.NetworkChange.NetworkAvailabilityChanged -= OnNetworkAvailabilityChanged;
        }
        catch
        {
            // ignore
        }
        try
        {
            _tray.Dispose();
            _menu.Dispose();
            _statusForm?.Dispose();
            _settingsForm?.Dispose();
            _resourcesForm?.Dispose();
            TrayIcons.DisposeAll();
        }
        catch
        {
            // ignore
        }
        Log.Info("tray app exiting");
        ExitThread();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _tray.Dispose();
            _menu.Dispose();
            _refreshTimer.Dispose();
            _pipe.Dispose();
        }
        base.Dispose(disposing);
    }
}
