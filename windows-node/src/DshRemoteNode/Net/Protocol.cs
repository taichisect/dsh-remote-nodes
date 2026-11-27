using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace DshRemoteNode.Net;

/// <summary>Node-side operation error mapped to the protocol error object.</summary>
public sealed class OpException : Exception
{
    public string Code { get; }

    public OpException(string code, string message) : base(message)
    {
        Code = code;
    }
}

/// <summary>Small helpers for building protocol JSON without DTO clutter.</summary>
public static class J
{
    public static JsonObject Obj(params (string Key, object? Value)[] pairs)
    {
        var o = new JsonObject();
        foreach (var (key, value) in pairs)
        {
            if (key.Length == 0) continue;
            o[key] = Val(value);
        }
        return o;
    }

    public static JsonArray Arr(params object?[] items) => Arr((IEnumerable<object?>)items);

    public static JsonArray Arr(IEnumerable<object?> items)
    {
        var a = new JsonArray();
        foreach (var item in items) a.Add(Val(item));
        return a;
    }

    public static JsonNode? Val(object? v)
    {
        switch (v)
        {
            case null: return null;
            case JsonNode node: return node.DeepClone();
            case string s: return JsonValue.Create(s);
            case bool b: return JsonValue.Create(b);
            case int i: return JsonValue.Create(i);
            case long l: return JsonValue.Create(l);
            case uint ui: return JsonValue.Create((long)ui);
            case short sh: return JsonValue.Create((int)sh);
            case double d: return JsonValue.Create(d);
            case float f: return JsonValue.Create((double)f);
            case decimal m: return JsonValue.Create(m);
            case DateTimeOffset dto: return JsonValue.Create(dto.ToString("o"));
            case DateTime dt: return JsonValue.Create(dt.ToString("o"));
            case byte[] bytes: return JsonValue.Create(Convert.ToBase64String(bytes));
            case System.Collections.IEnumerable e:
                var arr = new JsonArray();
                foreach (var item in e) arr.Add(Val(item));
                return arr;
            default: return JsonValue.Create(v.ToString());
        }
    }

    public static JsonObject Merge(JsonObject a, JsonObject b)
    {
        foreach (var kv in b.ToList()) a[kv.Key] = kv.Value?.DeepClone();
        return a;
    }

    /// <summary>Clone a cached result payload and attach the request id.</summary>
    public static JsonObject WithRequestId(JsonObject payload, string requestId)
    {
        var o = new JsonObject { ["request_id"] = requestId };
        foreach (var kv in payload.ToList())
        {
            if (kv.Key == "request_id") continue;
            o[kv.Key] = kv.Value?.DeepClone();
        }
        return o;
    }
}

/// <summary>Envelope builders and field accessors (docs/protocol.md).</summary>
public static class Msg
{
    public const int Version = 1;

    public static JsonObject Envelope(string type) => new() { ["v"] = Version, ["type"] = type };

    public static string? Str(JsonNode? node, string name, string? def = null)
    {
        if (node is JsonObject o && o.TryGetPropertyValue(name, out var v) && v != null)
        {
            if (v is JsonValue jv)
            {
                try
                {
                    if (jv.TryGetValue<string>(out var s)) return s;
                    if (jv.TryGetValue<long>(out var l)) return l.ToString();
                    if (jv.TryGetValue<bool>(out var b)) return b ? "true" : "false";
                }
                catch
                {
                    // fall through
                }
            }
        }
        return def;
    }

    public static int Int(JsonNode? node, string name, int def)
    {
        if (node is JsonObject o && o.TryGetPropertyValue(name, out var v) && v is JsonValue jv)
        {
            try
            {
                if (jv.TryGetValue<int>(out var i)) return i;
                if (jv.TryGetValue<long>(out var l)) return (int)l;
                if (jv.TryGetValue<double>(out var d)) return (int)d;
            }
            catch
            {
                // fall through
            }
        }
        return def;
    }

    public static long Long(JsonNode? node, string name, long def)
    {
        if (node is JsonObject o && o.TryGetPropertyValue(name, out var v) && v is JsonValue jv)
        {
            try
            {
                if (jv.TryGetValue<long>(out var l)) return l;
                if (jv.TryGetValue<int>(out var i)) return i;
                if (jv.TryGetValue<double>(out var d)) return (long)d;
            }
            catch
            {
                // fall through
            }
        }
        return def;
    }

