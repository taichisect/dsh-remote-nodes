using System.Security.Cryptography;
using System.Text.Json.Nodes;
using DshRemoteNode.Net;

namespace DshRemoteNode.Pools;

/// <summary>
/// Single-file transfer sessions (docs/protocol.md 4.6). A transfer owns either one
/// stable source handle (send) or one unpublished temp file in the target directory
/// (receive). File bytes never enter logs or notify payloads.
/// </summary>
public sealed class FileTransferPool : IDisposable
{
    /// <summary>Maximum data bytes in one read/write chunk.</summary>
    public const int MaxChunkBytes = 256 * 1024;

    private const long MaxSafeInteger = 9_007_199_254_740_991;
    private const long MaxFileBytes = 8L * 1024 * 1024 * 1024;
    private const long MaxSessionStagingBytes = 8L * 1024 * 1024 * 1024;
    private const long MaxNodeStagingBytes = 16L * 1024 * 1024 * 1024;
    private const int MaxActivePerSession = 1;
    private const int MaxActivePerNode = 2;
    private const int MaxTerminalPerSession = 16;
    private const int MaxTerminalPerNode = 64;
    private const int MaxEntries = 128;
    private static readonly TimeSpan TerminalTtl = TimeSpan.FromMinutes(10);
    /// <summary>Reclaim a transfer whose peer disappeared between chunks.</summary>
    private static readonly TimeSpan ActiveIdleTtl = TimeSpan.FromMinutes(5);

    private static readonly string[] ReservedDeviceNames =
    {
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    };

    private readonly object _gate = new();
    private readonly Dictionary<string, Transfer> _transfers = new(StringComparer.Ordinal);
    private readonly Func<string> _nodeRunId;
    private bool _disposed;

    public FileTransferPool(Func<string> nodeRunId) => _nodeRunId = nodeRunId;

    private sealed class Transfer
    {
        public Transfer(string id, string sessionId, string nodeRunId, string direction, string path, long size)
        {
            Id = id;
            SessionId = sessionId;
            NodeRunId = nodeRunId;
            Direction = direction;
            Path = path;
            Size = size;
            StartedAtMs = AppPaths.NowMs();
            LastActivityMs = StartedAtMs;
        }

        public string Id { get; }
        public string SessionId { get; }
        public string NodeRunId { get; }
        public string Direction { get; }
        public string Path { get; }
        public bool Overwrite { get; set; }
        public long Size { get; set; }
        public long NextOffset { get; set; }
        public string Status { get; set; } = "receiving";
        public string? Sha256 { get; set; }
        public string? ErrorCode { get; set; }
        public string? ErrorMessage { get; set; }
        public long StartedAtMs { get; }
        public long LastActivityMs { get; set; }
        public long TerminalAtMs { get; set; }

        public FileStream? Stream { get; set; }
        public string? TempPath { get; set; }
        public IncrementalHash? Hash { get; set; }

        // send: source identity captured from the stable handle.
        public long SourceLength { get; set; }
        public DateTime SourceLastWriteUtc { get; set; }
        public DateTime SourceCreationUtc { get; set; }
        public bool EofReached { get; set; }

        // send: retain exactly one recently read chunk so a lost delivery can
        // be re-fetched with a new request id without rewinding the file hash.
        public long LastReadOffset { get; set; } = -1;
        public byte[]? LastReadBytes { get; set; }
        public string? LastReadSha { get; set; }

        // receive: last accepted chunk for idempotent retries.
        public long LastChunkOffset { get; set; } = -1;
        public int LastChunkBytes { get; set; }
        public string? LastChunkSha { get; set; }
    }

    // ------------------------------------------------------------ operations

    public Task<JsonObject> BeginAsync(string sessionId, JsonObject? p, CancellationToken ct) =>
        Task.Run(() => Begin(sessionId, p, ct), CancellationToken.None);

    public Task<JsonObject> WriteAsync(string sessionId, JsonObject? p, CancellationToken ct) =>
        Task.Run(() => Write(sessionId, p, ct), CancellationToken.None);

    public Task<JsonObject> ReadAsync(string sessionId, JsonObject? p, CancellationToken ct) =>
        Task.Run(() => Read(sessionId, p, ct), CancellationToken.None);

    public Task<JsonObject> CommitAsync(string sessionId, JsonObject? p, CancellationToken ct) =>
        Task.Run(() => Commit(sessionId, p, ct), CancellationToken.None);

    public JsonObject Status(string sessionId, JsonObject? p)
    {
        var transferId = RequireTransferId(p);
        try
        {
            lock (_gate)
            {
                CleanupLocked();
                var transfer = RequireTransferLocked(sessionId, transferId, null);
                return StatusResult(transfer);
            }
        }
        catch (OpException)
        {
            throw;
        }
        catch (Exception ex)
        {
            throw MapUnexpected(ex);
        }
    }

