using System.Text.Json.Nodes;
using DshRemoteNode.Browser;
using DshRemoteNode.Desktop;
using DshRemoteNode.Net;
using DshRemoteNode.Pools;
using DshRemoteNode.Terminal;

namespace DshRemoteNode.Core;

public enum TrayState
{
    Unregistered,
    Disconnected,
    DesktopBusy,
    TasksRunning,
    Connected,
}

/// <summary>
/// Owns the node: settings/credentials, connection, execution pools, pairing and
/// the tray-visible state machine. Used by both the tray app and headless modes.
/// </summary>
public sealed class NodeController : IAsyncDisposable
{
    private readonly object _gate = new();
    private readonly CancellationTokenSource _lifetime = new();
    private readonly string? _urlOverride;
    private readonly bool _exitOnDisconnect;
    private NodeClient? _client;
    private CancellationTokenSource? _clientCts;
    private Task? _clientTask;
    private TaskCompletionSource<bool>? _pairTcs;
    private string? _pendingPairCode;
    private string? _pendingPairUrl;
    private string? _pairErrorCode;
    private volatile bool _shuttingDown;
    private volatile bool _hostSupportsTerminalProfiles = true;
    private volatile bool _hostSupportsTerminalSidebar;
    private TrayState _trayState = TrayState.Unregistered;

    public NodeController(NodeSettings settings, PairCredentials? credentials, bool headless, bool testMode,
        string? urlOverride, bool insecureTls, bool exitOnDisconnect, int? bridgePortOverride = null,
        bool pairOnly = false)
    {
        PairOnly = pairOnly;
        Settings = settings;
        Credentials = credentials;
        Headless = headless;
        TestMode = testMode;
        _urlOverride = urlOverride;
        InsecureTls = insecureTls;
        _exitOnDisconnect = exitOnDisconnect;
        NodeRunId = NewRunId();
        StartedAtMs = AppPaths.NowMs();
        if (bridgePortOverride is { } port && port > 0) Settings.Bridge.Port = port;
        Job = new JobObject();
        Cache = new ResultCache();
        Terminals = new TerminalCatalog(settings, testMode);
        Shells = new ShellPool(Job, () => Terminals.Effective(_hostSupportsTerminalProfiles, out _));
        TerminalSessions = new TerminalPool(Job, () => Terminals.Effective(_hostSupportsTerminalProfiles, out _));
        TerminalSessions.Output += OnTerminalOutput;
        TerminalSessions.Exited += OnTerminalExited;
        Files = new FilePool();
        Transfers = new FileTransferPool(() => NodeRunId);
        Desktop = new DesktopManager();
        Bridge = new BrowserBridge(SettingsStore.EnsureBridgeToken(Settings));
        Browser = new BrowserPool(Bridge, () => Settings, s => SettingsStore.Save(s), Job);
        Shells.CommandCompleted += OnShellCommandCompleted;
        Browser.StateChanged += OnBrowserStateChanged;
        Bridge.StateChanged += () => RaiseStateChanged();
        Terminals.VersionsChanged += OnTerminalVersionsChanged;
        _ = Task.Run(() => Terminals.ProbeAsync(_lifetime.Token));
    }

