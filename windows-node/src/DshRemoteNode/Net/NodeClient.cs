using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;

namespace DshRemoteNode.Net;

public enum ConnectionState
{
    Disconnected,
    Connecting,
    Connected,
}

public enum HelloOkAction
{
    Continue,
    ReconnectNow,
    Stop,
}

public enum HelloErrorAction
{
    Disconnect,
    Stop,
}

/// <summary>Callbacks the node controller provides to the protocol client.</summary>
public sealed class NodeClientCallbacks
{
    public required Func<JsonObject> BuildHello { get; init; }
    public required Func<JsonObject, Task<HelloOkAction>> HelloOkAsync { get; init; }
    public required Func<string, string, HelloErrorAction> HelloError { get; init; }
    public required Func<string, string, string, JsonObject, CancellationToken, Task<JsonObject>> HandleRequestAsync { get; init; }
    public Action<JsonObject>? HostState { get; init; }
    public Action<ConnectionState, string?>? StateChanged { get; init; }
    public Func<int?, string?, bool>? ShouldExitOnDisconnect { get; init; }

    /// <summary>Builds the channel URL; re-evaluated on every connection attempt.</summary>
    public required Func<string> ChannelUrl { get; init; }
}

public sealed record ActiveRequestInfo(string RequestId, string Op, string SessionId, long StartedAtMs);

/// <summary>
/// Outbound WebSocket protocol client: hello/pair, request dispatch, probe replay,
/// heartbeat, reconnect backoff (docs/protocol.md 2, 3, 3.5, 3.7).
/// </summary>
public sealed class NodeClient : IAsyncDisposable
{
    private static readonly int[] BackoffMs = { 1000, 2000, 5000, 10000, 30000 };

    /// <summary>Host-side inbound frame cap (docs/protocol.md 2).</summary>
    private const int MaxFrameBytes = 1024 * 1024;

    /// <summary>
    /// Probe batches stay clearly below the frame cap so the envelope keys and JSON
    /// escaping never push a complete probe_result frame over 1 MiB.
    /// </summary>
    private const int ProbeBatchBytes = 512 * 1024;

    private readonly NodeClientCallbacks _callbacks;
    private readonly ResultCache _cache;
    private readonly bool _insecureTls;
    private readonly SemaphoreSlim _sendLock = new(1, 1);
    private ClientWebSocket? _socket;
    private CancellationTokenSource? _watchdogCts;
    private readonly ConcurrentDictionary<string, CancellationTokenSource> _activeRequests = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, ActiveRequestInfo> _activeInfos = new(StringComparer.Ordinal);
    private long _lastInboundMs;
    private bool _exitRequested;
    private bool _forceReconnect;
    private int _reconnectAttempts;
    private int _reconnectSuccesses;

    public NodeClient(NodeClientCallbacks callbacks, ResultCache cache, bool insecureTls)
    {
        _callbacks = callbacks;
        _cache = cache;
        _insecureTls = insecureTls;
    }

    public ConnectionState State { get; private set; } = ConnectionState.Disconnected;
    public string? LastErrorCode { get; private set; }
    public string? LastErrorMessage { get; private set; }
    public long LastErrorAtMs { get; private set; }
    public string? HostInstanceId { get; private set; }
    public long ConnectedSinceMs { get; private set; }
    public int ReconnectAttempts => _reconnectAttempts;
    public int ReconnectSuccesses => _reconnectSuccesses;
    public bool IsConnected => State == ConnectionState.Connected;

    public IReadOnlyCollection<ActiveRequestInfo> ActiveRequests => _activeInfos.Values.ToList();

    private void SetState(ConnectionState state, string? errorCode = null, string? errorMessage = null)
    {
        State = state;
        if (errorCode != null)
        {
            LastErrorCode = errorCode;
            LastErrorMessage = errorMessage;
            LastErrorAtMs = AppPaths.NowMs();
        }
        try
        {
            _callbacks.StateChanged?.Invoke(state, errorCode);
        }
        catch (Exception ex)
        {
            Log.Exception("state changed callback", ex);
        }
    }