    public JsonObject Abort(string sessionId, JsonObject? p)
    {
        var transferId = RequireTransferId(p);
        try
        {
            lock (_gate)
            {
                CleanupLocked();
                var transfer = RequireTransferLocked(sessionId, transferId, null);
                if (IsActive(transfer.Status))
                {
                    AbortLocked(transfer);
                    Log.Debug($"transfer abort id={transfer.Id} direction={transfer.Direction} size={transfer.Size}");
                }
                return StatusResult(transfer);
            }
        }
        catch (OpException)
        {
            throw;
        }
        catch (Exception ex)
        {
            throw MapUnexpected(ex);
        }
    }

    /// <summary>Abort every in-flight transfer owned by one DSH session (node.release fs).</summary>
    public int AbortSession(string sessionId)
    {
        lock (_gate)
        {
            CleanupLocked();
            var count = 0;
            foreach (var transfer in _transfers.Values)
            {
                if (!string.Equals(transfer.SessionId, sessionId, StringComparison.Ordinal)) continue;
                if (!IsActive(transfer.Status)) continue;
                AbortLocked(transfer);
                count++;
            }
            if (count > 0) Log.Debug($"transfer session abort count={count}");
            return count;
        }
    }

    /// <summary>Drop all transfer state and unpublished temp files (suspend/run change).</summary>
    public void Reset()
    {
        lock (_gate)
        {
            foreach (var transfer in _transfers.Values)
            {
                if (IsActive(transfer.Status)) AbortLocked(transfer);
                else CloseHandlesLocked(transfer);
            }
            _transfers.Clear();
        }
    }

    public JsonArray Snapshot()
    {
        lock (_gate)
        {
            CleanupLocked();
            var entries = new JsonArray();
            foreach (var transfer in _transfers.Values.OrderBy(t => t.StartedAtMs))
            {
                var entry = J.Obj(
                    ("transfer_id", transfer.Id),
                    ("session_id", transfer.SessionId),
                    ("direction", transfer.Direction),
                    ("status", transfer.Status),
                    ("path", transfer.Path),
                    ("size", transfer.Size),
                    ("next_offset", transfer.NextOffset),
                    ("started_at_ms", transfer.StartedAtMs));
                if (transfer.ErrorCode != null)
                {
                    entry["error"] = J.Obj(("code", transfer.ErrorCode), ("message", transfer.ErrorMessage ?? ""));
                }
                entries.Add(entry);
            }
            return entries;
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            foreach (var transfer in _transfers.Values)
            {
                if (IsActive(transfer.Status)) AbortLocked(transfer);
                else CloseHandlesLocked(transfer);
            }
            _transfers.Clear();
        }
    }

    // ------------------------------------------------------------ begin

    private JsonObject Begin(string sessionId, JsonObject? p, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var transferId = RequireTransferId(p);
        var direction = (Msg.Str(p, "direction") ?? "").Trim().ToLowerInvariant();
        if (direction is not ("send" or "receive"))
            throw new OpException("bad_request", "direction must be 'send' or 'receive'");
        var path = NormalizeTargetPath(Msg.Str(p, "path"));
        var overwrite = Msg.Bool(p, "overwrite", false);
        var createDirs = Msg.Bool(p, "create_dirs", true);
        var size = 0L;
        if (direction == "receive")
        {
            if (p == null || !p.ContainsKey("size"))
                throw new OpException("bad_request", "'size' is required for receive");
            size = Msg.Long(p, "size", -1);
            if (size < 0 || size > MaxSafeInteger)
                throw new OpException("bad_request", "'size' must be a non-negative safe integer");
            if (size > MaxFileBytes)
                throw new OpException("quota_exceeded", "file exceeds the node transfer size limit");
        }

        var runId = _nodeRunId();
        try
        {
            lock (_gate)
            {
                if (_disposed) throw new OpException("internal", "transfer pool is closed");
                CleanupLocked();

                if (_transfers.TryGetValue(transferId, out var existing))
                {
                    if (!string.Equals(existing.NodeRunId, runId, StringComparison.Ordinal) ||
                        !string.Equals(existing.SessionId, sessionId, StringComparison.Ordinal))
                        throw new OpException("transfer_busy", "transfer id belongs to another session");
                    if (!string.Equals(existing.Direction, direction, StringComparison.Ordinal) ||
                        !string.Equals(existing.Path, path, StringComparison.OrdinalIgnoreCase) ||
                        (direction == "receive" && existing.Size != size))
                        throw new OpException("transfer_busy", "transfer id is already bound to other parameters");
                    // Repeat begin keeps the existing state and never resets received data.
                    existing.LastActivityMs = AppPaths.NowMs();
                    return BeginResult(existing);
                }

                var active = _transfers.Values.Where(t => IsActive(t.Status)).ToList();
                if (active.Count(t => string.Equals(t.SessionId, sessionId, StringComparison.Ordinal)) >=
                    MaxActivePerSession)
                    throw new OpException("quota_exceeded", "this session already has an active transfer");
                if (active.Count >= MaxActivePerNode)
                    throw new OpException("quota_exceeded", "the node already has the maximum active transfers");
                if (direction == "receive")
                {
                    var sessionStaging = active
                        .Where(t => string.Equals(t.SessionId, sessionId, StringComparison.Ordinal) &&
                                    t.Direction == "receive")
                        .Sum(t => t.Size);
                    if (size > MaxSessionStagingBytes - sessionStaging)
                        throw new OpException("quota_exceeded", "session transfer staging limit reached");
                    var nodeStaging = active.Where(t => t.Direction == "receive").Sum(t => t.Size);
                    if (size > MaxNodeStagingBytes - nodeStaging)
                        throw new OpException("quota_exceeded", "node transfer staging limit reached");
                }

                return direction == "send"
                    ? BeginSendLocked(sessionId, runId, transferId, path)
                    : BeginReceiveLocked(sessionId, runId, transferId, path, size, overwrite, createDirs);
            }
        }
        catch (OpException)
        {
            throw;
        }
        catch (Exception ex)
        {
            throw MapUnexpected(ex);
        }
    }

