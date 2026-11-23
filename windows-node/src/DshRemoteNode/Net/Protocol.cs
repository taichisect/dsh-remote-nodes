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

    public static JsonObject Ok(JsonObject result) => J.Obj(("ok", true), ("result", result));

    public static JsonObject Fail(OpException ex) => Fail(ex.Code, ex.Message);

    public static JsonObject Fail(string code, string message) =>
        J.Obj(("ok", false), ("error", J.Obj(("code", code), ("message", message))));
}

/// <summary>
/// Bounded in-memory cache of final request results (default 256 entries / 10 min
/// TTL) used for reconnect continuity (docs/protocol.md 3.5). A replayed request id
/// must never re-execute the operation.
/// </summary>
public sealed class ResultCache
{
    private sealed record Entry(JsonObject Payload, long AtMs);

    private const int Capacity = 256;
    private const long TtlMs = 10 * 60 * 1000;

    private readonly object _gate = new();
    private readonly Dictionary<string, Entry> _entries = new(StringComparer.Ordinal);
    private readonly Queue<string> _order = new();

    public void Add(string requestId, JsonObject payload)
    {
        if (string.IsNullOrEmpty(requestId)) return;
        var now = AppPaths.NowMs();
        lock (_gate)
        {
            _entries[requestId] = new Entry(payload, now);
            _order.Enqueue(requestId);
            CleanupLocked(now);
            while (_entries.Count > Capacity && _order.Count > 0)
            {
                var old = _order.Dequeue();
                _entries.Remove(old);
            }
        }
    }

    public bool TryGet(string requestId, out JsonObject payload)
    {
        var now = AppPaths.NowMs();
        lock (_gate)
        {
            CleanupLocked(now);
            if (_entries.TryGetValue(requestId, out var entry))
            {
                payload = entry.Payload;
                return true;
            }
            payload = new JsonObject();
            return false;
        }
    }

    public bool Contains(string requestId)
    {
        lock (_gate) return _entries.ContainsKey(requestId);
    }

    /// <summary>Build a probe_result payload.</summary>
    public (JsonArray Results, JsonArray Unknown) Probe(IEnumerable<string> requestIds)
    {
        var results = new JsonArray();
        var unknown = new JsonArray();
        var now = AppPaths.NowMs();
        lock (_gate)
        {
            CleanupLocked(now);
            foreach (var id in requestIds)
            {
                if (string.IsNullOrEmpty(id)) continue;
                if (_entries.TryGetValue(id, out var entry))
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
        }
    }

    private void CleanupLocked(long now)
    {
        while (_order.Count > 0)
        {
            var id = _order.Peek();
            if (!_entries.TryGetValue(id, out var entry) || now - entry.AtMs > TtlMs)
            {
                _order.Dequeue();
                _entries.Remove(id);
            }
            else break;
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