    public NodeSettings Settings { get; }
    public PairCredentials? Credentials { get; private set; }
    public string NodeRunId { get; private set; }
    public bool Headless { get; }
    public bool TestMode { get; }
    public bool PairOnly { get; }
    public bool InsecureTls { get; }
    public long StartedAtMs { get; }
    public JobObject Job { get; }
    public ResultCache Cache { get; }
    public TerminalCatalog Terminals { get; }
    public bool HostSupportsTerminalProfiles => _hostSupportsTerminalProfiles;
    public bool HostSupportsTerminalSidebar => _hostSupportsTerminalSidebar;
    public TerminalPool TerminalSessions { get; }
    public ShellPool Shells { get; }
    public FilePool Files { get; }
    public FileTransferPool Transfers { get; }
    public BrowserPool Browser { get; }
    public BrowserBridge Bridge { get; }
    public DesktopManager Desktop { get; }
    public string? LastErrorCode { get; private set; }
    public string? LastErrorMessage { get; private set; }
    public long LastErrorAtMs { get; private set; }
    public bool Pairing => _pendingPairCode != null;
    public TaskCompletionSource<bool> ClientLoopEnded { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public TaskCompletionSource<bool> PairingCompleted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public event Action? StateChanged;
    public event Action<TrayState>? TrayStateChanged;

    public static string NewRunId() => "run_" + Guid.NewGuid().ToString("n")[..16];

    public TrayState TrayState => _trayState;

    public TrayState ComputeTrayState()
    {
        if (Credentials is not { IsValid: true }) return TrayState.Unregistered;
        if (_client is not { IsConnected: true }) return TrayState.Disconnected;
        if (Desktop.IsBusy) return TrayState.DesktopBusy;
        if (Shells.RunningCount > 0 || TerminalSessions.RunningCount > 0) return TrayState.TasksRunning;
        return TrayState.Connected;
    }

    public string TrayLabel => TrayLabelFor(_trayState);

    public static string TrayLabelFor(TrayState state) => state switch
    {
        TrayState.Unregistered => "未注册",
        TrayState.Disconnected => "未连接",
        TrayState.DesktopBusy => "桌面接管中",
        TrayState.TasksRunning => "任务运行中",
        _ => "已连接",
    };

    public static string TrayKeyFor(TrayState state) => state switch
    {
        TrayState.Unregistered => "unregistered",
        TrayState.Disconnected => "disconnected",
        TrayState.DesktopBusy => "desktop_busy",
        TrayState.TasksRunning => "running",
        _ => "connected",
    };

    public bool IsConnected => _client is { IsConnected: true };

    public string EffectiveServerUrl => _pendingPairUrl ?? _urlOverride ?? Settings.DshUrl;

    // ------------------------------------------------------------ lifecycle

    public async Task StartAsync(bool startBridge = true)
    {
        AppPaths.EnsureDataDirs();
        SettingsStore.Save(Settings);
        Log.Info($"node start run_id={NodeRunId} version={AppPaths.AppVersion} headless={Headless} " +
                 $"elevated={AppPaths.IsElevated} session={Environment.ProcessId}");
        if (startBridge) await Browser.StartAsync().ConfigureAwait(false);
        RaiseStateChanged();
        if (Credentials is { IsValid: true })
        {
            StartClientLoop();
        }
        else
        {
            SetTrayState(TrayState.Unregistered);
        }
    }

    private void StartClientLoop()
    {
        StopClientLoop();
        var callbacks = new NodeClientCallbacks
        {
            BuildHello = BuildHello,
            HelloOkAsync = OnHelloOkAsync,
            HelloError = OnHelloError,
            HandleRequestAsync = HandleRequestAsync,
            HostState = OnHostState,
            StateChanged = OnClientStateChanged,
            ShouldExitOnDisconnect = ShouldExitOnDisconnect,
            ChannelUrl = BuildChannelUrl,
        };
        var client = new NodeClient(callbacks, Cache, InsecureTls);
        var cts = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
        _client = client;
        _clientCts = cts;
        _clientTask = Task.Run(() => RunClientLoopAsync(client, cts), CancellationToken.None);
    }

    private async Task RunClientLoopAsync(NodeClient client, CancellationTokenSource cts)
    {
        try
        {
            await client.RunAsync(cts.Token).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            Log.Exception("client loop", ex);
        }
        finally
        {
            if (ReferenceEquals(_client, client))
            {
                RaiseStateChanged();
                if (TestMode) ClientLoopEnded.TrySetResult(true);
            }
        }
    }

    private void StopClientLoop()
    {
        var client = _client;
        var cts = _clientCts;
        _client = null;
        _clientCts = null;
        try
        {
            cts?.Cancel();
        }
        catch
        {
            // ignore
        }
        try
        {
            client?.ForceReconnect();
        }
        catch
        {
            // ignore
        }
        try
        {
            client?.DisposeAsync().AsTask().Wait(1500);
        }
        catch
        {
            // ignore
        }
        try
        {
            cts?.Dispose();
        }
        catch
        {
            // ignore
        }
        RaiseStateChanged();
    }

    private async Task DisposeClientAsync()
    {
        var client = _client;
        var cts = _clientCts;
        _client = null;
        _clientCts = null;
        try
        {
            cts?.Cancel();
        }
        catch
        {
            // ignore
        }
        try
        {
            if (client != null) await client.DisposeAsync().ConfigureAwait(false);
        }
        catch
        {
            // ignore
        }
        try
        {
            cts?.Dispose();
        }
        catch
        {
            // ignore
        }
    }

    // ------------------------------------------------------------ hello

    private JsonObject BuildHello()
    {
        var hello = J.Obj(
            ("mode", _pendingPairCode != null ? "pair" : "register"),
            ("node_run_id", NodeRunId),
            ("app", "DshRemoteNode/" + AppPaths.AppVersion),
            ("os", OsString()),
            ("name", Settings.NodeName),
            ("capabilities", CapabilitiesJson()),
            ("terminal", Terminals.ActiveJson(_hostSupportsTerminalProfiles)),
            ("terminals", Terminals.ListJson()),
            ("features", FeaturesJson()),
            ("browser", Browser.BrowserStateJson()),
            ("elevated", AppPaths.IsElevated),
            ("state", "connected"),
            ("queued", 0),
            ("running", _client?.ActiveRequests.Count ?? 0),
            ("desktop_busy", Desktop.IsBusy));
        if (_pendingPairCode != null)
        {
            hello["pairing_code"] = _pendingPairCode;
        }
        else
        {
            var creds = Credentials;
            if (creds == null) throw new OpException("unpaired", "node has no credentials");
            hello["node_id"] = creds.NodeId;
            hello["token"] = creds.Token;
            hello["instance_id"] = creds.InstanceId;
        }
        return Msg.Envelope("hello").Also(h => MergeInto(h, hello));
    }

    private static void MergeInto(JsonObject target, JsonObject source)
    {
        foreach (var kv in source.ToList())
        {
            if (kv.Key is "v" or "type") continue;
            target[kv.Key] = kv.Value?.DeepClone();
        }
    }

    private static string OsString() => "Windows " + Environment.OSVersion.Version;

    private JsonArray CapabilitiesJson()
    {
        var capabilities = J.Arr("shell", "fs", "browser", "desktop", "file_transfer");
        if (Terminals.Profiles.Any(profile => profile.Available && profile.Type == TerminalType.Cmd))
            capabilities.Add(JsonValue.Create("shell:cmd"));
        if (Terminals.Profiles.Any(profile => profile.Available && profile.Type == TerminalType.PowerShell))
            capabilities.Add(JsonValue.Create("shell:powershell"));
        return capabilities;
    }

    private static JsonArray FeaturesJson() => J.Arr("terminal.profiles.v1", "terminal.sidebar.v1");

    private string BuildChannelUrl()
    {
        var raw = EffectiveServerUrl;
        if (string.IsNullOrWhiteSpace(raw)) return "";
        return UrlUtil.BuildChannelUrl(raw);
    }

    private async Task<HelloOkAction> OnHelloOkAsync(JsonObject helloOk)
    {
        var wasPair = _pendingPairCode != null;
        if (wasPair)
        {
            var token = Msg.Str(helloOk, "token");
            var nodeId = Msg.Str(helloOk, "node_id");
            var instanceId = Msg.Str(helloOk, "instance_id");
            if (string.IsNullOrEmpty(token) || string.IsNullOrEmpty(nodeId))
            {
                Log.Error("pair hello_ok missing token/node_id");
                LastErrorCode = "bad_protocol";
                LastErrorMessage = "pairing reply incomplete";
                return HelloOkAction.Stop;
            }
            var creds = new PairCredentials
            {
                NodeId = nodeId,
                Token = token,
                InstanceId = instanceId ?? "",
                PairedAtMs = AppPaths.NowMs(),
            };
            Credentials = creds;
            SettingsStore.SetCredentials(Settings, creds);
            if (!string.IsNullOrWhiteSpace(_pendingPairUrl)) Settings.DshUrl = _pendingPairUrl!.Trim();
            SettingsStore.Save(Settings);
            _pendingPairCode = null;
            Log.Info("pairing succeeded");
            ClearError();
            SetTrayState(ComputeTrayState());
            PairingCompleted.TrySetResult(true);
            RaiseStateChanged();
            return PairOnly ? HelloOkAction.Stop : HelloOkAction.ReconnectNow;
        }

        var hostInstance = Msg.Str(helloOk, "instance_id");
        if (!string.IsNullOrEmpty(hostInstance) && Credentials != null && Credentials.InstanceId != hostInstance)
        {
            // The host may re-create its instance id; keep our paired node id and
            // let the host decide. Only log the change.
            Log.Info("host instance id changed");
        }
        if (Msg.Bool(helloOk, "new_run", false)) Log.Info("host flagged new_run");
        var minApp = Msg.Str(helloOk, "min_app");
        if (!string.IsNullOrEmpty(minApp)) Log.Warn($"host requests min_app={minApp}");
        var hostFeatures = Msg.Arr(helloOk, "features");
        var supportsTerminalProfiles = false;
        var supportsTerminalSidebar = false;
        if (hostFeatures != null)
        {
            foreach (var entry in hostFeatures)
            {
                if (entry is not JsonValue value || !value.TryGetValue<string>(out var feature)) continue;
                if (string.Equals(feature, "terminal.profiles.v1", StringComparison.Ordinal))
                    supportsTerminalProfiles = true;
                else if (string.Equals(feature, "terminal.sidebar.v1", StringComparison.Ordinal))
                    supportsTerminalSidebar = true;
            }
        }
        _hostSupportsTerminalProfiles = supportsTerminalProfiles;
        _hostSupportsTerminalSidebar = supportsTerminalSidebar;
        if (!supportsTerminalProfiles && Terminals.Active.Type != TerminalType.Cmd)
        {
            Log.Warn("host does not support terminal profiles; falling back to cmd");
            _ = SendStateNotifyAsync();
        }
        ClearError();
        RaiseStateChanged();
        return HelloOkAction.Continue;
    }

    private HelloErrorAction OnHelloError(string code, string message)
    {
        LastErrorCode = code;
        LastErrorMessage = message;
        LastErrorAtMs = AppPaths.NowMs();
        Log.Warn($"hello error code={code}");
        switch (code)
        {
            case "unknown_node":
            case "unauthorized":
            case "revoked":
                Credentials = null;
                SettingsStore.ClearCredentials(Settings);
                SettingsStore.Save(Settings);
                _pendingPairCode = null;
                PairingCompleted.TrySetResult(false);
                SetTrayState(TrayState.Unregistered);
                return HelloErrorAction.Stop;
            case "bad_pairing":
            case "pairing_expired":
                _pairErrorCode = code;
                _pendingPairCode = null;
                PairingCompleted.TrySetResult(false);
                SettingsStore.Save(Settings);
                SetTrayState(TrayState.Unregistered);
                return HelloErrorAction.Stop;
            case "instance_mismatch":
                _pendingPairCode = null;
                PairingCompleted.TrySetResult(false);
                SetTrayState(TrayState.Unregistered);
                return HelloErrorAction.Stop;
            case "bad_protocol":
                return HelloErrorAction.Stop;
            default:
                return HelloErrorAction.Disconnect;
        }
    }

    private void OnHostState(JsonObject hostState)
    {
        Log.Debug($"host_state pending={Msg.Int(hostState, "pending_requests", 0)}");
        RaiseStateChanged();
    }

    private void OnClientStateChanged(ConnectionState state, string? errorCode)
    {
        if (errorCode == "unpaired") SetTrayState(TrayState.Unregistered);
        else SetTrayState(ComputeTrayState());
        RaiseStateChanged();
        if (state == ConnectionState.Connected)
        {
            _ = SendStateNotifyAsync();
        }
    }

    private bool ShouldExitOnDisconnect(int? closeCode, string? description)
    {
        // Test hook: the fake host ends the session by closing with "test-done".
        // Ordinary network drops must reconnect (reconnect/probe replay tests).
        if (!_exitOnDisconnect) return false;
        if (!string.Equals(description, "test-done", StringComparison.OrdinalIgnoreCase)) return false;
        Log.Info($"test mode: host finished the test run (close code={closeCode})");
        return true;
    }

    private void ClearError()
    {
        LastErrorCode = null;
        LastErrorMessage = null;
        LastErrorAtMs = 0;
    }

    private void SetError(string code, string message)
    {
        LastErrorCode = code;
        LastErrorMessage = message;
        LastErrorAtMs = AppPaths.NowMs();
    }

    // ------------------------------------------------------------ pairing / config

    /// <summary>Begin pairing: persist URL / name and start a pair-mode connection.</summary>
    public void BeginPairing(string url, string pairingCode, string? nodeName)
    {
        if (string.IsNullOrWhiteSpace(url)) throw new OpException("bad_request", "DSH 地址不能为空");
        if (string.IsNullOrWhiteSpace(pairingCode)) throw new OpException("bad_request", "配对码不能为空");
        if (!UrlUtil.TryNormalizeServerUrl(url, out var normalized))
            throw new OpException("bad_request", "DSH 地址格式不正确");
        Settings.DshUrl = normalized;
        if (!string.IsNullOrWhiteSpace(nodeName)) Settings.NodeName = nodeName!.Trim();
        SettingsStore.Save(Settings);
        _pendingPairCode = NormalizePairingCode(pairingCode);
        _pendingPairUrl = normalized;
        _pairErrorCode = null;
        LastErrorCode = null;
        LastErrorMessage = null;
        Log.Info("pairing started");
        StartClientLoop();
        SetTrayState(TrayState.Disconnected);
        RaiseStateChanged();
    }

    private static string NormalizePairingCode(string code)
    {
        var cleaned = new string(code.Where(c => char.IsLetterOrDigit(c)).ToArray()).ToUpperInvariant();
        if (cleaned.Length == 8) return cleaned[..4] + "-" + cleaned[4..];
        return cleaned;
    }

    /// <summary>CLI pairing: run pair mode until success/failure/timeout.</summary>
    public async Task<bool> PairAndWaitAsync(string url, string code, string? nodeName, int timeoutMs)
    {
        BeginPairing(url, code, nodeName);
        var finished = await Task.WhenAny(PairingCompleted.Task, Task.Delay(timeoutMs)).ConfigureAwait(false);
        if (finished != PairingCompleted.Task) return false;
        return PairingCompleted.Task.Result;
    }

    public void Unpair()
    {
        Credentials = null;
        SettingsStore.ClearCredentials(Settings);
        SettingsStore.Save(Settings);
        _pendingPairCode = null;
        _pendingPairUrl = null;
        StopClientLoop();
        Transfers.Reset();
        SetTrayState(TrayState.Unregistered);
        Log.Info("unpaired by user");
        RaiseStateChanged();
    }

    public void SetServerUrl(string url)
    {
        if (!UrlUtil.TryNormalizeServerUrl(url, out var normalized))
            throw new OpException("bad_request", "DSH 地址格式不正确");
        Settings.DshUrl = normalized;
        SettingsStore.Save(Settings);
        if (Credentials is { IsValid: true }) StartClientLoop();
        RaiseStateChanged();
    }

    /// <summary>
    /// Select the active terminal profile and close every existing shell. A
    /// shell's dialect is fixed at open, so keeping old shells would leave the
    /// node with mixed dialects after a settings change.
    /// </summary>
    public TerminalProfile SetTerminalProfile(string profileId)
    {
        var profile = Terminals.Profiles.FirstOrDefault(candidate =>
            string.Equals(candidate.Id, profileId, StringComparison.OrdinalIgnoreCase));
        if (profile == null) throw new OpException("not_found", $"unknown terminal profile '{profileId}'");
        if (!profile.Available) throw new OpException("not_supported", $"terminal profile '{profile.Id}' is not available");
        if (!string.Equals(Terminals.ActiveId, profile.Id, StringComparison.OrdinalIgnoreCase))
        {
            Shells.DisposeAll();
            if (!Terminals.SetActive(profile.Id))
                throw new OpException("not_supported", $"terminal profile '{profile.Id}' is not available");
            Settings.Terminal.ProfileId = profile.Id;
            SettingsStore.Save(Settings);
            Log.Info($"terminal profile selected id={profile.Id} type={profile.TypeKey}");
            RaiseStateChanged();
            _ = SendStateNotifyAsync();
        }
        return Terminals.Active;
    }

    public void RequestReconnect()
    {
        if (Credentials is not { IsValid: true }) return;
        if (_clientTask is { IsCompleted: true } || _client == null) StartClientLoop();
        else _client.ForceReconnect();
        RaiseStateChanged();
    }

    // ------------------------------------------------------------ request dispatch

    private async Task<JsonObject> HandleRequestAsync(string requestId, string sessionId, string op,
        JsonObject parameters, CancellationToken ct)
    {
        var p = parameters;
        switch (op)
        {
            case "shell.open":
            {
                var result = await Shells.OpenAsync(sessionId, Msg.Str(p, "cwd"), Msg.Str(p, "title")).ConfigureAwait(false);
                RaiseStateChanged();
                _ = SendStateNotifyAsync();
                return result;
            }
            case "shell.exec":
            {
                var shellId = Msg.Str(p, "shell_id") ?? throw new OpException("bad_request", "shell_id is required");
                var command = Msg.Str(p, "command") ?? throw new OpException("bad_request", "command is required");
                var result = await Shells.ExecAsync(sessionId, shellId, command, Msg.Int(p, "wait_ms", 15000),
                    requestId, ct).ConfigureAwait(false);
                _ = SendStateNotifyAsync();
                return result;
            }
            case "shell.read":
                return Shells.Read(sessionId, Require(p, "shell_id"), Msg.Int(p, "max_bytes", 0));
            case "shell.result":
                return Shells.Result(sessionId, Require(p, "shell_id"));
            case "shell.write":
                return Shells.Write(sessionId, Require(p, "shell_id"), Msg.Str(p, "data", "") ?? "",
                    Msg.Bool(p, "newline", true));
            case "shell.signal":
                return Shells.Signal(sessionId, Require(p, "shell_id"), Msg.Str(p, "signal", "ctrl-c") ?? "ctrl-c");
            case "shell.list":
                return J.Obj(("shells", J.Arr(Shells.List(sessionId))));
            case "shell.close":
            {
                var result = Shells.Close(sessionId, Require(p, "shell_id"));
                RaiseStateChanged();
                return result;
            }
            case "terminal.open":
            {
                if (!_hostSupportsTerminalSidebar)
                    throw new OpException("not_supported", "host does not support sidebar terminals");
                var result = TerminalSessions.Open(sessionId, Msg.Str(p, "cwd"), Msg.Str(p, "title"),
                    Msg.Int(p, "cols", 120), Msg.Int(p, "rows", 30));
                RaiseStateChanged();
                _ = SendStateNotifyAsync();
                return result;
            }
            case "terminal.write":
            {
                var encoded = Msg.Str(p, "data_b64") ?? "";
                byte[] bytes;
                try { bytes = Convert.FromBase64String(encoded); }
                catch { throw new OpException("bad_request", "data_b64 is not valid base64"); }
                return TerminalSessions.Write(sessionId, Require(p, "terminal_id"), bytes);
            }
            case "terminal.resize":
                return TerminalSessions.Resize(sessionId, Require(p, "terminal_id"),
                    Msg.Int(p, "cols", 120), Msg.Int(p, "rows", 30));
            case "terminal.read":
                return TerminalSessions.Read(sessionId, Require(p, "terminal_id"),
                    Msg.Long(p, "offset", 0), Msg.Int(p, "max_bytes", 65536));
            case "terminal.close":
            {
                var result = TerminalSessions.Close(sessionId, Require(p, "terminal_id"));
                RaiseStateChanged();
                _ = SendStateNotifyAsync();
                return result;
            }
            case "terminal.list":
                return TerminalSessions.List(sessionId);
            case "fs.read":
                return await Files.ReadAsync(p).ConfigureAwait(false);
            case "fs.write":
                return await Files.WriteAsync(p).ConfigureAwait(false);
            case "fs.list":
                return await Files.ListAsync(p).ConfigureAwait(false);
            case "fs.stat":
                return await Files.StatAsync(p).ConfigureAwait(false);
            case "fs.mkdir":
                return await Files.MkdirAsync(p).ConfigureAwait(false);
            case "fs.move":
                return await Files.MoveAsync(p).ConfigureAwait(false);
            case "fs.delete":
                return await Files.DeleteAsync(p).ConfigureAwait(false);
            case "fs.search":
                return await Files.SearchAsync(p).ConfigureAwait(false);
            case "fs.transfer.begin":
                return await Transfers.BeginAsync(sessionId, p, ct).ConfigureAwait(false);
            case "fs.transfer.write":
                return await Transfers.WriteAsync(sessionId, p, ct).ConfigureAwait(false);
            case "fs.transfer.read":
                return await Transfers.ReadAsync(sessionId, p, ct).ConfigureAwait(false);
            case "fs.transfer.commit":
                return await Transfers.CommitAsync(sessionId, p, ct).ConfigureAwait(false);
            case "fs.transfer.status":
                return Transfers.Status(sessionId, p);
            case "fs.transfer.abort":
                return Transfers.Abort(sessionId, p);
            case "browser.status":
                return Browser.Status();
            case "browser.ensure":
                return await Browser.EnsureAsync(p).ConfigureAwait(false);
            case "browser.tabs":
                return await Browser.TabsAsync(p, ct).ConfigureAwait(false);
            case "browser.open":
                return await Browser.OpenAsync(sessionId, p, ct).ConfigureAwait(false);
            case "browser.close":
                return await Browser.CloseAsync(sessionId, p, ct).ConfigureAwait(false);
            case "browser.navigate":
                return await Browser.NavigateAsync(sessionId, p, ct).ConfigureAwait(false);
            case "browser.snapshot":
                return await Browser.SnapshotAsync(sessionId, p, ct).ConfigureAwait(false);
            case "browser.click":
                return await Browser.ClickAsync(sessionId, p, ct).ConfigureAwait(false);
            case "browser.type":
                return await Browser.TypeAsync(sessionId, p, ct).ConfigureAwait(false);
            case "browser.key":
                return await Browser.KeyAsync(sessionId, p, ct).ConfigureAwait(false);
            case "browser.eval":
                return await Browser.EvalAsync(sessionId, p, ct).ConfigureAwait(false);
            case "browser.screenshot":
                return await Browser.ScreenshotAsync(sessionId, p, ct).ConfigureAwait(false);
            case "browser.wait":
                return await Browser.WaitAsync(sessionId, p, ct).ConfigureAwait(false);
            case "desktop.screenshot":
                return await Task.Run(() => Desktop.Screenshot(Msg.Str(p, "format"), Msg.Int(p, "quality", 85)), ct)
                    .ConfigureAwait(false);
            case "desktop.click":
                return await RunDesktopAsync(() => Desktop.Click(sessionId, requestId,
                    RequireInt(p, "x"), RequireInt(p, "y"), Msg.Str(p, "button", "left"),
                    Msg.Bool(p, "double", false)), ct).ConfigureAwait(false);
            case "desktop.move":
                return await RunDesktopAsync(() => Desktop.Move(sessionId, requestId,
                    RequireInt(p, "x"), RequireInt(p, "y")), ct).ConfigureAwait(false);
            case "desktop.type":
                return await RunDesktopAsync(() => Desktop.TypeText(sessionId, requestId,
                    Msg.Str(p, "text", "") ?? "", Msg.Int(p, "interval_ms", 0)), ct).ConfigureAwait(false);
            case "desktop.key":
                return await RunDesktopAsync(() => Desktop.SendKeys(sessionId, requestId,
                    Msg.Str(p, "keys", "") ?? "", Msg.Int(p, "repeat", 1)), ct).ConfigureAwait(false);
            case "desktop.scroll":
                return await RunDesktopAsync(() => Desktop.Scroll(sessionId, requestId,
                    RequireInt(p, "x"), RequireInt(p, "y"), Msg.Int(p, "delta", 1),
                    Msg.Bool(p, "horizontal", false)), ct).ConfigureAwait(false);
            case "desktop.windows":
                return await RunDesktopAsync(() => Desktop.Windows(), ct).ConfigureAwait(false);
            case "desktop.focus":
            {
                long? hwnd = null;
                var hwndValue = Msg.Long(p, "hwnd", -1);
                if (hwndValue >= 0) hwnd = hwndValue;
                return await RunDesktopAsync(() => Desktop.Focus(sessionId, requestId, hwnd, Msg.Str(p, "title")), ct)
                    .ConfigureAwait(false);
            }
            case "desktop.state":
                return await Task.Run(() => Desktop.State(), ct).ConfigureAwait(false);
            case "node.info":
                return NodeInfo();
            case "node.resources":
                return Resources();
            case "node.cancel":
            {
                var target = Msg.Str(p, "request_id") ?? "";
                var cancelled = _client?.TryCancelRequest(target) ?? false;
                return J.Obj(("cancelled", cancelled));
            }
            case "node.release":
                return Release(Msg.Str(p, "scope", "all") ?? "all", Msg.Str(p, "id"), sessionId);
            case "node.going_offline":
                return J.Obj(("acknowledged", true));
            default:
                throw new OpException("unknown_op", $"unknown op '{op}'");
        }
    }

    private async Task<JsonObject> RunDesktopAsync(Func<JsonObject> action, CancellationToken ct)
    {
        try
        {
            return await Task.Run(action, ct).ConfigureAwait(false);
        }
        finally
        {
            SetTrayState(ComputeTrayState());
            _ = SendStateNotifyAsync();
        }
    }

    private static string Require(JsonObject? p, string name)
    {
        var value = Msg.Str(p, name);
        if (string.IsNullOrEmpty(value)) throw new OpException("bad_request", $"'{name}' is required");
        return value;
    }

    private static int RequireInt(JsonObject? p, string name)
    {
        if (p == null || !p.ContainsKey(name)) throw new OpException("bad_request", $"'{name}' is required");
        return Msg.Int(p, name, 0);
    }

    private JsonObject NodeInfo() => J.Obj(
        ("node_id", Credentials?.NodeId ?? ""),
        ("node_run_id", NodeRunId),
        ("app_version", AppPaths.AppVersion),
        ("os", OsString()),
        ("elevated", AppPaths.IsElevated),
        ("autostart", Settings.Autostart),
        ("uptime_ms", AppPaths.NowMs() - StartedAtMs),
        ("tray_state", TrayKeyFor(_trayState)),
        ("bridges", J.Obj(("browser", Browser.BrowserStateJson()))),
        ("browser", Browser.BrowserStateJson()),
        ("capabilities", CapabilitiesJson()),
        ("terminal", Terminals.ActiveJson(_hostSupportsTerminalProfiles)),
        ("terminals", Terminals.ListJson()),
        ("features", FeaturesJson()),
        ("host_features", _hostSupportsTerminalProfiles ? J.Arr("terminal.profiles.v1") : J.Arr()));

    private JsonObject Resources()
    {
        var sessions = new HashSet<string>(StringComparer.Ordinal);
        foreach (var shell in Shells.Snapshot())
        {
            var session = Msg.Str(shell, "session_id");
            if (!string.IsNullOrEmpty(session)) sessions.Add(session);
        }
        var terminalResources = TerminalSessions.ResourcesJson();
        foreach (var terminal in terminalResources)
        {
            var session = Msg.Str(terminal, "session_id");
            if (!string.IsNullOrEmpty(session)) sessions.Add(session);
        }
        var tasks = new JsonArray();
        foreach (var active in _client?.ActiveRequests ?? Array.Empty<ActiveRequestInfo>())
        {
            sessions.Add(active.SessionId);
            tasks.Add(J.Obj(
                ("request_id", active.RequestId),
                ("op", active.Op),
                ("session_id", active.SessionId),
                ("started_at_ms", active.StartedAtMs)));
        }
        var snapshot = Bridge.StatusSnapshot();
        return J.Obj(
            ("shells", J.Arr(Shells.Snapshot())),
            ("terminals", terminalResources),
            ("tasks", tasks),
            ("browsers", snapshot["browsers"]?.DeepClone() ?? new JsonArray()),
            ("sessions", J.Arr(sessions)),
            ("transfers", Transfers.Snapshot()),
            ("desktop_lock", Desktop.LockState()));
    }

    private JsonObject Release(string scope, string? id, string sessionId)
    {
        var releasedShells = 0;
        var releasedTerminals = 0;
        var releasedTabs = 0;
        var releasedTransfers = 0;
        switch ((scope ?? "all").Trim().ToLowerInvariant())
        {
            case "shell":
                if (!string.IsNullOrEmpty(id) && Shells.CloseAny(id)) releasedShells = 1;
                else releasedShells = Shells.CloseSessionShells(sessionId);
                break;
            case "terminal":
                if (!string.IsNullOrEmpty(id) && TerminalSessions.CloseAny(id)) releasedTerminals = 1;
                else releasedTerminals = TerminalSessions.CloseSessionTerminals(sessionId);
                break;
            case "browser":
                if (!string.IsNullOrEmpty(id) && long.TryParse(id, out var tabId))
                {
                    try
                    {
                        Browser.CloseAsync(sessionId, J.Obj(("tab_id", tabId)), CancellationToken.None)
                            .GetAwaiter().GetResult();
                        releasedTabs = 1;
                    }
                    catch (Exception)
                    {
                        // tab may be gone
                    }
                }
                else
                {
                    var released = Browser.ReleaseAll(sessionId);
                    releasedTabs = Msg.Int(released, "tabs", 0);
                }
                break;
            case "fs":
                releasedTransfers = Transfers.AbortSession(sessionId);
                break;
            case "desktop":
                break;
            default:
                releasedShells = Shells.CloseSessionShells(sessionId);
                releasedTerminals = TerminalSessions.CloseSessionTerminals(sessionId);
                var all = Browser.ReleaseAll(sessionId);
                releasedTabs = Msg.Int(all, "tabs", 0);
                releasedTransfers = Transfers.AbortSession(sessionId);
                break;
        }
        Log.Info($"node.release scope={scope} shells={releasedShells} terminals={releasedTerminals} " +
                 $"tabs={releasedTabs} transfers={releasedTransfers}");
        RaiseStateChanged();
        return J.Obj(("released", J.Obj(
            ("shells", releasedShells),
            ("terminals", releasedTerminals),
            ("tabs", releasedTabs),
            ("tasks", 0),
            ("transfers", releasedTransfers))));
    }

    // ------------------------------------------------------------ notifications

    private JsonObject StateNotifyPayload() => J.Obj(
        ("state", TrayKeyFor(_trayState)),
        ("queued", 0),
        ("running", _client?.ActiveRequests.Count ?? 0),
        ("desktop_busy", Desktop.IsBusy),
        ("browser", Browser.BrowserStateJson()),
        ("terminal", Terminals.ActiveJson(_hostSupportsTerminalProfiles)),
        ("terminals", Terminals.ListJson()),
        ("features", FeaturesJson()));

    private async Task SendStateNotifyAsync()
    {
        var client = _client;
        if (client is not { IsConnected: true }) return;
        try
        {
            await client.SendNotifyAsync("state_changed", StateNotifyPayload()).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            Log.Debug($"state notify failed: {ex.GetType().Name}");
        }
    }

    private void OnShellCommandCompleted(string shellId, ShellCommandRecord record)
    {
        var payload = J.Obj(
            ("shell_id", shellId),
            ("request_id", record.RequestId),
            ("status", record.Status));
        if (record.ExitCode != null) payload["exit_code"] = record.ExitCode.Value;
        _ = SendShellNotifyAsync(payload);
        SetTrayState(ComputeTrayState());
        RaiseStateChanged();
    }

    private void OnTerminalOutput(string terminalId, long offset, byte[] data)
    {
        var client = _client;
        if (client is not { IsConnected: true }) return;
        _ = SendTerminalNotifyAsync("terminal_output", J.Obj(
            ("terminal_id", terminalId),
            ("offset", offset),
            ("data_b64", Convert.ToBase64String(data))));
    }

    private void OnTerminalExited(string terminalId, int? exitCode)
    {
        var payload = J.Obj(("terminal_id", terminalId));
        if (exitCode != null) payload["exit_code"] = exitCode.Value;
        _ = SendTerminalNotifyAsync("terminal_exit", payload);
        SetTrayState(ComputeTrayState());
        RaiseStateChanged();
    }

    private async Task SendTerminalNotifyAsync(string kind, JsonObject payload)
    {
        var client = _client;
        if (client is not { IsConnected: true }) return;
        try
        {
            await client.SendNotifyAsync(kind, payload).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            Log.Debug($"terminal notify failed: {ex.GetType().Name}");
        }
    }

    private async Task SendShellNotifyAsync(JsonObject payload)
    {
        var client = _client;
        if (client is not { IsConnected: true }) return;
        try
        {
            await client.SendNotifyAsync("shell_state", payload).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            Log.Debug($"shell notify failed: {ex.GetType().Name}");
        }
    }

    private void OnTerminalVersionsChanged()
    {
        RaiseStateChanged();
        _ = SendStateNotifyAsync();
    }

    private void OnBrowserStateChanged()
    {
        var payload = J.Obj(("browser", Browser.BrowserStateJson()));
        var client = _client;
        if (client is { IsConnected: true }) _ = client.SendNotifyAsync("browser_state", payload);
        RaiseStateChanged();
    }

    /// <summary>Notify the host that the node is about to go offline (best effort).</summary>
    public async Task GoingOfflineAsync(string reason, int waitMs = 250)
    {
        var client = _client;
        if (client == null) return;
        try
        {
            await client.GoingOfflineAsync(reason, waitMs).ConfigureAwait(false);
        }
        catch
        {
            // ignore
        }
    }

    // ------------------------------------------------------------ suspend / resume

    public async Task SuspendAsync()
    {
        Log.Info("system suspend: going offline and releasing resources");
        await GoingOfflineAsync("suspend", 300).ConfigureAwait(false);
        await DisposeClientAsync().ConfigureAwait(false);
        Shells.DisposeAll();
        TerminalSessions.Dispose();
        Transfers.Reset();
        Browser.TerminateManagedBrowser();
        Cache.Clear();
        SetTrayState(Credentials is { IsValid: true } ? TrayState.Disconnected : TrayState.Unregistered);
        RaiseStateChanged();
    }

    public void Resume()
    {
        NodeRunId = NewRunId();
        Transfers.Reset();
        Log.Info($"system resume: new run_id={NodeRunId}");
        if (Credentials is { IsValid: true }) StartClientLoop();
        RaiseStateChanged();
    }

    // ------------------------------------------------------------ state / shutdown

    private void SetTrayState(TrayState state)
    {
        if (_trayState == state) return;
        _trayState = state;
        try
        {
            TrayStateChanged?.Invoke(state);
        }
        catch (Exception ex)
        {
            Log.Exception("tray state handler", ex);
        }
    }

    public void RaiseStateChanged()
    {
        SetTrayState(ComputeTrayState());
        try
        {
            StateChanged?.Invoke();
        }
        catch (Exception ex)
        {
            Log.Exception("state changed handler", ex);
        }
    }

    public async Task ShutdownAsync(string reason)
    {
        if (_shuttingDown) return;
        _shuttingDown = true;
        Log.Info($"shutdown reason={reason}");
        try
        {
            await GoingOfflineAsync(reason, 250).ConfigureAwait(false);
        }
        catch
        {
            // ignore
        }
        await DisposeClientAsync().ConfigureAwait(false);
        try
        {
            _lifetime.Cancel();
        }
        catch
        {
            // ignore
        }
        try
        {
            Shells.Dispose();
        }
        catch (Exception ex)
        {
            Log.Exception("shell pool dispose", ex);
        }
        try
        {
            TerminalSessions.Dispose();
        }
        catch (Exception ex)
        {
            Log.Exception("terminal pool dispose", ex);
        }
        try
        {
            Transfers.Dispose();
        }
        catch (Exception ex)
        {
            Log.Exception("transfer pool dispose", ex);
        }
        try
        {
            Browser.Dispose();
        }
        catch (Exception ex)
        {
            Log.Exception("browser pool dispose", ex);
        }
        try
        {
            Desktop.Dispose();
        }
        catch
        {
            // ignore
        }
        Cache.Clear();
        try
        {
            Job.Dispose();
        }
        catch
        {
            // ignore
        }
    }

    public async ValueTask DisposeAsync()
    {
        await ShutdownAsync("app_exit").ConfigureAwait(false);
        _lifetime.Dispose();
    }

    // ------------------------------------------------------------ status snapshot

    public JsonObject BuildStatus(bool running)
    {
        var now = AppPaths.NowMs();
        var client = _client;
        var bridge = Bridge;
        var lastError = LastErrorCode == null
            ? null
            : J.Obj(("code", LastErrorCode), ("message", LastErrorMessage ?? ""), ("time_ms", LastErrorAtMs));
        var sessions = new HashSet<string>(StringComparer.Ordinal);
        foreach (var shell in Shells.Snapshot())
        {
            var session = Msg.Str(shell, "session_id");
            if (!string.IsNullOrEmpty(session)) sessions.Add(session);
        }
        return J.Obj(
            ("running", running),
            ("product", AppPaths.ProductName),
            ("version", AppPaths.AppVersion),
            ("pid", running ? Environment.ProcessId : null),
            ("session_id", ProcessSessionId()),
            ("user", Environment.UserName),
            ("computer", AppPaths.MachineName),
            ("elevated", AppPaths.IsElevated),
            ("node_id", Credentials?.NodeId ?? ""),
            ("node_run_id", running ? NodeRunId : ""),
            ("paired", Credentials is { IsValid: true }),
            ("instance_id", Credentials?.InstanceId ?? ""),
            ("dsh_url", Settings.DshUrl),
            ("name", Settings.NodeName),
            ("connection", running ? ConnectionStateText() : "offline"),
            ("reconnects", client?.ReconnectAttempts ?? 0),
            ("connected_since_ms", client is { IsConnected: true } ? client.ConnectedSinceMs : 0),
            ("last_error", lastError),
            ("tray_state", TrayKeyFor(_trayState)),
            ("tray_label", TrayLabelFor(_trayState)),
            ("autostart", Settings.Autostart),
            ("bridge", J.Obj(
                ("port", bridge.Port > 0 ? bridge.Port : Settings.Bridge.Port),
                ("token_set", !string.IsNullOrEmpty(Settings.Bridge.Token)),
                ("extension_connected", bridge.ExtensionConnected),
                ("available", Browser.BridgeAvailable))),
            ("browser", Browser.Status()),
            ("terminal", Terminals.ActiveJson(_hostSupportsTerminalProfiles)),
            ("terminals", Terminals.ListJson()),
            ("features", FeaturesJson()),
            ("pools", J.Obj(
                ("shells", Shells.Count),
                ("shells_running", Shells.RunningCount),
                ("terminals", TerminalSessions.Count),
                ("terminals_running", TerminalSessions.RunningCount),
                ("sessions", J.Arr(sessions)),
                ("active_requests", client?.ActiveRequests.Count ?? 0),
                ("desktop_busy", Desktop.IsBusy))),
            ("desktop_lock", Desktop.LockState()),
            ("desktop", J.Obj(
                ("session_locked", Desktop.IsSessionLocked),
                ("session_id", ProcessSessionId()))),
            ("uptime_ms", running ? AppPaths.NowMs() - StartedAtMs : 0),
            ("log_dir", Log.LogDir),
            ("data_dir", AppPaths.DataDir),
            ("exe_path", AppPaths.AppExePath),
            ("pairing", Pairing),
            ("test_mode", TestMode));
    }

    private string ConnectionStateText()
    {
        var client = _client;
        if (client == null) return Credentials is { IsValid: true } ? "offline" : "unpaired";
        return client.State switch
        {
            ConnectionState.Connected => "connected",
            ConnectionState.Connecting => "connecting",
            _ => "offline",
        };
    }

    private static int ProcessSessionId()
    {
        try
        {
            return System.Diagnostics.Process.GetCurrentProcess().SessionId;
        }
        catch
        {
            return 0;
        }
    }

    /// <summary>Status snapshot when no instance is running (--status-json fallback).</summary>
    public static JsonObject OfflineStatus(NodeSettings settings, PairCredentials? credentials)
    {
        var bridgePort = settings.Bridge.Port;
        var terminalCatalog = new TerminalCatalog(settings);
        return J.Obj(
            ("running", false),
            ("product", AppPaths.ProductName),
            ("version", AppPaths.AppVersion),
            ("pid", null),
            ("session_id", ProcessSessionId()),
            ("user", Environment.UserName),
            ("computer", AppPaths.MachineName),
            ("elevated", AppPaths.IsElevated),
            ("node_id", credentials?.NodeId ?? ""),
            ("node_run_id", ""),
            ("paired", credentials is { IsValid: true }),
            ("instance_id", credentials?.InstanceId ?? ""),
            ("dsh_url", settings.DshUrl),
            ("name", settings.NodeName),
            ("connection", "offline"),
            ("reconnects", 0),
            ("connected_since_ms", 0),
            ("last_error", null),
            ("tray_state", credentials is { IsValid: true } ? "disconnected" : "unregistered"),
            ("tray_label", credentials is { IsValid: true } ? "未连接" : "未注册"),
            ("autostart", settings.Autostart),
            ("bridge", J.Obj(
                ("port", bridgePort),
                ("token_set", !string.IsNullOrEmpty(settings.Bridge.Token)),
                ("extension_connected", false),
                ("available", false))),
            ("browser", J.Obj(
                ("extension_connected", false),
                ("browsers", new JsonArray()),
                ("bridge_port", bridgePort),
                ("browser_mode", settings.BrowserMode))),
            ("terminal", terminalCatalog.ActiveJson(true)),
            ("terminals", terminalCatalog.ListJson()),
            ("features", J.Arr("terminal.profiles.v1")),
            ("pools", J.Obj(
                ("shells", 0), ("shells_running", 0), ("sessions", new JsonArray()),
                ("active_requests", 0), ("desktop_busy", false))),
            ("desktop_lock", J.Obj(("held", false))),
            ("desktop", J.Obj(("session_locked", false), ("session_id", ProcessSessionId()))),
            ("uptime_ms", 0),
            ("log_dir", Log.LogDir),
            ("data_dir", AppPaths.DataDir),
            ("exe_path", AppPaths.AppExePath),
            ("pairing", false),
            ("test_mode", false),
            ("offline_snapshot", true));
    }
}

internal static class JsonObjectExtensions
{
    public static JsonObject Also(this JsonObject target, Action<JsonObject> action)
    {
        action(target);
        return target;
    }
}