    public static bool Bool(JsonNode? node, string name, bool def)
    {
        if (node is JsonObject o && o.TryGetPropertyValue(name, out var v) && v is JsonValue jv)
        {
            try
            {
                if (jv.TryGetValue<bool>(out var b)) return b;
                if (jv.TryGetValue<int>(out var i)) return i != 0;
            }
            catch
            {
                // fall through
            }
        }
        return def;
    }

    public static JsonObject? Obj(JsonNode? node, string name) =>
        node is JsonObject o && o.TryGetPropertyValue(name, out var v) && v is JsonObject obj ? obj : null;

    public static JsonArray? Arr(JsonNode? node, string name) =>
        node is JsonObject o && o.TryGetPropertyValue(name, out var v) && v is JsonArray arr ? arr : null;

    public static byte[]? Bytes(JsonNode? node, string name)
    {
        var s = Str(node, name);
        if (string.IsNullOrEmpty(s)) return null;
        try
        {
            return Convert.FromBase64String(s);
        }
        catch
        {
            return null;
        }
    }

    public static bool IsType(JsonNode? node, string type) =>
        node is JsonObject && Str(node, "type") == type;

    public static int V(JsonNode? node, int def) => Int(node, "v", def);

    /// <summary>
    /// Bulk operations whose results carry file data blocks. Their content never
    /// enters the generic result cache; only a tombstone is retained after
    /// completion (docs/protocol.md 3.5, 4.6).
    /// </summary>
    public static bool IsBulkOp(string op) =>
        op is "fs.transfer.read" or "fs.transfer.write";

    public static JsonObject Ok(JsonObject result) => J.Obj(("ok", true), ("result", result));

    public static JsonObject Fail(OpException ex) => Fail(ex.Code, ex.Message);

    public static JsonObject Fail(string code, string message) =>
        J.Obj(("ok", false), ("error", J.Obj(("code", code), ("message", message))));
}

/// <summary>
/// Bounded in-memory cache of final request results (default 256 entries / 10 min
/// TTL) used for reconnect continuity (docs/protocol.md 3.5). Entries are also
/// bounded by the actual UTF-8 JSON size of the stored payload: a bulk operation, a
/// payload over the per-entry budget, or one that would exceed the total budget is
/// retained only as a tombstone. A tombstone still proves the request was received,
/// so a replayed request id is never executed again, while probe reports it as
/// unknown because the content cannot be returned.
/// </summary>
public sealed class ResultCache
{
    public enum LookupResult
    {
        Unknown,
        Cached,
        Tombstone,
    }

    private sealed class Entry
    {
        public JsonObject? Payload;
        public long Bytes;
        public long AtMs;
    }

    public const int Capacity = 256;
    public const long TtlMs = 10 * 60 * 1000;

    /// <summary>Maximum UTF-8 JSON bytes of one cached payload.</summary>
    public const int MaxEntryBytes = 256 * 1024;

    /// <summary>Maximum UTF-8 JSON bytes held by all cached payloads.</summary>
    public const int MaxTotalBytes = 4 * 1024 * 1024;

    private readonly object _gate = new();
    private readonly Dictionary<string, Entry> _entries = new(StringComparer.Ordinal);
    private readonly Queue<(string Id, Entry Entry)> _order = new();
    private long _totalBytes;

    /// <summary>
    /// Store a final result. Bulk results are always kept as a tombstone; an
    /// oversized result (per entry or total budget) is downgraded to a tombstone
    /// instead of evicting other cached control results.
    /// </summary>
    public void Add(string requestId, JsonObject payload, bool bulk = false)
    {
        if (string.IsNullOrEmpty(requestId)) return;
        var now = AppPaths.NowMs();
        JsonObject? stored = null;
        long bytes = 0;
        if (!bulk)
        {
            // Measure the actual serialized payload the cache would hand back to
            // probe, not a character count or a caller-provided estimate.
            bytes = Encoding.UTF8.GetByteCount(payload.ToJsonString());
            if (bytes <= MaxEntryBytes) stored = payload;
        }
        lock (_gate)
        {
            CleanupLocked(now);
            RemoveLocked(requestId);
            if (stored == null || _totalBytes + bytes > MaxTotalBytes)
            {
                stored = null;
                bytes = 0;
            }
            var entry = new Entry { Payload = stored, Bytes = bytes, AtMs = now };
            _entries[requestId] = entry;
            _order.Enqueue((requestId, entry));
            _totalBytes += bytes;
            TrimToCapacityLocked();
        }
    }

