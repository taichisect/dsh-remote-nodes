using System.Collections.Concurrent;
using System.Net;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using DshRemoteNode.Net;

namespace DshRemoteNode.Browser;

public sealed class BrowserTabInfo
{
    public long TabId { get; init; }
    public string Title { get; set; } = "";
    public string Url { get; set; } = "";
    public bool Active { get; set; }
}

/// <summary>
/// Loopback WebSocket bridge the Chrome extension connects to
/// (ws://127.0.0.1:&lt;port&gt;/extension?token=...). Implements docs/protocol.md 7.
/// </summary>
public sealed class BrowserBridge : IAsyncDisposable
{
    private readonly string _token;
    private readonly object _gate = new();
    private HttpListener? _listener;
    private CancellationTokenSource? _cts;
    private Task? _acceptTask;
    private Task? _watchdogTask;
    private ExtensionConnection? _connection;
    private bool _disposed;

    public BrowserBridge(string token) => _token = token;

    public int Port { get; private set; }
    public string Host => "127.0.0.1";
    public string Token => _token;

    public event Action? StateChanged;
    public event Action<string, JsonObject?>? BrowserEvent;

    public bool ExtensionConnected
    {
        get
        {
            lock (_gate) return _connection != null;
        }
    }

    public string? ExtensionBrowserId
    {
        get
        {
            lock (_gate) return _connection?.BrowserId;
        }
    }

    public string? ExtensionBrowserName
    {
        get
        {
            lock (_gate) return _connection?.BrowserName;
        }
    }

    public string? ExtensionBrowserVersion
    {
        get
        {
            lock (_gate) return _connection?.BrowserVersion;
        }
    }

    public string? ExtensionVersion
    {
        get
        {
            lock (_gate) return _connection?.ExtensionVersion;
        }
    }

    public List<BrowserTabInfo> CurrentTabs
    {
        get
        {
            lock (_gate) return _connection?.Tabs.Values.Select(CloneTab).ToList() ?? new List<BrowserTabInfo>();
        }
    }

    private static BrowserTabInfo CloneTab(BrowserTabInfo t) => new()
    {
        TabId = t.TabId,
        Title = t.Title,
        Url = t.Url,
        Active = t.Active,
    };

    public async Task StartAsync(int preferredPort, CancellationToken ct = default)
    {
        Exception? last = null;
        for (var offset = 0; offset <= 10; offset++)
        {
            var port = preferredPort + offset;
            if (port is < 1024 or > 65535) continue;
            var listener = new HttpListener();
            listener.Prefixes.Add($"http://{Host}:{port}/");
            try
            {
                listener.Start();
                _listener = listener;
                Port = port;
                break;
            }
            catch (Exception ex)
            {
                last = ex;
                try
                {
                    listener.Close();
                }
                catch
                {
                    // ignore
                }
            }
        }
        if (_listener == null)
            throw new OpException("browser_unavailable",
                $"browser bridge could not bind on 127.0.0.1:{preferredPort}: {last?.Message}");

        _cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        _acceptTask = Task.Run(() => AcceptLoopAsync(_cts.Token));
        _watchdogTask = Task.Run(() => WatchdogAsync(_cts.Token));
        Log.Info($"browser bridge listening on 127.0.0.1:{Port}");
    }