    /// <summary>Signal the connection loop to reconnect immediately.</summary>
    public void ForceReconnect()
    {
        _forceReconnect = true;
        try
        {
            _socket?.Abort();
        }
        catch
        {
            // ignore
        }
    }

    public async Task RunAsync(CancellationToken ct)
    {
        var backoffIndex = 0;
        while (!ct.IsCancellationRequested && !_exitRequested)
        {
            var url = "";
            try
            {
                url = _callbacks.ChannelUrl();
            }
            catch (Exception ex)
            {
                Log.Warn($"channel url invalid: {ex.Message}");
                url = "";
            }
            if (string.IsNullOrEmpty(url))
            {
                SetState(ConnectionState.Disconnected, "unpaired", "no server URL configured");
                try
                {
                    await Task.Delay(BackoffMs[^1], ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                continue;
            }

            SetState(ConnectionState.Connecting);
            _forceReconnect = false;
            _reconnectAttempts++;
            AttemptResult attempt;
            try
            {
                attempt = await ConnectOnceAsync(url, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (Exception ex)
            {
                Log.Exception("connection attempt", ex);
                attempt = AttemptResult.Network("unexpected error");
            }

            if (ct.IsCancellationRequested || _exitRequested || attempt.Kind == AttemptKind.Stop) break;

            if (_forceReconnect)
            {
                // An explicit reconnect request aborted the previous socket; retry
                // immediately instead of walking the backoff ladder.
                _forceReconnect = false;
                backoffIndex = 0;
            }

            if (attempt.Kind == AttemptKind.HelloError)
            {
                SetState(ConnectionState.Disconnected, attempt.ErrorCode, attempt.ErrorMessage);
                var action = HelloErrorAction.Disconnect;
                try
                {
                    action = _callbacks.HelloError(attempt.ErrorCode ?? "internal", attempt.ErrorMessage ?? "");
                }
                catch (Exception ex)
                {
                    Log.Exception("hello error callback", ex);
                }
                Log.Warn($"hello_error code={attempt.ErrorCode}");
                if (action == HelloErrorAction.Stop) break;
            }
            else if (attempt.Kind == AttemptKind.PairSuccess)
            {
                // Pairing persisted; loop immediately with register mode.
                Log.Info("pairing succeeded; reconnecting with stored credentials");
                if (attempt.ExitAfter)
                {
                    _exitRequested = true;
                    break;
                }
                backoffIndex = 0;
                continue;
            }
            else
            {
                SetState(ConnectionState.Disconnected);
                if (attempt.Kind == AttemptKind.TestDone) break;
                if (attempt.Kind == AttemptKind.DisconnectRequested) break;
            }

            var delay = BackoffMs[Math.Min(backoffIndex, BackoffMs.Length - 1)];
            backoffIndex++;
            Log.Info($"reconnect in {delay}ms");
            try
            {
                await Task.Delay(delay, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
        SetState(ConnectionState.Disconnected);
    }

    private enum AttemptKind
    {
        Network,
        HelloError,
        PairSuccess,
        TestDone,
        DisconnectRequested,
        Stop,
    }

    private sealed record AttemptResult(AttemptKind Kind, string? ErrorCode = null, string? ErrorMessage = null,
        bool ExitAfter = false)
    {
        public static AttemptResult Network(string message) => new(AttemptKind.Network, "network_error", message);
    }

    private async Task<AttemptResult> ConnectOnceAsync(string url, CancellationToken ct)
    {
        using var ws = new ClientWebSocket();
        ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
        if (_insecureTls)
            ws.Options.RemoteCertificateValidationCallback = (_, _, _, _) => true;
        try
        {
            using var connectCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            connectCts.CancelAfter(TimeSpan.FromSeconds(15));
            await ws.ConnectAsync(new Uri(url), connectCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return AttemptResult.Network("connect timeout");
        }
        catch (Exception ex)
        {
            return AttemptResult.Network(ex.Message);
        }

        _socket = ws;
        _lastInboundMs = AppPaths.NowMs();
        using var watchdogCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        _watchdogCts = watchdogCts;
        var pingTask = Task.Run(() => PingLoopAsync(ws, watchdogCts.Token), CancellationToken.None);

        try
        {
            // Hello must be the first frame.
            var hello = _callbacks.BuildHello();
            var pairMode = Msg.Str(hello, "mode") == "pair";
            if (!await SendRawAsync(ws, hello, ct).ConfigureAwait(false))
                return AttemptResult.Network("failed to send hello");

            var helloReply = await ReceiveWithTimeoutAsync(ws, 10000, ct).ConfigureAwait(false);
            if (helloReply.Node == null)
                return AttemptResult.Network(helloReply.TimedOut ? "hello timeout" : "connection closed before hello reply");

            var type = Msg.Str(helloReply.Node, "type");
            if (type == "hello_error")
            {
                var code = Msg.Str(helloReply.Node, "code") ?? "internal";
                var message = Msg.Str(helloReply.Node, "message") ?? "";
                await CloseGracefullyAsync(ws, 1000, "hello error").ConfigureAwait(false);
                return new AttemptResult(AttemptKind.HelloError, code, message);
            }
            if (type != "hello_ok")
            {
                await CloseGracefullyAsync(ws, 1002, "bad hello reply").ConfigureAwait(false);
                return new AttemptResult(AttemptKind.HelloError, "bad_protocol", "unexpected first reply");
            }

            HostInstanceId = Msg.Str(helloReply.Node, "instance_id");
            var helloAction = HelloOkAction.Continue;
            try
            {
                helloAction = await _callbacks.HelloOkAsync(helloReply.Node as JsonObject ?? new JsonObject())
                    .ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                Log.Exception("hello ok callback", ex);
            }

            if (pairMode && helloAction == HelloOkAction.ReconnectNow)
            {
                _reconnectSuccesses++;
                await CloseGracefullyAsync(ws, 1000, "pair ok").ConfigureAwait(false);
                return new AttemptResult(AttemptKind.PairSuccess);
            }
            if (helloAction == HelloOkAction.Stop)
            {
                await CloseGracefullyAsync(ws, 1000, "bye").ConfigureAwait(false);
                return new AttemptResult(AttemptKind.Stop);
            }

            _reconnectSuccesses++;
            ConnectedSinceMs = AppPaths.NowMs();
            SetState(ConnectionState.Connected);
            Log.Info($"connected host_instance={HostInstanceId}");

            // Steady state: never cancel a pending ReceiveAsync on a timer. In .NET a
            // cancelled receive can abort the whole WebSocket, which used to drop a
            // healthy but idle connection after the first 5 s of silence. Liveness is
            // checked by an independent watchdog that aborts the socket only when the
            // connection is genuinely dead or a reconnect was requested.
            using (var steadyCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                var watchdogTask = Task.Run(() => WatchdogLoopAsync(ws, steadyCts.Token), CancellationToken.None);
                try
                {
                    while (!ct.IsCancellationRequested)
                    {
                        var received = await ReceiveMessageAsync(ws, ct).ConfigureAwait(false);
                        if (received.Node == null)
                        {
                            var description = received.CloseDescription ?? "";
                            if (string.Equals(description, "test-done", StringComparison.OrdinalIgnoreCase))
                            {
                                Log.Info("fake host finished tests; exiting");
                                return new AttemptResult(AttemptKind.TestDone);
                            }
                            var exit = false;
                            try
                            {
                                exit = _callbacks.ShouldExitOnDisconnect?.Invoke(received.CloseCode, description) ?? false;
                            }
                            catch (Exception ex)
                            {
                                Log.Exception("disconnect callback", ex);
                            }
                            if (exit) return new AttemptResult(AttemptKind.TestDone);
                            return AttemptResult.Network(description.Length > 0 ? description : "connection closed");
                        }

                        Volatile.Write(ref _lastInboundMs, AppPaths.NowMs());
                        HandleIncoming(ws, received.Node, ct);
                    }
                }
                finally
                {
                    steadyCts.Cancel();
                    try
                    {
                        await watchdogTask.ConfigureAwait(false);
                    }
                    catch
                    {
                        // watchdog shutdown races are expected
                    }
                }
            }
            return new AttemptResult(AttemptKind.Stop);
        }
        catch (OperationCanceledException)
        {
            return new AttemptResult(AttemptKind.Stop);
        }
        catch (Exception ex)
        {
            Log.Exception("connection run", ex);
            return AttemptResult.Network(ex.Message);
        }
        finally
        {
            _socket = null;
            try
            {
                watchdogCts.Cancel();
            }
            catch
            {
                // ignore
            }
            try
            {
                await Task.WhenAny(pingTask, Task.Delay(200)).ConfigureAwait(false);
            }
            catch
            {
                // ignore
            }
            SetState(ConnectionState.Disconnected);
        }
    }

    private void HandleIncoming(ClientWebSocket ws, JsonNode message, CancellationToken ct)
    {
        var type = Msg.Str(message, "type") ?? "";
        switch (type)
        {
            case "ping":
            {
                var pong = Msg.Envelope("pong");
                var nonce = Msg.Str(message, "nonce");
                if (nonce != null) pong["nonce"] = nonce;
                _ = SendAsync(pong);
                break;
            }
            case "pong":
                break;
            case "probe":
            {
                var ids = new List<string>();
                if (Msg.Arr(message, "request_ids") is { } arr)
                {
                    foreach (var item in arr)
                    {
                        var id = item is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
                        if (!string.IsNullOrEmpty(id)) ids.Add(id);
                    }
                }
                // Answer asynchronously so a slow send never stalls request intake.
                _ = SendProbeResultAsync(ws, ids);
                break;
            }
            case "request":
            {
                DispatchRequest(message, ct);
                break;
            }
            case "host_state":
            {
                try
                {
                    _callbacks.HostState?.Invoke(message as JsonObject ?? new JsonObject());
                }
                catch (Exception ex)
                {
                    Log.Exception("host state callback", ex);
                }
                break;
            }
            case "hello_ok":
            case "hello_error":
                // Duplicate handshake replies are ignored.
                break;
            default:
                break;
        }
    }

    private void DispatchRequest(JsonNode message, CancellationToken ct)
    {
        var requestId = Msg.Str(message, "request_id") ?? "";
        if (requestId.Length == 0) return;
        var sessionId = Msg.Str(message, "dsh_session_id") ?? "";
        var op = Msg.Str(message, "op") ?? "";
        var parameters = Msg.Obj(message, "params") ?? new JsonObject();

        // Replay protection: a known request id is answered from the cache and
        // is never executed a second time. A tombstone (bulk result or oversized
        // result) is still known, but its content is gone; it is not re-executed
        // and probe reports it as unknown.
        switch (_cache.Lookup(requestId, out var cached))
        {
            case ResultCache.LookupResult.Cached:
                Log.Debug($"request replay from cache id={requestId}");
                _ = SendResultAsync(requestId, cached!);
                return;
            case ResultCache.LookupResult.Tombstone:
                Log.Debug($"request replay answered as unknown tombstone id={requestId}");
                _ = SendResultAsync(requestId, Msg.Fail(
                    "unknown", "the result for this request is no longer retained; use a new request id"));
                return;
        }

        var isBulk = Msg.IsBulkOp(op);
        var requestCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        // Atomically claim the id: a duplicate delivery while the operation is
        // still running must never replace the active CTS or dispatch again.
        if (!_activeRequests.TryAdd(requestId, requestCts))
        {
            Log.Debug($"duplicate in-flight request ignored id={requestId}");
            requestCts.Dispose();
            return;
        }
        _activeInfos[requestId] = new ActiveRequestInfo(requestId, op, sessionId, AppPaths.NowMs());
        _ = Task.Run(
            () => RunRequestAsync(requestId, sessionId, op, parameters, isBulk, requestCts.Token),
            CancellationToken.None);
    }

    private async Task RunRequestAsync(string requestId, string sessionId, string op, JsonObject parameters,
        bool bulk, CancellationToken requestToken)
    {
        var payload = Msg.Fail("internal", "node failed to handle the operation");
        try
        {
            try
            {
                var result = await _callbacks.HandleRequestAsync(requestId, sessionId, op, parameters, requestToken)
                    .ConfigureAwait(false);
                payload = Msg.Ok(result);
            }
            catch (OpException ex)
            {
                payload = Msg.Fail(ex);
            }
            catch (OperationCanceledException)
            {
                payload = Msg.Fail("timeout", "operation was cancelled");
            }
            catch (Exception ex)
            {
                Log.Exception($"request handler {op}", ex);
                payload = Msg.Fail("internal", "node failed to handle the operation");
            }
            try
            {
                _cache.Add(requestId, payload, bulk);
            }
            catch (Exception ex)
            {
                Log.Exception("cache request result", ex);
            }
        }
        finally
        {
            // Cache the final result before dropping the in-flight marker so a
            // replay racing with completion sees either "active" or "cached".
            _activeRequests.TryRemove(requestId, out var removedCts);
            removedCts?.Dispose();
            _activeInfos.TryRemove(requestId, out _);
        }
        await SendResultAsync(requestId, payload).ConfigureAwait(false);
    }

    private async Task SendResultAsync(string requestId, JsonObject payload)
    {
        var envelope = BuildResultEnvelope(requestId, payload);
        var bytes = SerializeMessage(envelope);
        if (bytes.Length > MaxFrameBytes)
        {
            // A normal (non-bulk) result that cannot fit one channel frame is
            // replaced with a small, explicit error instead of aborting the
            // connection. The caller must narrow or re-request the data.
            Log.Warn($"result frame exceeds {MaxFrameBytes} bytes id={requestId} bytes={bytes.Length}");
            envelope = BuildResultEnvelope(requestId, Msg.Fail("payload_too_large",
                "the operation result exceeds the 1 MiB channel frame limit; request less data or split the read"));
            bytes = SerializeMessage(envelope);
        }
        await SendBytesAsync(bytes).ConfigureAwait(false);
    }

    private static JsonObject BuildResultEnvelope(string requestId, JsonObject payload)
    {
        var envelope = Msg.Envelope("result");
        envelope["request_id"] = requestId;
        foreach (var kv in payload.ToList())
        {
            if (kv.Key is "request_id" or "v" or "type") continue;
            envelope[kv.Key] = kv.Value?.DeepClone();
        }
        return envelope;
    }

    /// <summary>
    /// Split a probe answer into complete frames measured in actual UTF-8 JSON
    /// bytes and await every send. On a send failure the remaining ids stay
    /// unsettled so the host probes them again after reconnecting.
    /// </summary>
    private async Task SendProbeResultAsync(ClientWebSocket ws, List<string> requestIds)
    {
        var (results, unknown) = _cache.Probe(requestIds);
        var pending = new List<(bool IsResult, JsonNode? Node)>(results.Count + unknown.Count);
        foreach (var item in results) pending.Add((true, item));
        foreach (var item in unknown) pending.Add((false, item));
        if (pending.Count == 0) return;

        // Each id is classified exactly once by Probe: cached content here, else
        // the unknown list (tombstone or genuinely unknown).
        var resultBatch = new JsonArray();
        var unknownBatch = new JsonArray();
        var frames = 0;
        foreach (var item in pending)
        {
            AddProbeItem(resultBatch, unknownBatch, item);
            if (ProbeFrameBytes(resultBatch, unknownBatch) <= ProbeBatchBytes) continue;

            // Adding this item would exceed the batch budget: flush the previous
            // batch and start a new one with the item alone.
            RemoveProbeItem(resultBatch, unknownBatch, item);
            if ((resultBatch.Count > 0 || unknownBatch.Count > 0) &&
                !await TrySendProbeFrameAsync(ws, resultBatch, unknownBatch).ConfigureAwait(false))
                return;
            frames++;
            resultBatch = new JsonArray();
            unknownBatch = new JsonArray();
            AddProbeItem(resultBatch, unknownBatch, item);

            // Defensive only: cache budgets keep a single cached result well under
            // the frame cap. If it ever happens, settle the id as unknown rather
            // than closing the connection with an oversized frame.
            if (ProbeFrameBytes(resultBatch, unknownBatch) > MaxFrameBytes)
            {
                RemoveProbeItem(resultBatch, unknownBatch, item);
                if (item.IsResult && item.Node is JsonObject resultObj)
                {
                    var id = Msg.Str(resultObj, "request_id");
                    if (!string.IsNullOrEmpty(id)) unknownBatch.Add(id);
                }
                if (ProbeFrameBytes(resultBatch, unknownBatch) > MaxFrameBytes)
                {
                    Log.Warn($"probe frame still exceeds {MaxFrameBytes} bytes; leaving ids for the next probe");
                    unknownBatch.Clear();
                }
            }
        }
        if (resultBatch.Count > 0 || unknownBatch.Count > 0)
        {
            if (!await TrySendProbeFrameAsync(ws, resultBatch, unknownBatch).ConfigureAwait(false)) return;
            frames++;
        }
        Log.Debug($"probe ids={requestIds.Count} known={results.Count} unknown={unknown.Count} frames={frames}");
    }

    private static void AddProbeItem(JsonArray results, JsonArray unknown, (bool IsResult, JsonNode? Node) item)
    {
        if (item.IsResult) results.Add(item.Node?.DeepClone());
        else unknown.Add(item.Node?.DeepClone());
    }

    private static void RemoveProbeItem(JsonArray results, JsonArray unknown, (bool IsResult, JsonNode? Node) item)
    {
        var batch = item.IsResult ? results : unknown;
        if (batch.Count > 0) batch.RemoveAt(batch.Count - 1);
    }

    private static int ProbeFrameBytes(JsonArray results, JsonArray unknown)
    {
        var reply = Msg.Envelope("probe_result");
        reply["results"] = results.DeepClone();
        reply["unknown"] = unknown.DeepClone();
        return SerializeMessage(reply).Length;
    }

    private async Task<bool> TrySendProbeFrameAsync(ClientWebSocket ws, JsonArray results, JsonArray unknown)
    {
        var reply = Msg.Envelope("probe_result");
        reply["results"] = results.DeepClone();
        reply["unknown"] = unknown.DeepClone();
        if (ws.State != WebSocketState.Open) return false;
        try
        {
            return await SendRawAsync(ws, SerializeMessage(reply), CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            Log.Debug($"probe_result send failed: {ex.GetType().Name}");
            return false;
        }
    }

    public bool TryCancelRequest(string requestId)
    {
        if (!_activeRequests.TryGetValue(requestId, out var cts)) return false;
        cts.Cancel();
        return true;
    }

    /// <summary>Best-effort send; returns false when no connection is open.</summary>
    public async Task<bool> SendAsync(JsonObject message)
    {
        return await SendBytesAsync(SerializeMessage(message)).ConfigureAwait(false);
    }

    private async Task<bool> SendBytesAsync(byte[] bytes)
    {
        var ws = _socket;
        if (ws == null || ws.State != WebSocketState.Open) return false;
        try
        {
            return await SendRawAsync(ws, bytes, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            Log.Debug($"send failed: {ex.GetType().Name}");
            return false;
        }
    }

    private static byte[] SerializeMessage(JsonNode message) =>
        Encoding.UTF8.GetBytes(message.ToJsonString());

    private Task<bool> SendRawAsync(ClientWebSocket ws, JsonNode message, CancellationToken ct) =>
        SendRawAsync(ws, SerializeMessage(message), ct);

    private async Task<bool> SendRawAsync(ClientWebSocket ws, byte[] bytes, CancellationToken ct)
    {
        await _sendLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, ct)
                .ConfigureAwait(false);
            return true;
        }
        catch (Exception) when (ct.IsCancellationRequested)
        {
            return false;
        }
        finally
        {
            _sendLock.Release();
        }
    }

    public async Task SendNotifyAsync(string kind, JsonObject? extra = null)
    {
        var notify = Msg.Envelope("notify");
        notify["kind"] = kind;
        if (extra != null)
        {
            foreach (var kv in extra.ToList())
            {
                if (kv.Key is "v" or "type" or "kind") continue;
                notify[kv.Key] = kv.Value?.DeepClone();
            }
        }
        await SendAsync(notify).ConfigureAwait(false);
    }

    /// <summary>Send node.going_offline before a planned disconnect (best effort, max wait).</summary>
    public async Task GoingOfflineAsync(string reason, int waitMs = 250)
    {
        var notify = Msg.Envelope("notify");
        notify["kind"] = "going_offline";
        notify["reason"] = reason;
        var sendTask = SendAsync(notify);
        await Task.WhenAny(sendTask, Task.Delay(waitMs)).ConfigureAwait(false);
    }

    private sealed record ReceiveResult(JsonNode? Node, bool TimedOut, string? CloseDescription, int? CloseCode);

    /// <summary>Receive one complete text message without any per-message timeout.</summary>
    private async Task<ReceiveResult> ReceiveMessageAsync(ClientWebSocket ws, CancellationToken ct)
    {
        var buffer = new byte[32 * 1024];
        using var ms = new MemoryStream();
        try
        {
            while (true)
            {
                var result = await ws.ReceiveAsync(new ArraySegment<byte>(buffer), ct).ConfigureAwait(false);
                if (result.MessageType == WebSocketMessageType.Close)
                {
                    if (ws.CloseStatusDescription != null)
                        return new ReceiveResult(null, false, ws.CloseStatusDescription, (int?)ws.CloseStatus);
                    return new ReceiveResult(null, false, "", null);
                }
                if (result.MessageType == WebSocketMessageType.Binary)
                {
                    if (result.EndOfMessage) ms.SetLength(0);
                    continue;
                }
                ms.Write(buffer, 0, result.Count);
                if (ms.Length > 1024 * 1024)
                {
                    try
                    {
                        ws.Abort();
                    }
                    catch
                    {
                        // ignore
                    }
                    return new ReceiveResult(null, false, "frame too large", null);
                }
                if (!result.EndOfMessage) continue;
                break;
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return new ReceiveResult(null, false, "receive cancelled", null);
        }
        catch (WebSocketException ex)
        {
            return new ReceiveResult(null, false, ex.Message, null);
        }
        catch (Exception ex)
        {
            return new ReceiveResult(null, false, ex.Message, null);
        }
        if (ms.Length == 0) return new ReceiveResult(null, false, "", null);
        try
        {
            var node = JsonNode.Parse(Encoding.UTF8.GetString(ms.ToArray()));
            return new ReceiveResult(node, false, null, null);
        }
        catch
        {
            return new ReceiveResult(null, false, "invalid JSON", null);
        }
    }

    /// <summary>Independent liveness check for an authenticated connection.</summary>
    private async Task WatchdogLoopAsync(ClientWebSocket ws, CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested && ws.State == WebSocketState.Open)
            {
                await Task.Delay(5000, ct).ConfigureAwait(false);
                if (ct.IsCancellationRequested || ws.State != WebSocketState.Open) break;
                if (_forceReconnect)
                {
                    Log.Debug("watchdog: reconnect requested; aborting socket");
                    try
                    {
                        ws.Abort();
                    }
                    catch
                    {
                        // ignore
                    }
                    break;
                }
                if (AppPaths.NowMs() - Volatile.Read(ref _lastInboundMs) > 60000)
                {
                    Log.Warn("no traffic for 60s; dropping connection");
                    try
                    {
                        ws.Abort();
                    }
                    catch
                    {
                        // ignore
                    }
                    break;
                }
            }
        }
        catch (OperationCanceledException)
        {
            // normal shutdown
        }
        catch (Exception ex)
        {
            Log.Exception("watchdog", ex);
        }
    }

    private async Task<ReceiveResult> ReceiveWithTimeoutAsync(ClientWebSocket ws, int timeoutMs, CancellationToken ct)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeoutMs);
        var buffer = new byte[32 * 1024];
        using var ms = new MemoryStream();
        try
        {
            while (true)
            {
                var result = await ws.ReceiveAsync(new ArraySegment<byte>(buffer), cts.Token).ConfigureAwait(false);
                if (result.MessageType == WebSocketMessageType.Close)
                {
                    if (ws.CloseStatusDescription != null)
                        return new ReceiveResult(null, false, ws.CloseStatusDescription, (int?)ws.CloseStatus);
                    return new ReceiveResult(null, false, "", null);
                }
                if (result.MessageType == WebSocketMessageType.Binary)
                {
                    if (result.EndOfMessage) ms.SetLength(0);
                    continue;
                }
                ms.Write(buffer, 0, result.Count);
                if (ms.Length > 1024 * 1024)
                {
                    try
                    {
                        ws.Abort();
                    }
                    catch
                    {
                        // ignore
                    }
                    return new ReceiveResult(null, false, "frame too large", null);
                }
                if (!result.EndOfMessage) continue;
                break;
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return new ReceiveResult(null, true, null, null);
        }
        catch (WebSocketException ex)
        {
            return new ReceiveResult(null, false, ex.Message, null);
        }
        catch (Exception ex)
        {
            return new ReceiveResult(null, false, ex.Message, null);
        }
        if (ms.Length == 0) return new ReceiveResult(null, false, "", null);
        try
        {
            var node = JsonNode.Parse(Encoding.UTF8.GetString(ms.ToArray()));
            return new ReceiveResult(node, false, null, null);
        }
        catch
        {
            return new ReceiveResult(null, false, "invalid JSON", null);
        }
    }

    private async Task PingLoopAsync(ClientWebSocket ws, CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested && ws.State == WebSocketState.Open)
            {
                await Task.Delay(20000, ct).ConfigureAwait(false);
                if (ws.State != WebSocketState.Open) break;
                var ping = Msg.Envelope("ping");
                ping["nonce"] = AppPaths.NowMs().ToString();
                try
                {
                    await SendRawAsync(ws, ping, ct).ConfigureAwait(false);
                }
                catch
                {
                    break;
                }
            }
        }
        catch (OperationCanceledException)
        {
            // normal shutdown
        }
        catch (Exception ex)
        {
            Log.Debug($"ping loop ended: {ex.GetType().Name}");
        }
    }

    private async Task CloseGracefullyAsync(ClientWebSocket ws, int code, string reason)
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
    }

    public async ValueTask DisposeAsync()
    {
        _exitRequested = true;
        try
        {
            _socket?.Abort();
        }
        catch
        {
            // ignore
        }
        _watchdogCts?.Cancel();
        await Task.CompletedTask.ConfigureAwait(false);
        _sendLock.Dispose();
        using var _ = _socket;
    }
}