    private JsonObject BeginSendLocked(string sessionId, string runId, string transferId, string path)
    {
        FileAttributes attributes;
        try
        {
            attributes = File.GetAttributes(path);
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            throw new OpException("not_found", "source file does not exist");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new OpException("io_error", "failed to read source attributes");
        }
        if ((attributes & FileAttributes.Directory) != 0)
            throw new OpException("bad_request", "source path is a directory");
        if ((attributes & FileAttributes.ReparsePoint) != 0 || IsLink(path))
            throw new OpException("access_denied", "source path is a reparse point");

        FileStream stream;
        try
        {
            stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 64 * 1024,
                FileOptions.SequentialScan);
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            throw new OpException("not_found", "source file does not exist");
        }
        catch (UnauthorizedAccessException)
        {
            throw new OpException("access_denied", "access to source file was denied");
        }
        catch (IOException)
        {
            throw new OpException("io_error", "failed to open source file");
        }

        try
        {
            var length = stream.Length;
            if (length > MaxFileBytes)
            {
                stream.Dispose();
                throw new OpException("quota_exceeded", "file exceeds the node transfer size limit");
            }
            FileInfo info;
            try
            {
                info = new FileInfo(path);
            }
            catch (Exception)
            {
                stream.Dispose();
                throw new OpException("io_error", "failed to read source metadata");
            }
            var transfer = new Transfer(transferId, sessionId, runId, "send", path, length)
            {
                Status = "sending",
                Stream = stream,
                Hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256),
                SourceLength = length,
                SourceLastWriteUtc = info.LastWriteTimeUtc,
                SourceCreationUtc = info.CreationTimeUtc,
                // A zero-byte source is already at EOF; callers need not issue a read.
                EofReached = length == 0,
            };
            _transfers[transferId] = transfer;
            Log.Debug($"transfer begin id={transfer.Id} direction=send size={length}");
            return BeginResult(transfer);
        }
        catch (OpException)
        {
            throw;
        }
        catch (Exception ex)
        {
            try
            {
                stream.Dispose();
            }
            catch
            {
                // ignore
            }
            throw MapUnexpected(ex);
        }
    }

    private JsonObject BeginReceiveLocked(string sessionId, string runId, string transferId, string path,
        long size, bool overwrite, bool createDirs)
    {
        var exists = TryGetAttributes(path, out var attributes);
        if (exists)
        {
            if ((attributes & FileAttributes.Directory) != 0)
                throw new OpException("bad_request", "target path is a directory");
            if ((attributes & FileAttributes.ReparsePoint) != 0 || IsLink(path))
                throw new OpException("access_denied", "target path is a reparse point");
            if (!overwrite)
                throw new OpException("target_changed", "target already exists");
        }
        else if (IsLink(path))
        {
            // A dangling link cannot be published over; overwriting the link itself
            // would still be a surprising side effect.
            throw new OpException("access_denied", "target path is a reparse point");
        }

        var directory = Path.GetDirectoryName(path);
        if (string.IsNullOrEmpty(directory))
            throw new OpException("bad_request", "target path has no parent directory");
        if (createDirs)
        {
            try
            {
                Directory.CreateDirectory(directory);
            }
            catch (UnauthorizedAccessException)
            {
                throw new OpException("access_denied", "cannot create target directory");
            }
            catch (Exception ex) when (ex is IOException or NotSupportedException)
            {
                throw new OpException("io_error", "cannot create target directory");
            }
        }
        else if (!Directory.Exists(directory))
        {
            throw new OpException("not_found", "target directory does not exist");
        }

        var tempName = ".dsh-xfr-" + Guid.NewGuid().ToString("n") + ".tmp";
        var tempPath = Path.GetFullPath(Path.Combine(directory, tempName));
        if (!IsWithinDirectory(directory, tempPath))
            throw new OpException("internal", "invalid staging path");

        FileStream stream;
        try
        {
            stream = new FileStream(tempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 64 * 1024,
                FileOptions.SequentialScan);
        }
        catch (UnauthorizedAccessException)
        {
            throw new OpException("access_denied", "cannot create staging file");
        }
        catch (IOException)
        {
            throw new OpException("io_error", "cannot create staging file");
        }

        try
        {
            var transfer = new Transfer(transferId, sessionId, runId, "receive", path, size)
            {
                Status = "receiving",
                Stream = stream,
                TempPath = tempPath,
                Hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256),
                Overwrite = overwrite,
            };
            _transfers[transferId] = transfer;
            Log.Debug($"transfer begin id={transfer.Id} direction=receive size={size}");
            return BeginResult(transfer);
        }
        catch (Exception)
        {
            try
            {
                stream.Dispose();
            }
            catch
            {
                // ignore
            }
            try
            {
                if (File.Exists(tempPath)) File.Delete(tempPath);
            }
            catch
            {
                // ignore
            }
            throw;
        }
    }

    // ------------------------------------------------------------ write / read

    private JsonObject Write(string sessionId, JsonObject? p, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var transferId = RequireTransferId(p);
        var offset = Msg.Long(p, "offset", -1);
        if (offset < 0 || offset > MaxSafeInteger)
            throw new OpException("bad_request", "'offset' must be a non-negative safe integer");
        var encoded = Msg.Str(p, "data_b64");
        if (string.IsNullOrEmpty(encoded))
            throw new OpException("bad_request", "'data_b64' is required");
        byte[] data;
        try
        {
            data = Convert.FromBase64String(encoded);
        }
        catch (FormatException)
        {
            throw new OpException("bad_request", "'data_b64' is not valid base64");
        }
        if (data.Length == 0)
            throw new OpException("bad_request", "empty chunks are not accepted");
        if (data.Length > MaxChunkBytes)
            throw new OpException("payload_too_large", "chunk exceeds the maximum transfer chunk size");
        var declaredSha = RequireSha256(p);
        var actualSha = Sha256Hex(data);
        if (!string.Equals(declaredSha, actualSha, StringComparison.Ordinal))
            throw new OpException("hash_mismatch", "chunk digest does not match its content");

        try
        {
            lock (_gate)
            {
                CleanupLocked();
                var transfer = RequireTransferLocked(sessionId, transferId, "receive");
                RequireActive(transfer);
                if (!string.Equals(transfer.Status, "receiving", StringComparison.Ordinal))
                    throw new OpException("transfer_busy", "transfer is not receiving");

                if (offset != transfer.NextOffset)
                {
                    if (transfer.LastChunkSha != null && offset == transfer.LastChunkOffset)
                    {
                        if (transfer.LastChunkBytes == data.Length &&
                            string.Equals(transfer.LastChunkSha, actualSha, StringComparison.Ordinal))
                        {
                            return J.Obj(
                                ("transfer_id", transfer.Id),
                                ("offset", offset),
                                ("bytes", transfer.LastChunkBytes),
                                ("next_offset", transfer.NextOffset),
                                ("duplicate", true));
                        }
                        throw new OpException("chunk_conflict", "chunk at this offset has different content");
                    }
                    throw new OpException("chunk_gap",
                        $"offset does not match next_offset (next_offset={transfer.NextOffset})");
                }

                if (offset > transfer.Size || data.Length > transfer.Size - offset)
                    throw new OpException("size_mismatch", "chunk exceeds the declared transfer size");

                try
                {
                    transfer.Stream!.Write(data, 0, data.Length);
                    transfer.Hash!.AppendData(data);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    FailLocked(transfer, "io_error", "failed to write transfer data");
                    throw new OpException("io_error", "failed to write transfer data");
                }

                transfer.NextOffset = offset + data.Length;
                transfer.LastChunkOffset = offset;
                transfer.LastChunkBytes = data.Length;
                transfer.LastChunkSha = actualSha;
                transfer.LastActivityMs = AppPaths.NowMs();
                return J.Obj(
                    ("transfer_id", transfer.Id),
                    ("offset", offset),
                    ("bytes", data.Length),
                    ("next_offset", transfer.NextOffset),
                    ("duplicate", false));
            }
        }
        catch (OpException)
        {
            throw;
        }
        catch (Exception ex)
        {
            throw MapUnexpected(ex);
        }
    }

    private JsonObject Read(string sessionId, JsonObject? p, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var transferId = RequireTransferId(p);
        var offset = Msg.Long(p, "offset", -1);
        if (offset < 0 || offset > MaxSafeInteger)
            throw new OpException("bad_request", "'offset' must be a non-negative safe integer");
        var maxBytes = Msg.Int(p, "max_bytes", 0);
        if (maxBytes <= 0) maxBytes = MaxChunkBytes;
        if (maxBytes > MaxChunkBytes) maxBytes = MaxChunkBytes;

        try
        {
            lock (_gate)
            {
                CleanupLocked();
                var transfer = RequireTransferLocked(sessionId, transferId, "send");
                RequireActive(transfer);
                if (!string.Equals(transfer.Status, "sending", StringComparison.Ordinal))
                    throw new OpException("transfer_busy", "transfer is not sending");

                // The immediately previous chunk is replayable exactly once with
                // a new request id. This is what lets the Host recover a lost
                // bulk result without rewinding the source stream or its hash.
                if (offset == transfer.LastReadOffset && transfer.LastReadBytes != null)
                {
                    transfer.LastActivityMs = AppPaths.NowMs();
                    return J.Obj(
                        ("transfer_id", transfer.Id),
                        ("offset", transfer.LastReadOffset),
                        ("data_b64", Convert.ToBase64String(transfer.LastReadBytes)),
                        ("sha256", transfer.LastReadSha),
                        ("bytes", transfer.LastReadBytes.Length),
                        ("eof", transfer.NextOffset >= transfer.Size),
                        ("next_offset", transfer.NextOffset),
                        ("total_size", transfer.Size));
                }
                if (offset != transfer.NextOffset)
                    throw new OpException("chunk_gap",
                        $"offset does not match next_offset (next_offset={transfer.NextOffset})");

                // Never read beyond the length captured at begin; a file that grew
                // mid-transfer is reported as source_changed at commit.
                var remaining = transfer.Size - transfer.NextOffset;
                var toRead = (int)Math.Min(maxBytes, remaining);
                var buffer = new byte[toRead];
                var read = 0;
                try
                {
                    while (read < toRead)
                    {
                        var n = transfer.Stream!.Read(buffer, read, toRead - read);
                        if (n <= 0) break;
                        read += n;
                    }
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    FailLocked(transfer, "io_error", "failed to read source file");
                    throw new OpException("io_error", "failed to read source file");
                }

                if (read == 0 && transfer.NextOffset < transfer.Size)
                {
                    // The file shrank even though the transfer holds a read handle.
                    FailLocked(transfer, "source_changed", "source file changed during transfer");
                    throw new OpException("source_changed", "source file changed during transfer");
                }

                if (read > 0) transfer.Hash!.AppendData(buffer.AsSpan(0, read));
                var chunk = new ReadOnlySpan<byte>(buffer, 0, read);
                var chunkSha = Sha256Hex(chunk);
                transfer.NextOffset += read;
                transfer.LastActivityMs = AppPaths.NowMs();
                if (transfer.NextOffset >= transfer.Size) transfer.EofReached = true;
                transfer.LastReadOffset = offset;
                transfer.LastReadBytes = read == 0 ? Array.Empty<byte>() : buffer.AsSpan(0, read).ToArray();
                transfer.LastReadSha = chunkSha;
                return J.Obj(
                    ("transfer_id", transfer.Id),
                    ("offset", offset),
                    ("data_b64", Convert.ToBase64String(buffer, 0, read)),
                    ("sha256", chunkSha),
                    ("bytes", read),
                    ("eof", transfer.NextOffset >= transfer.Size),
                    ("next_offset", transfer.NextOffset),
                    ("total_size", transfer.Size));
            }
        }
        catch (OpException)
        {
            throw;
        }
        catch (Exception ex)
        {
            throw MapUnexpected(ex);
        }
    }

    // ------------------------------------------------------------ commit

    private JsonObject Commit(string sessionId, JsonObject? p, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var transferId = RequireTransferId(p);
        var size = Msg.Long(p, "size", -1);
        if (size < 0 || size > MaxSafeInteger)
            throw new OpException("bad_request", "'size' must be a non-negative safe integer");
        var expectedSha = RequireSha256(p);

        try
        {
            lock (_gate)
            {
                CleanupLocked();
                var transfer = RequireTransferLocked(sessionId, transferId, null);
                switch (transfer.Status)
                {
                    case "completed":
                        return CompletedResult(transfer);
                    case "failed":
                        throw new OpException(transfer.ErrorCode ?? "io_error",
                            transfer.ErrorMessage ?? "transfer failed");
                    case "aborted":
                        throw new OpException("transfer_not_found", "transfer was aborted");
                    case "committing":
                        throw new OpException("transfer_busy", "commit is already in progress");
                }
                RequireActive(transfer);
                transfer.Status = "committing";
                transfer.LastActivityMs = AppPaths.NowMs();
                try
                {
                    if (transfer.Direction == "receive") CommitReceiveLocked(transfer, size, expectedSha);
                    else CommitSendLocked(transfer, size, expectedSha);
                }
                catch (OpException ex)
                {
                    FailLocked(transfer, ex.Code, ex.Message);
                    throw;
                }
                catch (Exception ex)
                {
                    FailLocked(transfer, "io_error", "commit failed");
                    throw MapUnexpected(ex);
                }

                transfer.Status = "completed";
                transfer.TerminalAtMs = AppPaths.NowMs();
                Log.Debug($"transfer commit id={transfer.Id} direction={transfer.Direction} size={transfer.Size}");
                return CompletedResult(transfer);
            }
        }
        catch (OpException)
        {
            throw;
        }
        catch (Exception ex)
        {
            throw MapUnexpected(ex);
        }
    }

    private void CommitReceiveLocked(Transfer transfer, long size, string expectedSha)
    {
        if (size != transfer.Size || transfer.NextOffset != transfer.Size)
            throw new OpException("size_mismatch",
                $"received {transfer.NextOffset} of {transfer.Size} declared bytes");

        // Re-check the overwrite rule at the commit point; the target may have
        // appeared while the data was in flight.
        if (TryGetAttributes(transfer.Path, out var attributes))
        {
            if ((attributes & FileAttributes.Directory) != 0)
                throw new OpException("target_changed", "target became a directory");
            if ((attributes & FileAttributes.ReparsePoint) != 0 || IsLink(transfer.Path))
                throw new OpException("access_denied", "target is a reparse point");
            if (!transfer.Overwrite)
                throw new OpException("target_changed", "target appeared before commit");
        }
        else if (IsLink(transfer.Path))
        {
            throw new OpException("access_denied", "target is a reparse point");
        }
        else if (Directory.Exists(transfer.Path))
        {
            throw new OpException("target_changed", "target became a directory");
        }

        var actualSha = FinishHash(transfer);
        if (!string.Equals(actualSha, expectedSha, StringComparison.Ordinal))
            throw new OpException("hash_mismatch", "file digest does not match the received content");

        try
        {
            transfer.Stream!.Flush();
            transfer.Stream.Dispose();
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException)
        {
            throw new OpException("io_error", "failed to flush staging file");
        }
        finally
        {
            transfer.Stream = null;
        }
        DisposeHash(transfer);

        var tempPath = transfer.TempPath;
        if (tempPath == null || !File.Exists(tempPath))
            throw new OpException("io_error", "staging file is missing");
        try
        {
            // Same directory, hence same volume: rename publishes atomically and
            // leaves an existing target untouched when the move fails.
            File.Move(tempPath, transfer.Path, transfer.Overwrite);
        }
        catch (IOException)
        {
            if (!transfer.Overwrite && File.Exists(transfer.Path))
                throw new OpException("target_changed", "target appeared before commit");
            throw new OpException("io_error", "failed to publish target file");
        }
        catch (UnauthorizedAccessException)
        {
            throw new OpException("access_denied", "failed to publish target file");
        }
        transfer.TempPath = null;
        transfer.Sha256 = actualSha;
    }

    private void CommitSendLocked(Transfer transfer, long size, string expectedSha)
    {
        if (size != transfer.Size)
            throw new OpException("size_mismatch", "commit size does not match the source size");
        if (!transfer.EofReached || transfer.NextOffset != transfer.Size)
            throw new OpException("chunk_gap",
                $"source was not fully read (next_offset={transfer.NextOffset})");

        FileInfo info;
        try
        {
            info = new FileInfo(transfer.Path);
            if (!info.Exists) throw new OpException("source_changed", "source file disappeared");
            if (info.Length != transfer.SourceLength ||
                info.LastWriteTimeUtc != transfer.SourceLastWriteUtc ||
                info.CreationTimeUtc != transfer.SourceCreationUtc)
                throw new OpException("source_changed", "source file changed during transfer");
            if (transfer.Stream!.Length != transfer.Size)
                throw new OpException("source_changed", "source file length changed during transfer");
        }
        catch (OpException)
        {
            throw;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new OpException("source_changed", "source file changed during transfer");
        }

        var actualSha = FinishHash(transfer);
        if (!string.Equals(actualSha, expectedSha, StringComparison.Ordinal))
            throw new OpException("hash_mismatch", "sent content digest does not match");
        transfer.Sha256 = actualSha;
        CloseHandlesLocked(transfer);
    }

    // ------------------------------------------------------------ helpers

    private Transfer RequireTransferLocked(string sessionId, string transferId, string? direction)
    {
        if (!_transfers.TryGetValue(transferId, out var transfer))
            throw new OpException("transfer_not_found", "no such transfer in this session");
        if (!string.Equals(transfer.NodeRunId, _nodeRunId(), StringComparison.Ordinal) ||
            !string.Equals(transfer.SessionId, sessionId, StringComparison.Ordinal))
            throw new OpException("transfer_not_found", "no such transfer in this session");
        if (direction != null && !string.Equals(transfer.Direction, direction, StringComparison.Ordinal))
            throw new OpException("bad_request", $"transfer direction is not '{direction}'");
        return transfer;
    }

    private static void RequireActive(Transfer transfer)
    {
        if (!IsActive(transfer.Status))
            throw new OpException("transfer_busy", $"transfer is already {transfer.Status}");
    }

    private static bool IsActive(string status) =>
        status is "receiving" or "sending" or "committing";

    private void AbortLocked(Transfer transfer)
    {
        CloseHandlesLocked(transfer);
        DeleteTempLocked(transfer);
        transfer.Status = "aborted";
        transfer.ErrorCode = null;
        transfer.ErrorMessage = null;
        transfer.TerminalAtMs = AppPaths.NowMs();
    }

    private void FailLocked(Transfer transfer, string code, string message)
    {
        CloseHandlesLocked(transfer);
        DeleteTempLocked(transfer);
        transfer.Status = "failed";
        transfer.ErrorCode = code;
        transfer.ErrorMessage = message;
        transfer.TerminalAtMs = AppPaths.NowMs();
        Log.Warn($"transfer failed id={transfer.Id} code={code}");
    }

    private static void CloseHandlesLocked(Transfer transfer)
    {
        try
        {
            transfer.Stream?.Dispose();
        }
        catch
        {
            // ignore
        }
        transfer.Stream = null;
        transfer.LastReadBytes = null;
        transfer.LastReadSha = null;
        transfer.LastReadOffset = -1;
        DisposeHash(transfer);
    }

    private static void DisposeHash(Transfer transfer)
    {
        try
        {
            transfer.Hash?.Dispose();
        }
        catch
        {
            // ignore
        }
        transfer.Hash = null;
    }

    private static void DeleteTempLocked(Transfer transfer)
    {
        var tempPath = transfer.TempPath;
        transfer.TempPath = null;
        if (tempPath == null) return;
        try
        {
            if (File.Exists(tempPath)) File.Delete(tempPath);
        }
        catch
        {
            // Best effort: the target file is still unpublished.
        }
    }

    private static string FinishHash(Transfer transfer)
    {
        var hash = transfer.Hash ?? throw new OpException("io_error", "transfer digest state is missing");
        var bytes = hash.GetHashAndReset();
        DisposeHash(transfer);
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }

    private void CleanupLocked()
    {
        var now = AppPaths.NowMs();
        var runId = _nodeRunId();
        var ttlMs = (long)TerminalTtl.TotalMilliseconds;

        var remove = new List<string>();
        foreach (var transfer in _transfers.Values)
        {
            if (!string.Equals(transfer.NodeRunId, runId, StringComparison.Ordinal))
            {
                CloseHandlesLocked(transfer);
                DeleteTempLocked(transfer);
                remove.Add(transfer.Id);
                continue;
            }
            if (IsActive(transfer.Status))
            {
                if (now - transfer.LastActivityMs > (long)ActiveIdleTtl.TotalMilliseconds)
                {
                    Log.Warn($"transfer idle timeout id={transfer.Id} direction={transfer.Direction}");
                    AbortLocked(transfer);
                    transfer.ErrorCode = "timeout";
                    transfer.ErrorMessage = "no transfer activity before the idle deadline";
                }
                continue;
            }
            if (now - transfer.TerminalAtMs > ttlMs) remove.Add(transfer.Id);
        }
        foreach (var id in remove) _transfers.Remove(id);

        // Bound the retained terminal tombstones per session, then per node.
        var terminal = _transfers.Values.Where(t => !IsActive(t.Status)).ToList();
        foreach (var group in terminal.GroupBy(t => t.SessionId, StringComparer.Ordinal))
        {
            foreach (var stale in group.OrderByDescending(t => t.TerminalAtMs).Skip(MaxTerminalPerSession))
                _transfers.Remove(stale.Id);
        }
        terminal = _transfers.Values.Where(t => !IsActive(t.Status)).ToList();
        foreach (var stale in terminal.OrderByDescending(t => t.TerminalAtMs).Skip(MaxTerminalPerNode))
            _transfers.Remove(stale.Id);

        while (_transfers.Count > MaxEntries)
        {
            var oldest = _transfers.Values
                .Where(t => !IsActive(t.Status))
                .OrderBy(t => t.TerminalAtMs)
                .FirstOrDefault();
            if (oldest == null) break;
            _transfers.Remove(oldest.Id);
        }
    }

    private JsonObject BeginResult(Transfer transfer) => J.Obj(
        ("transfer_id", transfer.Id),
        ("direction", transfer.Direction),
        ("path", transfer.Path),
        ("status", transfer.Status),
        ("size", transfer.Size),
        ("next_offset", transfer.NextOffset));

    private static JsonObject CompletedResult(Transfer transfer) => J.Obj(
        ("transfer_id", transfer.Id),
        ("status", "completed"),
        ("path", transfer.Path),
        ("size", transfer.Size),
        ("sha256", transfer.Sha256 ?? ""));

    private static JsonObject StatusResult(Transfer transfer)
    {
        var result = J.Obj(
            ("transfer_id", transfer.Id),
            ("direction", transfer.Direction),
            ("status", transfer.Status),
            ("path", transfer.Path),
            ("size", transfer.Size),
            ("next_offset", transfer.NextOffset),
            ("total_size", transfer.Size));
        if (transfer.Sha256 != null) result["sha256"] = transfer.Sha256;
        if (transfer.ErrorCode != null)
        {
            result["error"] = J.Obj(("code", transfer.ErrorCode), ("message", transfer.ErrorMessage ?? ""));
        }
        return result;
    }

    // ------------------------------------------------------------ validation

    private static string RequireTransferId(JsonObject? p)
    {
        var raw = (Msg.Str(p, "transfer_id") ?? "").Trim();
        if (raw.Length == 0)
            throw new OpException("bad_request", "'transfer_id' is required");
        if (raw.Length > 128 || !raw.StartsWith("xfr_", StringComparison.Ordinal) ||
            !raw.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-'))
            throw new OpException("bad_request", "invalid transfer_id");
        return raw;
    }

    private static string RequireSha256(JsonObject? p)
    {
        var raw = (Msg.Str(p, "sha256") ?? "").Trim().ToLowerInvariant();
        if (raw.Length != 64 || !raw.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f'))
            throw new OpException("bad_request", "'sha256' must be 64 lowercase hex characters");
        return raw;
    }

    private static string Sha256Hex(ReadOnlySpan<byte> data) =>
        Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();

    /// <summary>Validate and normalize an absolute local Windows file path.</summary>
    private static string NormalizeTargetPath(string? raw)
    {
        var trimmed = (raw ?? "").Trim();
        if (trimmed.Length == 0)
            throw new OpException("bad_request", "'path' is required");
        if (trimmed.Contains('\0'))
            throw new OpException("bad_request", "path contains an invalid character");
        // Drive-relative ("C:foo"), relative paths and UNC/device paths are rejected.
        if (trimmed.StartsWith(@"\\", StringComparison.Ordinal))
            throw new OpException("bad_request", "UNC and device paths are not supported");
        if (!Path.IsPathFullyQualified(trimmed))
            throw new OpException("bad_request", "path must be an absolute Windows path");

        string full;
        try
        {
            full = Path.GetFullPath(trimmed);
        }
        catch (Exception)
        {
            throw new OpException("bad_request", "invalid path");
        }
        if (full.Length < 3 || !char.IsAsciiLetter(full[0]) || full[1] != ':' ||
            (full[2] != Path.DirectorySeparatorChar && full[2] != Path.AltDirectorySeparatorChar))
            throw new OpException("bad_request", "path must be an absolute Windows path");
        // Reject alternate data streams and other colon forms after the drive.
        if (full.IndexOf(':', 2) >= 0)
            throw new OpException("bad_request", "alternate data streams are not supported");
        if (full.EndsWith(Path.DirectorySeparatorChar) || full.EndsWith(Path.AltDirectorySeparatorChar))
            throw new OpException("bad_request", "path must name a file");

        var name = Path.GetFileName(full);
        if (name.Length == 0)
            throw new OpException("bad_request", "path must name a file");
        if (name.EndsWith('.') || name.EndsWith(' '))
            throw new OpException("bad_request", "path has a trailing dot or space");
        // Windows reserves the segment before the first dot, so both CON.txt
        // and CON.foo.bar name the CON device.
        var stem = name.Split('.')[0];
        if (ReservedDeviceNames.Any(r => string.Equals(stem, r, StringComparison.OrdinalIgnoreCase)))
            throw new OpException("bad_request", "path names a reserved device");
        return full;
    }

    private static bool TryGetAttributes(string path, out FileAttributes attributes)
    {
        try
        {
            attributes = File.GetAttributes(path);
            return true;
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            attributes = 0;
            return false;
        }
        catch (Exception)
        {
            attributes = 0;
            return false;
        }
    }

    private static bool IsLink(string path)
    {
        try
        {
            return File.ResolveLinkTarget(path, returnFinalTarget: false) != null;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static bool IsWithinDirectory(string directory, string path)
    {
        var prefix = directory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) +
                     Path.DirectorySeparatorChar;
        return path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
    }

    private static OpException MapUnexpected(Exception ex)
    {
        // Never log file content or exception messages that may embed paths.
        Log.Error($"file transfer failure type={ex.GetType().Name}");
        return ex switch
        {
            UnauthorizedAccessException => new OpException("access_denied", "access to the file was denied"),
            PathTooLongException => new OpException("bad_request", "path is too long"),
            ArgumentException => new OpException("bad_request", "invalid path"),
            IOException => new OpException("io_error", "file transfer I/O failed"),
            NotSupportedException => new OpException("bad_request", "operation is not supported for this path"),
            _ => new OpException("internal", "file transfer failed"),
        };
    }
}