    /// <summary>Look up a request id, distinguishing cached content from a tombstone.</summary>
    public LookupResult Lookup(string requestId, out JsonObject? payload)
    {
        payload = null;
        if (string.IsNullOrEmpty(requestId)) return LookupResult.Unknown;
        var now = AppPaths.NowMs();
        lock (_gate)
        {
            CleanupLocked(now);
            if (!_entries.TryGetValue(requestId, out var entry)) return LookupResult.Unknown;
            payload = entry.Payload;
            return entry.Payload == null ? LookupResult.Tombstone : LookupResult.Cached;
        }
    }

    /// <summary>
    /// Build a probe_result payload. Each input id appears exactly once: in
    /// <c>Results</c> when the content is cached, otherwise in <c>Unknown</c>
    /// (tombstone or genuinely unknown).
    /// </summary>
    public (JsonArray Results, JsonArray Unknown) Probe(IEnumerable<string> requestIds)
    {
        var results = new JsonArray();
        var unknown = new JsonArray();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var now = AppPaths.NowMs();
        lock (_gate)
        {
            CleanupLocked(now);
            foreach (var id in requestIds)
            {
                if (string.IsNullOrEmpty(id) || !seen.Add(id)) continue;
                if (_entries.TryGetValue(id, out var entry) && entry.Payload != null)
                    results.Add(J.WithRequestId(entry.Payload, id));
                else
                    unknown.Add(id);
            }
        }
        return (results, unknown);
    }

    public int Count
    {
        get
        {
            lock (_gate) return _entries.Count;
        }
    }

    public void Clear()
    {
        lock (_gate)
        {
            _entries.Clear();
            _order.Clear();
            _totalBytes = 0;
        }
    }

    private void RemoveLocked(string requestId)
    {
        if (_entries.Remove(requestId, out var old)) _totalBytes -= old.Bytes;
    }

    /// <summary>Drop expired entries plus stale queue records left by re-adds.</summary>
    private void CleanupLocked(long now)
    {
        while (_order.Count > 0)
        {
            var (id, entry) = _order.Peek();
            if (!_entries.TryGetValue(id, out var current) || !ReferenceEquals(current, entry))
            {
                _order.Dequeue();
                continue;
            }
            if (now - entry.AtMs <= TtlMs) break;
            _order.Dequeue();
            _entries.Remove(id);
            _totalBytes -= entry.Bytes;
        }
    }

    private void TrimToCapacityLocked()
    {
        while (_entries.Count > Capacity && _order.Count > 0)
        {
            var (id, entry) = _order.Dequeue();
            if (!_entries.TryGetValue(id, out var current) || !ReferenceEquals(current, entry)) continue;
            _entries.Remove(id);
            _totalBytes -= entry.Bytes;
        }
    }
}

/// <summary>URL normalization: http(s), ws(s), bare host[:port] and proxy path prefixes.</summary>
public static class UrlUtil
{
    public const string ChannelPath = "/remote-nodes/channel";

    public static string BuildChannelUrl(string raw)
    {
        var s = (raw ?? "").Trim();
        if (s.Length == 0) throw new ArgumentException("empty server URL");
        if (s.Contains(' ')) s = s.Replace(" ", "");
        if (!s.Contains("://", StringComparison.Ordinal)) s = "wss://" + s;
        if (!Uri.TryCreate(s, UriKind.Absolute, out var uri))
            throw new ArgumentException("invalid server URL");

        string scheme;
        switch (uri.Scheme.ToLowerInvariant())
        {
            case "http":
            case "ws":
                scheme = "ws";
                break;
            case "https":
            case "wss":
                scheme = "wss";
                break;
            default:
                throw new ArgumentException($"unsupported URL scheme '{uri.Scheme}'");
        }

        var path = uri.AbsolutePath.TrimEnd('/');
        if (path.Length == 0) path = ChannelPath;
        else if (!path.EndsWith(ChannelPath, StringComparison.OrdinalIgnoreCase)) path += ChannelPath;

        var host = uri.Host.Contains(':') && !uri.Host.StartsWith('[') ? $"[{uri.Host}]" : uri.Host;
        var portPart = uri.IsDefaultPort ? "" : $":{uri.Port}";
        return $"{scheme}://{host}{portPart}{path}{uri.Query}";
    }

    /// <summary>Validate/normalize a user-entered DSH URL. Returns the URL without trailing slash.</summary>
    public static bool TryNormalizeServerUrl(string raw, out string normalized)
    {
        normalized = "";
        try
        {
            var url = BuildChannelUrl(raw);
            var withoutChannel = url.EndsWith(ChannelPath, StringComparison.OrdinalIgnoreCase)
                ? url[..^ChannelPath.Length]
                : url;
            if (withoutChannel.Length == 0) return false;
            normalized = withoutChannel;
            return true;
        }
        catch
        {
            return false;
        }
    }
}