    private async Task AcceptLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            HttpListenerContext context;
            try
            {
                var listener = _listener;
                if (listener == null) break;
                context = await listener.GetContextAsync().ConfigureAwait(false);
            }
            catch (Exception) when (ct.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                Log.Exception("bridge accept", ex);
                await Task.Delay(200, ct).ConfigureAwait(false);
                continue;
            }
            _ = Task.Run(() => HandleContextAsync(context, ct), CancellationToken.None);
        }
    }

    private async Task HandleContextAsync(HttpListenerContext context, CancellationToken ct)
    {
        try
        {
            var request = context.Request;
            if (!string.Equals(request.Url?.AbsolutePath, "/extension", StringComparison.Ordinal))
            {
                Reject(context, 404, "not found");
                return;
            }
            var token = request.QueryString["token"] ?? "";
            if (!TokenMatches(token))
            {
                Reject(context, 403, "invalid bridge token");
                Log.Warn("bridge rejected extension connection: bad token");
                return;
            }
            if (!request.IsWebSocketRequest)
            {
                Reject(context, 400, "websocket upgrade required");
                return;
            }
            lock (_gate)
            {
                if (_connection != null)
                {
                    Reject(context, 409, "an extension is already connected");
                    return;
                }
            }
            var wsContext = await context.AcceptWebSocketAsync(null).ConfigureAwait(false);
            await RunExtensionAsync(wsContext.WebSocket, ct).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            Log.Exception("bridge connection", ex);
            try
            {
                Reject(context, 500, "internal error");
            }
            catch
            {
                // ignore
            }
        }
    }

    private static void Reject(HttpListenerContext context, int status, string message)
    {
        try
        {
            context.Response.StatusCode = status;
            var bytes = Encoding.UTF8.GetBytes(message);
            context.Response.ContentType = "text/plain; charset=utf-8";
            context.Response.ContentLength64 = bytes.Length;
            context.Response.OutputStream.Write(bytes, 0, bytes.Length);
            context.Response.OutputStream.Close();
        }
        catch
        {
            // ignore
        }
    }

    private bool TokenMatches(string candidate)
    {
        if (string.IsNullOrEmpty(candidate) || string.IsNullOrEmpty(_token)) return false;
        var a = Encoding.UTF8.GetBytes(candidate);
        var b = Encoding.UTF8.GetBytes(_token);
        return a.Length == b.Length && CryptographicOperations.FixedTimeEquals(a, b);
    }

    private async Task RunExtensionAsync(WebSocket ws, CancellationToken ct)
    {
        var connection = new ExtensionConnection(ws);
        try
        {
            // First frame must be register, within 10 s.
            var first = await ReceiveTextAsync(ws, TimeSpan.FromSeconds(10), ct).ConfigureAwait(false);
            if (first == null || !Msg.IsType(first, "register"))
            {
                await CloseSocketAsync(ws, 1008, "register expected").ConfigureAwait(false);
                return;
            }
            connection.ApplyRegister(first);
            lock (_gate) _connection = connection;
            Log.Info($"extension connected browser={connection.BrowserName} version={connection.BrowserVersion} tabs={connection.Tabs.Count}");
            var ok = Msg.Envelope("register_ok");
            ok["heartbeat_ms"] = 20000;
            await connection.SendAsync(ok, ct).ConfigureAwait(false);
            RaiseStateChanged();

            while (!ct.IsCancellationRequested && ws.State == WebSocketState.Open)
            {
                JsonNode? message;
                try
                {
                    message = await ReceiveTextAsync(ws, TimeSpan.FromSeconds(60), ct).ConfigureAwait(false);
                }
                catch (TimeoutException)
                {
                    Log.Warn("extension bridge heartbeat timeout");
                    break;
                }
                if (message == null) break;
                connection.LastInboundMs = AppPaths.NowMs();
                HandleExtensionMessage(connection, message);
            }
        }
        catch (Exception ex)
        {
            Log.Exception("extension session", ex);
        }
        finally
        {
            lock (_gate)
            {
                if (ReferenceEquals(_connection, connection)) _connection = null;
            }
            connection.FailPending("extension disconnected");
            try
            {
                await CloseSocketAsync(ws, 1000, "bye").ConfigureAwait(false);
            }
            catch
            {
                // ignore
            }
            Log.Info("extension disconnected");
            RaiseStateChanged();
        }
    }

    private void RaiseStateChanged()
    {
        try
        {
            StateChanged?.Invoke();
        }
        catch (Exception ex)
        {
            Log.Exception("bridge state handler", ex);
        }
    }

    private void HandleExtensionMessage(ExtensionConnection connection, JsonNode message)
    {
        var type = Msg.Str(message, "type") ?? "";
        switch (type)
        {
            case "command_result":
            {
                var commandId = Msg.Str(message, "command_id") ?? "";
                connection.Complete(commandId, message);
                break;
            }
            case "browser_event":
            {
                var eventName = Msg.Str(message, "event") ?? Msg.Str(message, "kind") ?? "";
                var tabNode = Msg.Obj(message, "tab") ?? message;
                var tabId = Msg.Long(tabNode, "tab_id", Msg.Long(message, "tab_id", -1));
                switch (eventName)
                {
                    case "tab_created":
                    case "tab_updated":
                        if (tabId >= 0)
                        {
                            connection.UpsertTab(new BrowserTabInfo
                            {
                                TabId = tabId,
                                Title = Msg.Str(tabNode, "title") ?? "",
                                Url = Msg.Str(tabNode, "url") ?? "",
                                Active = Msg.Bool(tabNode, "active", false),
                            });
                        }
                        break;
                    case "tab_removed":
                        connection.RemoveTab(tabId);
                        break;
                    case "browser_closing":
                        break;
                }
                try
                {
                    BrowserEvent?.Invoke(eventName, tabId >= 0
                        ? J.Obj(("tab_id", tabId), ("title", Msg.Str(tabNode, "title") ?? ""), ("url", Msg.Str(tabNode, "url") ?? ""))
                        : null);
                }
                catch (Exception ex)
                {
                    Log.Exception("browser event handler", ex);
                }
                break;
            }
            case "ping":
            {
                var pong = Msg.Envelope("pong");
                var nonce = Msg.Str(message, "nonce");
                if (nonce != null) pong["nonce"] = nonce;
                _ = connection.SendAsync(pong, CancellationToken.None);
                break;
            }
            case "pong":
                break;
            default:
                break;
        }
    }

    private async Task WatchdogAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(20000, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            ExtensionConnection? connection;
            lock (_gate) connection = _connection;
            if (connection == null) continue;
            var silentMs = AppPaths.NowMs() - connection.LastInboundMs;
            if (silentMs > 60000)
            {
                Log.Warn("extension bridge silent for 60s, dropping connection");
                connection.Abort();
                continue;
            }
            var ping = Msg.Envelope("ping");
            ping["nonce"] = AppPaths.NowMs().ToString();
            _ = connection.SendAsync(ping, CancellationToken.None);
        }
    }

    private static async Task<JsonNode?> ReceiveTextAsync(WebSocket ws, TimeSpan timeout, CancellationToken ct)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);
        var buffer = new byte[16 * 1024];
        using var ms = new MemoryStream();
        try
        {
            while (true)
            {
                var result = await ws.ReceiveAsync(new ArraySegment<byte>(buffer), cts.Token).ConfigureAwait(false);
                if (result.MessageType == WebSocketMessageType.Close)
                    return null;
                if (result.MessageType == WebSocketMessageType.Binary)
                {
                    if (result.EndOfMessage)
                    {
                        ms.SetLength(0);
                        continue;
                    }
                    continue;
                }
                ms.Write(buffer, 0, result.Count);
                if (ms.Length > 2 * 1024 * 1024)
                    throw new InvalidOperationException("inbound message too large");
                if (result.EndOfMessage) break;
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new TimeoutException("bridge receive timeout");
        }
        if (ms.Length == 0) return null;
        try
        {
            return JsonNode.Parse(Encoding.UTF8.GetString(ms.ToArray()));
        }
        catch
        {
            return null;
        }
    }

    private static async Task CloseSocketAsync(WebSocket ws, int code, string reason)
    {
        try
        {
            if (ws.State is WebSocketState.Open or WebSocketState.CloseReceived)
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                await ws.CloseOutputAsync((WebSocketCloseStatus)code, reason, cts.Token).ConfigureAwait(false);
            }
        }
        catch
        {
            // ignore
        }
        try
        {
            ws.Dispose();
        }
        catch
        {
            // ignore
        }
    }

    // ------------------------------------------------------------- commands

    public async Task<JsonObject> CommandAsync(string op, JsonObject parameters, int timeoutMs = 30000,
        CancellationToken ct = default)
    {
        ExtensionConnection? connection;
        lock (_gate) connection = _connection;
        if (connection == null) throw new OpException("extension_unavailable", "no Chrome extension is connected");
        var commandId = "cmd_" + Guid.NewGuid().ToString("n");
        var tcs = new TaskCompletionSource<JsonObject>(TaskCreationOptions.RunContinuationsAsynchronously);
        connection.Pending[commandId] = tcs;
        try
        {
            var envelope = Msg.Envelope("command");
            envelope["command_id"] = commandId;
            envelope["op"] = op;
            envelope["params"] = parameters.DeepClone();
            await connection.SendAsync(envelope, ct).ConfigureAwait(false);
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(timeoutMs);
            using var reg = timeoutCts.Token.Register(() => tcs.TrySetException(
                new OpException("timeout", $"extension command '{op}' timed out")));
            return await tcs.Task.ConfigureAwait(false);
        }
        finally
        {
            connection.Pending.TryRemove(commandId, out _);
        }
    }

    public JsonObject StatusSnapshot()
    {
        lock (_gate)
        {
            var connected = _connection != null;
            var browsers = new JsonArray();
            if (_connection != null)
            {
                var tabs = new JsonArray();
                foreach (var tab in _connection.Tabs.Values.OrderBy(t => t.TabId))
                {
                    tabs.Add(J.Obj(
                        ("tab_id", tab.TabId),
                        ("title", tab.Title),
                        ("url", tab.Url),
                        ("active", tab.Active)));
                }
                browsers.Add(J.Obj(
                    ("browser_id", _connection.BrowserId),
                    ("name", _connection.BrowserName),
                    ("version", _connection.BrowserVersion),
                    ("tabs", tabs)));
            }
            return J.Obj(("extension_connected", connected), ("browsers", browsers));
        }
    }

    public void TabOpened(long tabId, string url, string title)
    {
        lock (_gate)
        {
            _connection?.UpsertTab(new BrowserTabInfo { TabId = tabId, Url = url, Title = title, Active = true });
        }
    }

    public void TabClosed(long tabId)
    {
        lock (_gate) _connection?.RemoveTab(tabId);
    }

    public bool HasTab(long tabId)
    {
        lock (_gate) return _connection != null && _connection.Tabs.ContainsKey(tabId);
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed) return;
        _disposed = true;
        try
        {
            _cts?.Cancel();
        }
        catch
        {
            // ignore
        }
        ExtensionConnection? connection;
        lock (_gate)
        {
            connection = _connection;
            _connection = null;
        }
        connection?.Abort();
        try
        {
            if (_acceptTask != null) await Task.WhenAny(_acceptTask, Task.Delay(1000)).ConfigureAwait(false);
        }
        catch
        {
            // ignore
        }
        try
        {
            _listener?.Stop();
            _listener?.Close();
        }
        catch
        {
            // ignore
        }
        _listener = null;
        _cts?.Dispose();
        _ = _watchdogTask;
    }

    // ------------------------------------------------------------- connection

    private sealed class ExtensionConnection
    {
        private readonly WebSocket _ws;
        private readonly SemaphoreSlim _sendLock = new(1, 1);

        public ExtensionConnection(WebSocket ws) => _ws = ws;

        public string BrowserId { get; private set; } = "";
        public string BrowserName { get; private set; } = "Chrome";
        public string BrowserVersion { get; private set; } = "";
        public string ExtensionVersion { get; private set; } = "";
        public long LastInboundMs { get; set; } = AppPaths.NowMs();
        public ConcurrentDictionary<long, BrowserTabInfo> Tabs { get; } = new();
        public ConcurrentDictionary<string, TaskCompletionSource<JsonObject>> Pending { get; } = new();

        public void ApplyRegister(JsonNode register)
        {
            BrowserId = Msg.Str(register, "browser_id") ?? "";
            BrowserName = Msg.Str(register, "browser_name") ?? "Chrome";
            BrowserVersion = Msg.Str(register, "browser_version") ?? "";
            ExtensionVersion = Msg.Str(register, "extension_version") ?? "";
            Tabs.Clear();
            if (Msg.Arr(register, "tabs") is { } tabs)
            {
                foreach (var item in tabs)
                {
                    var id = Msg.Long(item, "tab_id", -1);
                    if (id < 0) continue;
                    Tabs[id] = new BrowserTabInfo
                    {
                        TabId = id,
                        Title = Msg.Str(item, "title") ?? "",
                        Url = Msg.Str(item, "url") ?? "",
                        Active = Msg.Bool(item, "active", false),
                    };
                }
            }
        }

        public void UpsertTab(BrowserTabInfo tab)
        {
            Tabs.AddOrUpdate(tab.TabId, tab, (_, old) =>
            {
                old.Title = tab.Title;
                old.Url = tab.Url;
                old.Active = tab.Active;
                return old;
            });
        }

        public void RemoveTab(long tabId)
        {
            if (tabId >= 0) Tabs.TryRemove(tabId, out _);
        }

        public async Task SendAsync(JsonNode message, CancellationToken ct)
        {
            var bytes = Encoding.UTF8.GetBytes(message.ToJsonString());
            await _sendLock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                await _ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, ct)
                    .ConfigureAwait(false);
            }
            finally
            {
                _sendLock.Release();
            }
        }

        public void Complete(string commandId, JsonNode message)
        {
            if (!Pending.TryRemove(commandId, out var tcs)) return;
            var ok = Msg.Bool(message, "ok", false);
            if (ok)
            {
                var result = Msg.Obj(message, "result") ?? new JsonObject();
                tcs.TrySetResult(result.DeepClone().AsObject());
            }
            else
            {
                var error = Msg.Obj(message, "error");
                var code = Msg.Str(error, "code") ?? "internal";
                var msg = Msg.Str(error, "message") ?? "extension command failed";
                tcs.TrySetException(new OpException(code, msg));
            }
        }

        public void FailPending(string reason)
        {
            foreach (var key in Pending.Keys.ToList())
            {
                if (Pending.TryRemove(key, out var tcs))
                    tcs.TrySetException(new OpException("extension_unavailable", reason));
            }
        }

        public void Abort()
        {
            try
            {
                _ws.Abort();
            }
            catch
            {
                // ignore
            }
            FailPending("extension disconnected");
        }
    }
}
