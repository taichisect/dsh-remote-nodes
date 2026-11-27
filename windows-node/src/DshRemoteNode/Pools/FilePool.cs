using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using DshRemoteNode.Net;

namespace DshRemoteNode.Pools;

/// <summary>Asynchronous filesystem operations (docs/protocol.md 4.2).</summary>
public sealed class FilePool
{
    // Keep one serialized result below the channel's 1 MiB complete-message
    // cap even when JSON escaping expands decoded text.
    private const int MaxReadBytes = 128 * 1024;
    private const int DefaultListEntries = 1000;
    private const int SearchFileCap = 1024 * 1024;
    private static readonly TimeSpan RegexTimeout = TimeSpan.FromSeconds(2);

    private static string ResolvePath(JsonObject? p, string name)
    {
        var raw = Msg.Str(p, name);
        if (string.IsNullOrWhiteSpace(raw)) throw new OpException("bad_request", $"'{name}' is required");
        try
        {
            return Path.GetFullPath(raw.Trim());
        }
        catch (Exception)
        {
            throw new OpException("bad_request", $"invalid path for '{name}'");
        }
    }

    public Task<JsonObject> ReadAsync(JsonObject? p) => Task.Run(() =>
    {
        var path = ResolvePath(p, "path");
        var offset = Msg.Long(p, "offset", 0);
        var maxBytes = Msg.Int(p, "max_bytes", 0);
        if (maxBytes <= 0) maxBytes = MaxReadBytes;
        maxBytes = Math.Clamp(maxBytes, 1, MaxReadBytes);
        if (offset < 0) offset = 0;
        if (!File.Exists(path) && !Directory.Exists(path)) throw new OpException("not_found", "path does not exist");
        if (Directory.Exists(path)) throw new OpException("bad_request", "path is a directory");
        var encoding = (Msg.Str(p, "encoding", "utf-8") ?? "utf-8").Trim().ToLowerInvariant();
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read,
            FileShare.ReadWrite | FileShare.Delete, 64 * 1024, FileOptions.SequentialScan);
        var size = fs.Length;
        if (offset >= size)
        {
            return J.Obj(("path", path), ("data", ""), ("encoding", encoding), ("eof", true), ("size", size));
        }
        fs.Seek(offset, SeekOrigin.Begin);
        var toRead = (int)Math.Min(maxBytes, size - offset);
        var buffer = new byte[toRead];
        var read = 0;
        while (read < toRead)
        {
            var n = fs.Read(buffer, read, toRead - read);
            if (n <= 0) break;
            read += n;
        }
        string data;
        if (encoding == "base64")
        {
            data = Convert.ToBase64String(buffer, 0, read);
        }
        else
        {
            encoding = "utf-8";
            data = Encoding.UTF8.GetString(buffer, 0, read);
        }
        return J.Obj(
            ("path", path),
            ("data", data),
            ("encoding", encoding),
            ("eof", offset + read >= size),
            ("size", size));
    });

    public Task<JsonObject> WriteAsync(JsonObject? p) => Task.Run(() =>
    {
        var path = ResolvePath(p, "path");
        var encoding = (Msg.Str(p, "encoding", "utf-8") ?? "utf-8").Trim().ToLowerInvariant();
        var data = Msg.Str(p, "data", "") ?? "";
        var append = Msg.Bool(p, "append", false);
        var createDirs = Msg.Bool(p, "create_dirs", true);
        byte[] bytes;
        if (encoding == "base64")
        {
            try
            {
                bytes = Convert.FromBase64String(data);
            }
            catch
            {
                throw new OpException("bad_request", "data is not valid base64");
            }
        }
        else
        {
            bytes = Encoding.UTF8.GetBytes(data);
        }
        var parent = Path.GetDirectoryName(path);
        if (createDirs && !string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
        if (append)
        {
            using var fs = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.Read);
            fs.Write(bytes, 0, bytes.Length);
        }
        else if (File.Exists(path))
        {
            // Atomic overwrite: temp file in the same directory then move.
            var dir = parent ?? Directory.GetCurrentDirectory();
            var tmp = Path.Combine(dir, "." + Path.GetFileName(path) + "." + Guid.NewGuid().ToString("n")[..8] + ".tmp");
            try
            {
                File.WriteAllBytes(tmp, bytes);
                File.Move(tmp, path, overwrite: true);
            }
            finally
            {
                try
                {
                    if (File.Exists(tmp)) File.Delete(tmp);
                }
                catch
                {
                    // ignore
                }
            }
        }
        else
        {
            File.WriteAllBytes(path, bytes);
        }
        return J.Obj(("path", path), ("bytes_written", bytes.Length));
    });

    public Task<JsonObject> ListAsync(JsonObject? p) => Task.Run(() =>
    {
        var path = ResolvePath(p, "path");
        if (!Directory.Exists(path))
        {
            if (File.Exists(path)) throw new OpException("bad_request", "path is a file");
            throw new OpException("not_found", "directory does not exist");
        }
        var recursive = Msg.Bool(p, "recursive", false);
        var maxEntries = Msg.Int(p, "max_entries", DefaultListEntries);
        if (maxEntries <= 0) maxEntries = DefaultListEntries;
        maxEntries = Math.Clamp(maxEntries, 1, 100_000);
        var entries = new JsonArray();
        var truncated = false;
        var options = new EnumerationOptions
        {
            RecurseSubdirectories = recursive,
            IgnoreInaccessible = true,
            ReturnSpecialDirectories = false,
            AttributesToSkip = 0,
        };
        try
        {
            foreach (var item in new DirectoryInfo(path).EnumerateFileSystemInfos("*", options))
            {
                if (entries.Count >= maxEntries)
                {
                    truncated = true;
                    break;
                }
                entries.Add(EntryToJson(item));
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            throw new OpException("io_error", "failed to enumerate directory");
        }
        return J.Obj(("path", path), ("entries", entries), ("truncated", truncated));
    });

    private static JsonObject EntryToJson(FileSystemInfo item)
    {
        string type;
        long size = 0;
        try
        {
            var attrs = item.Attributes;
            if ((attrs & FileAttributes.ReparsePoint) != 0) type = "symlink";
            else if ((attrs & FileAttributes.Directory) != 0) type = "dir";
            else type = "file";
            if (type == "file" && item is FileInfo fi) size = fi.Length;
        }
        catch
        {
            type = "other";
        }
        var mtime = 0L;
        try
        {
            mtime = new DateTimeOffset(item.LastWriteTimeUtc).ToUnixTimeMilliseconds();
        }
        catch
        {
            // ignore
        }
        return J.Obj(
            ("name", item.Name),
            ("path", item.FullName),
            ("type", type),
            ("size", size),
            ("mtime_ms", mtime));
    }

    public Task<JsonObject> StatAsync(JsonObject? p) => Task.Run(() =>
    {
        var path = ResolvePath(p, "path");
        FileSystemInfo info;
        if (File.Exists(path)) info = new FileInfo(path);
        else if (Directory.Exists(path)) info = new DirectoryInfo(path);
        else throw new OpException("not_found", "path does not exist");
        string type;
        long size = 0;
        FileAttributes attrs;
        try
        {
            attrs = info.Attributes;
            if ((attrs & FileAttributes.ReparsePoint) != 0) type = "symlink";
            else if ((attrs & FileAttributes.Directory) != 0) type = "dir";
            else type = "file";
            if (info is FileInfo fi) size = fi.Length;
        }
        catch
        {
            attrs = 0;
            type = "other";
        }
        var attrNames = new List<string>();
        if (attrs.HasFlag(FileAttributes.ReadOnly)) attrNames.Add("ReadOnly");
        if (attrs.HasFlag(FileAttributes.Hidden)) attrNames.Add("Hidden");
        if (attrs.HasFlag(FileAttributes.System)) attrNames.Add("System");
        if (attrs.HasFlag(FileAttributes.Directory)) attrNames.Add("Directory");
        if (attrs.HasFlag(FileAttributes.Archive)) attrNames.Add("Archive");
        if (attrs.HasFlag(FileAttributes.ReparsePoint)) attrNames.Add("ReparsePoint");
        return J.Obj(
            ("path", path),
            ("type", type),
            ("size", size),
            ("mtime_ms", new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeMilliseconds()),
            ("created_ms", new DateTimeOffset(info.CreationTimeUtc).ToUnixTimeMilliseconds()),
            ("attributes", string.Join(",", attrNames)));
    });

    public Task<JsonObject> MkdirAsync(JsonObject? p) => Task.Run(() =>
    {
        var path = ResolvePath(p, "path");
        var recursive = Msg.Bool(p, "recursive", true);
        var existed = Directory.Exists(path);
        if (!existed) Directory.CreateDirectory(path);
        else if (!recursive) throw new OpException("io_error", "directory already exists");
        return J.Obj(("path", path), ("created", !existed));
    });

    public Task<JsonObject> MoveAsync(JsonObject? p) => Task.Run(() =>
    {
        var from = ResolvePath(p, "from");
        var to = ResolvePath(p, "to");
        var overwrite = Msg.Bool(p, "overwrite", false);
        if (Directory.Exists(from))
        {
            if (Directory.Exists(to) && !overwrite) throw new OpException("io_error", "destination exists");
            var parent = Path.GetDirectoryName(to);
            if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
            Directory.Move(from, to);
        }
        else if (File.Exists(from))
        {
            var parent = Path.GetDirectoryName(to);
            if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
            File.Move(from, to, overwrite);
        }
        else
        {
            throw new OpException("not_found", "source does not exist");
        }
        return J.Obj(("from", from), ("to", to));
    });

    public Task<JsonObject> DeleteAsync(JsonObject? p) => Task.Run(() =>
    {
        var path = ResolvePath(p, "path");
        var recursive = Msg.Bool(p, "recursive", false);
        if (Directory.Exists(path))
        {
            if (!recursive)
            {
                Directory.Delete(path, false);
            }
            else
            {
                DeleteDirectoryNoFollow(path);
            }
        }
        else if (File.Exists(path))
        {
            File.Delete(path);
        }
        else
        {
            throw new OpException("not_found", "path does not exist");
        }
        return J.Obj(("path", path), ("deleted", true));
    });

    /// <summary>Recursive delete that never follows symlinks/junctions.</summary>
    private static void DeleteDirectoryNoFollow(string dir)
    {
        var di = new DirectoryInfo(dir);
        if ((di.Attributes & FileAttributes.ReparsePoint) != 0)
        {
            // A link: remove the link itself only.
            Directory.Delete(dir, false);
            return;
        }
        foreach (var entry in di.EnumerateFileSystemInfos())
        {
            if (entry is DirectoryInfo sub)
            {
                if ((sub.Attributes & FileAttributes.ReparsePoint) != 0) Directory.Delete(sub.FullName, false);
                else DeleteDirectoryNoFollow(sub.FullName);
            }
            else
            {
                try
                {
                    var attrs = entry.Attributes;
                    if ((attrs & FileAttributes.ReadOnly) != 0) entry.Attributes = attrs & ~FileAttributes.ReadOnly;
                }
                catch
                {
                    // ignore
                }
                File.Delete(entry.FullName);
            }
        }
        Directory.Delete(dir, false);
    }

    public Task<JsonObject> SearchAsync(JsonObject? p) => Task.Run(() =>
    {
        var root = ResolvePath(p, "path");
        var pattern = Msg.Str(p, "pattern") ?? throw new OpException("bad_request", "'pattern' is required");
        var glob = Msg.Str(p, "glob", "*") ?? "*";
        var maxMatches = Msg.Int(p, "max_matches", 200);
        if (maxMatches <= 0) maxMatches = 200;
        maxMatches = Math.Clamp(maxMatches, 1, 5000);

        Regex regex;
        try
        {
            regex = new Regex(pattern, RegexOptions.Compiled, RegexTimeout);
        }
        catch (ArgumentException)
        {
            throw new OpException("bad_request", "invalid regular expression");
        }

        var searchRoot = Directory.Exists(root)
            ? root
            : Path.GetDirectoryName(root) ?? Directory.GetCurrentDirectory();
        var searchGlob = Directory.Exists(root) ? glob : (Path.GetFileName(root).Length > 0 ? Path.GetFileName(root) : glob);

        var matches = new JsonArray();
        var truncated = false;
        var options = new EnumerationOptions
        {
            RecurseSubdirectories = true,
            IgnoreInaccessible = true,
            AttributesToSkip = 0,
        };
        try
        {
            foreach (var file in Directory.EnumerateFiles(searchRoot, searchGlob, options))
            {
                if (matches.Count >= maxMatches)
                {
                    truncated = true;
                    break;
                }
                if (!IsProbablyText(file)) continue;
                var lineNo = 0;
                foreach (var line in EnumerateLines(file, SearchFileCap))
                {
                    lineNo++;
                    string text;
                    try
                    {
                        var m = regex.Match(line);
                        if (!m.Success) continue;
                        text = line.Length > 2000 ? line[..2000] : line;
                    }
                    catch (RegexMatchTimeoutException)
                    {
                        throw new OpException("timeout", "regular expression timed out");
                    }
                    matches.Add(J.Obj(("path", file), ("line", lineNo), ("text", text)));
                    if (matches.Count >= maxMatches)
                    {
                        truncated = true;
                        break;
                    }
                }
                if (truncated) break;
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Keep partial results: personal node over arbitrary trees, inaccessible
            // directories are normal.
            truncated = true;
        }
        return J.Obj(("matches", matches), ("truncated", truncated));
    });

    private static bool IsProbablyText(string path)
    {
        try
        {
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var buffer = new byte[4096];
            var read = fs.Read(buffer, 0, buffer.Length);
            for (var i = 0; i < read; i++)
                if (buffer[i] == 0)
                    return false;
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static IEnumerable<string> EnumerateLines(string path, int maxBytes)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete,
            64 * 1024, FileOptions.SequentialScan);
        using var reader = new StreamReader(fs, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        long consumed = 0;
        while (consumed < maxBytes)
        {
            var line = reader.ReadLine();
            if (line == null) yield break;
            consumed += line.Length + 2;
            yield return line;
        }
    }
}
