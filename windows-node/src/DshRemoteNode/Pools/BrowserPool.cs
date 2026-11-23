using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json.Nodes;
using DshRemoteNode.Browser;
using DshRemoteNode.Net;
using DshRemoteNode.Pools;
using Microsoft.Win32;

namespace DshRemoteNode.Browser;

/// <summary>
/// Browser capability: routes browser.* ops to the extension over the bridge,
/// serializes per tab, tracks tab provenance and owns the managed Chrome.
/// </summary>
public sealed class BrowserPool : IDisposable
{
    private static readonly TimeSpan TabLockTimeout = TimeSpan.FromSeconds(15);

    private readonly BrowserBridge _bridge;
    private readonly Func<NodeSettings> _settings;
    private readonly Action<NodeSettings> _saveSettings;
    private readonly JobObject _job;
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _tabLocks = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, string> _provenance = new(StringComparer.Ordinal);
    private readonly object _gate = new();
    private Process? _managedProcess;
    private bool _disposed;
    private bool _bridgeAvailable;

    public BrowserPool(BrowserBridge bridge, Func<NodeSettings> settings, Action<NodeSettings> saveSettings, JobObject job)
    {
        _bridge = bridge;
        _settings = settings;
        _saveSettings = saveSettings;
        _job = job;
        _bridge.StateChanged += () => StateChanged?.Invoke();
        _bridge.BrowserEvent += (_, _) => StateChanged?.Invoke();
    }

    public event Action? StateChanged;

    public BrowserBridge Bridge => _bridge;

    public bool BridgeAvailable => _bridgeAvailable;

    public async Task StartAsync()
    {
        var settings = _settings();
        try
        {
            await _bridge.StartAsync(settings.Bridge.Port).ConfigureAwait(false);
            _bridgeAvailable = true;
            if (_bridge.Port != settings.Bridge.Port)
            {
                settings.Bridge.Port = _bridge.Port;
                _saveSettings(settings);
                Log.Info($"browser bridge moved to port {_bridge.Port}");
            }
        }
        catch (Exception ex)
        {
            _bridgeAvailable = false;
            if (ex is OpException op)
                Log.Warn($"browser bridge unavailable: {op.Code}");
            else
                Log.Exception("browser bridge start", ex);
        }
    }

    public JsonObject Status()
    {
        var snapshot = _bridge.StatusSnapshot();
        snapshot["bridge_port"] = _bridge.Port;
        snapshot["browser_mode"] = _settings().BrowserMode;
        return snapshot;
    }

    public JsonObject BrowserStateJson() => J.Obj(
        ("bridge_port", _bridge.Port > 0 ? _bridge.Port : _settings().Bridge.Port),
        ("extension_connected", _bridge.ExtensionConnected));

    // ------------------------------------------------------------ ops

    /// <summary>
    /// Browser capability is attach-oriented: the user installs the DSH Browser
    /// Bridge extension once in their own browser; the node only waits for the
    /// extension to register on the loopback bridge. When nothing is attached,
    /// auto mode may launch the configured browser (never installing the
    /// extension) and then waits for a registration.
    /// </summary>
    public async Task<JsonObject> EnsureAsync(JsonObject? p)
    {
        var launch = Msg.Bool(p, "launch", true);
        var timeoutMs = Msg.Int(p, "timeout_ms", 15000);
        timeoutMs = Math.Clamp(timeoutMs, 1000, 120000);
        if (_bridge.ExtensionConnected) return J.Obj(("extension_connected", true), ("launched", false));
        if (!launch) return J.Obj(("extension_connected", false), ("launched", false));
        if (string.Equals(_settings().BrowserMode, "attach_only", StringComparison.OrdinalIgnoreCase))
            return J.Obj(("extension_connected", false), ("launched", false));

        if (!EnsureExtensionFolderAvailable())
            throw new OpException("extension_unavailable", NoExtensionHint);
        var launched = LaunchBrowser();
        if (!launched)
            throw new OpException("extension_unavailable", "could not launch a browser; " + NoExtensionHint);
        var deadline = Environment.TickCount64 + timeoutMs;
        while (Environment.TickCount64 < deadline)
        {
            if (_bridge.ExtensionConnected)
                return J.Obj(("extension_connected", true), ("launched", true));
            await Task.Delay(150).ConfigureAwait(false);
        }
        throw new OpException("extension_unavailable", NoExtensionHint);
    }

    private const string NoExtensionHint =
        "浏览器扩展未连接：请在浏览器中安装 DSH Browser Bridge 扩展（chrome://extensions → 开发者模式 → 加载已解压的扩展程序）并保持浏览器打开";

    /// <summary>
    /// The extension sources are delivered separately (build/dsh-browser-bridge).
    /// Auto mode only needs them to print a useful error message, so report
    /// availability from the exe directory / env override.
    /// </summary>
    private static bool EnsureExtensionFolderAvailable()
    {
        if (Environment.GetEnvironmentVariable("DSHNODE_MANAGED_EXT") == "1") return ResolveExtensionSource() != null;
        return true;
    }

    public async Task<JsonObject> TabsAsync(JsonObject? p, CancellationToken ct)
    {
        // Refresh from the extension when connected; fall back to cached tabs.
        if (_bridge.ExtensionConnected)
        {
            try
            {
                await _bridge.CommandAsync("tab.list", new JsonObject(), 8000, ct).ConfigureAwait(false);
            }
            catch (OpException)
            {
                // keep cached view
            }
        }
        var snapshot = _bridge.StatusSnapshot();
        return J.Obj(("browsers", snapshot["browsers"]?.DeepClone() ?? new JsonArray()));
    }

    public async Task<JsonObject> OpenAsync(string sessionId, JsonObject? p, CancellationToken ct)
    {
        var url = Msg.Str(p, "url") ?? throw new OpException("bad_request", "url is required");
        var active = Msg.Bool(p, "active", true);
        var paramsObj = J.Obj(("url", url), ("active", active));
        var result = await _bridge.CommandAsync("tab.open", paramsObj, 30000, ct).ConfigureAwait(false);
        var tabId = Msg.Long(result, "tab_id", Msg.Long(Msg.Obj(result, "tab") ?? result, "tab_id", -1));
        if (tabId < 0) throw new OpException("internal", "extension did not return a tab id");
        var browserId = _bridge.ExtensionBrowserId ?? "";
        _bridge.TabOpened(tabId, Msg.Str(result, "url") ?? url, Msg.Str(result, "title") ?? "");
        _provenance[$"{browserId}:{tabId}"] = "node";
        return J.Obj(("tab_id", tabId), ("browser_id", browserId), ("url", Msg.Str(result, "url") ?? url));
    }

    public async Task<JsonObject> CloseAsync(string sessionId, JsonObject? p, CancellationToken ct)
    {
        var tabId = RequireTabId(p);
        var browserId = _bridge.ExtensionBrowserId ?? "";
        var result = await WithTabLock(browserId, tabId, () =>
            _bridge.CommandAsync("tab.close", J.Obj(("tab_id", tabId)), 30000, ct)).ConfigureAwait(false);
        _bridge.TabClosed(tabId);
        _provenance.TryRemove($"{browserId}:{tabId}", out _);
        _ = result;
        return J.Obj(("closed", true));
    }

    public Task<JsonObject> NavigateAsync(string sessionId, JsonObject? p, CancellationToken ct)
    {
        var tabId = RequireTabId(p);
        var url = Msg.Str(p, "url") ?? throw new OpException("bad_request", "url is required");
        var waitMs = Msg.Int(p, "wait_ms", 15000);
        var browserId = _bridge.ExtensionBrowserId ?? "";
        return WithTabLock(browserId, tabId, async () =>
        {
            var result = await _bridge.CommandAsync("tab.navigate",
                J.Obj(("tab_id", tabId), ("url", url), ("wait_ms", waitMs)), 60000, ct).ConfigureAwait(false);
            return J.Obj(
                ("tab_id", tabId),
                ("url", Msg.Str(result, "url") ?? url),
                ("status", Msg.Str(result, "status") ?? "complete"));
        });
    }

    public Task<JsonObject> SnapshotAsync(string sessionId, JsonObject? p, CancellationToken ct)
    {
        var tabId = RequireTabId(p);
        var browserId = _bridge.ExtensionBrowserId ?? "";
        return WithTabLock(browserId, tabId, async () =>
        {
            var commandParams = J.Obj(("tab_id", tabId));
            if (p != null)
            {
                foreach (var key in new[] { "include_text", "max_chars", "max_elements" })
                {
                    if (p.TryGetPropertyValue(key, out var v) && v != null) commandParams[key] = v.DeepClone();
                }
            }
            var result = await _bridge.CommandAsync("tab.snapshot", commandParams, 60000, ct).ConfigureAwait(false);
            var o = result.DeepClone().AsObject();
            o["tab_id"] = tabId;
            if (!o.ContainsKey("url")) o["url"] = "";
            if (!o.ContainsKey("title")) o["title"] = "";
            return o;
        });
    }

    public Task<JsonObject> ClickAsync(string sessionId, JsonObject? p, CancellationToken ct)
    {
        var tabId = RequireTabId(p);
        var browserId = _bridge.ExtensionBrowserId ?? "";
        return WithTabLock(browserId, tabId, async () =>
        {
            var commandParams = J.Obj(("tab_id", tabId));
            Copy(p, commandParams, "ref", "selector", "x", "y", "button", "click_count");
            return await _bridge.CommandAsync("page.click", commandParams, 60000, ct).ConfigureAwait(false);
        });
    }

    public Task<JsonObject> TypeAsync(string sessionId, JsonObject? p, CancellationToken ct)
    {
        var tabId = RequireTabId(p);
        var text = Msg.Str(p, "text") ?? throw new OpException("bad_request", "text is required");
        var browserId = _bridge.ExtensionBrowserId ?? "";
        return WithTabLock(browserId, tabId, async () =>
        {
            var commandParams = J.Obj(("tab_id", tabId), ("text", text));
            Copy(p, commandParams, "ref", "selector", "clear", "submit");
            return await _bridge.CommandAsync("page.type", commandParams, 60000, ct).ConfigureAwait(false);
        });
    }

    public Task<JsonObject> KeyAsync(string sessionId, JsonObject? p, CancellationToken ct)
    {
        var tabId = RequireTabId(p);
        var key = Msg.Str(p, "key") ?? throw new OpException("bad_request", "key is required");
        var browserId = _bridge.ExtensionBrowserId ?? "";
        return WithTabLock(browserId, tabId, async () =>
        {
            var commandParams = J.Obj(("tab_id", tabId), ("key", key));
            Copy(p, commandParams, "modifiers");
            return await _bridge.CommandAsync("page.key", commandParams, 60000, ct).ConfigureAwait(false);
        });
    }

    public Task<JsonObject> EvalAsync(string sessionId, JsonObject? p, CancellationToken ct)
    {
        var tabId = RequireTabId(p);
        var expression = Msg.Str(p, "expression") ?? throw new OpException("bad_request", "expression is required");
        var browserId = _bridge.ExtensionBrowserId ?? "";
        return WithTabLock(browserId, tabId, async () =>
        {
            var commandParams = J.Obj(
                ("tab_id", tabId),
                ("expression", expression),
                ("await_promise", Msg.Bool(p, "await_promise", true)));
            return await _bridge.CommandAsync("page.eval", commandParams, 60000, ct).ConfigureAwait(false);
        });
    }

    public Task<JsonObject> ScreenshotAsync(string sessionId, JsonObject? p, CancellationToken ct)
    {
        var tabId = RequireTabId(p);
        var format = Msg.Str(p, "format", "png") ?? "png";
        var quality = Msg.Int(p, "quality", 85);
        var browserId = _bridge.ExtensionBrowserId ?? "";
        return WithTabLock(browserId, tabId, async () =>
        {
            var result = await _bridge.CommandAsync("tab.screenshot",
                J.Obj(("tab_id", tabId), ("format", format), ("quality", quality)), 60000, ct).ConfigureAwait(false);
            return result;
        });
    }

    public Task<JsonObject> WaitAsync(string sessionId, JsonObject? p, CancellationToken ct)
    {
        var tabId = RequireTabId(p);
        var forKind = Msg.Str(p, "for") ?? throw new OpException("bad_request", "'for' is required");
        var browserId = _bridge.ExtensionBrowserId ?? "";
        return WithTabLock(browserId, tabId, async () =>
        {
            var commandParams = J.Obj(("tab_id", tabId), ("for", forKind));
            Copy(p, commandParams, "selector", "text", "url_pattern", "timeout_ms");
            return await _bridge.CommandAsync("tab.wait", commandParams, 120000, ct).ConfigureAwait(false);
        });
    }

    private static void Copy(JsonObject? from, JsonObject to, params string[] keys)
    {
        if (from == null) return;
        foreach (var key in keys)
        {
            if (from.TryGetPropertyValue(key, out var v) && v != null) to[key] = v.DeepClone();
        }
    }

    private static long RequireTabId(JsonObject? p)
    {
        var tabId = Msg.Long(p, "tab_id", -1);
        if (tabId < 0) throw new OpException("bad_request", "tab_id is required");
        return tabId;
    }

    private bool EnsureExtension()
    {
        if (!_bridgeAvailable)
            throw new OpException("browser_unavailable", "browser bridge is not running");
        if (!_bridge.ExtensionConnected)
            throw new OpException("extension_unavailable", "no Chrome extension is connected");
        return true;
    }

    private async Task<JsonObject> WithTabLock(string browserId, long tabId, Func<Task<JsonObject>> action)
    {
        EnsureExtension();
        if (!_bridge.HasTab(tabId))
            throw new OpException("tab_not_found", "no tab with this id");
        var key = $"{browserId}:{tabId}";
        var sem = _tabLocks.GetOrAdd(key, _ => new SemaphoreSlim(1, 1));
        if (!await sem.WaitAsync(TabLockTimeout).ConfigureAwait(false))
            throw new OpException("tab_busy", "another operation on this tab is in progress");
        try
        {
            return await action().ConfigureAwait(false);
        }
        finally
        {
            sem.Release();
        }
    }

    // ------------------------------------------------------------ provenance / release

    public JsonObject ReleaseAll(string sessionId)
    {
        return CloseNodeTabs();
    }

    private JsonObject CloseNodeTabs()
    {
        var closed = 0;
        foreach (var key in _provenance.Keys.ToList())
        {
            if (_provenance.TryRemove(key, out var kind) && kind == "node")
            {
                var parts = key.Split(':');
                if (parts.Length == 2 && long.TryParse(parts[1], out var tabId))
                {
                    try
                    {
                        var t = _bridge.CommandAsync("tab.close", J.Obj(("tab_id", tabId)), 5000);
                        t.Wait(5000);
                        closed++;
                    }
                    catch (Exception)
                    {
                        // extension may be gone
                    }
                    _bridge.TabClosed(tabId);
                }
            }
        }
        return J.Obj(("tabs", closed), ("shells", 0), ("tasks", 0));
    }

    public void DetachUserTabs()
    {
        foreach (var key in _provenance.Keys.ToList())
            if (_provenance.TryGetValue(key, out var kind) && kind == "user")
                _provenance.TryRemove(key, out _);
    }

    // ------------------------------------------------------------ managed browser

    /// <summary>
    /// Launch the configured browser without installing anything into it: the
    /// user's own profile is used unless settings.browser_profile_dir is set.
    /// The process tree is owned by the node and terminated on exit.
    /// When DSHNODE_MANAGED_EXT=1 (test/dev only) a staged extension folder is
    /// loaded with --load-extension as well; Chrome 137+ ignores that switch.
    /// </summary>
    private bool LaunchBrowser()
    {
        lock (_gate)
        {
            if (_disposed) return false;
            if (_managedProcess is { HasExited: false }) return true;
            var port = _bridge.Port;
            if (port == 0) return false;
            var settings = _settings();
            var browser = ResolveBrowserPath();
            if (browser == null)
            {
                Log.Warn("browser.ensure: chrome.exe not found");
                return false;
            }
            var args = new List<string>();
            var legacyManagedExt = Environment.GetEnvironmentVariable("DSHNODE_MANAGED_EXT") == "1";
            var profileDir = settings.BrowserProfileDir;
            if (!string.IsNullOrWhiteSpace(profileDir))
            {
                try
                {
                    Directory.CreateDirectory(profileDir);
                    args.Add($"--user-data-dir=\"{profileDir}\"");
                }
                catch (Exception ex)
                {
                    Log.Exception("browser profile dir", ex);
                }
            }
            if (legacyManagedExt)
            {
                var extensionSource = ResolveExtensionSource();
                if (extensionSource == null) return false;
                try
                {
                    var managedExt = PrepareManagedExtension(extensionSource, port, settings.Bridge.Token);
                    args.Add($"--load-extension=\"{managedExt}\"");
                }
                catch (Exception ex)
                {
                    Log.Exception("managed extension staging", ex);
                    return false;
                }
            }
            args.Add("--no-first-run");
            args.Add("--no-default-browser-check");
            args.Add("--disable-session-crashed-bubble");
            args.Add("--new-window");
            args.Add("about:blank");
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = browser,
                    Arguments = string.Join(' ', args),
                    UseShellExecute = false,
                    CreateNoWindow = false,
                };
                var process = Process.Start(psi);
                if (process == null) return false;
                _job.Assign(process);
                _managedProcess = process;
                Log.Info($"browser launched pid={process.Id} legacy_ext={legacyManagedExt}");
                return true;
            }
            catch (Exception ex)
            {
                Log.Exception("browser launch", ex);
                return false;
            }
        }
    }

    /// <summary>
    /// Copy the shipped extension to %LOCALAPPDATA%\DshRemoteNode\managed-ext and
    /// write bridge-config.json so the extension can auto-configure.
    /// </summary>
    private string PrepareManagedExtension(string source, int port, string token)
    {
        var target = Path.Combine(AppPaths.DataDir, "managed-ext");
        StageDirectory(source, target);
        var config = new JsonObject
        {
            ["host"] = "127.0.0.1",
            ["port"] = port,
            ["token"] = token,
        };
        File.WriteAllText(Path.Combine(target, "bridge-config.json"),
            config.ToJsonString(new System.Text.Json.JsonSerializerOptions { WriteIndented = true }));
        return target;
    }

    private static void StageDirectory(string source, string target)
    {
        Directory.CreateDirectory(target);
        foreach (var file in Directory.EnumerateFiles(source, "*", SearchOption.AllDirectories))
        {
            var rel = Path.GetRelativePath(source, file);
            var dest = Path.Combine(target, rel);
            var dir = Path.GetDirectoryName(dest);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            try
            {
                File.Copy(file, dest, overwrite: true);
            }
            catch (Exception ex)
            {
                Log.Exception($"stage extension file {rel}", ex);
            }
        }
    }

    private static string? ResolveExtensionSource()
    {
        var env = Environment.GetEnvironmentVariable("DSHNODE_EXTENSION_DIR");
        var candidates = new List<string>();
        if (!string.IsNullOrWhiteSpace(env)) candidates.Add(env);
        candidates.Add(AppPaths.ChromeExtensionDir);
        // Dev fallback: repo layout windows-node/src/DshRemoteNode/bin/... -> ../../../../../chrome-extension
        try
        {
            var dir = new DirectoryInfo(AppPaths.ExeDir);
            for (var i = 0; i < 6 && dir != null; i++, dir = dir.Parent)
                candidates.Add(Path.Combine(dir.FullName, "chrome-extension"));
        }
        catch
        {
            // ignore
        }
        foreach (var candidate in candidates)
        {
            if (File.Exists(Path.Combine(candidate, "manifest.json"))) return candidate;
        }
        return null;
    }

    private string? ResolveBrowserPath()
    {
        var configured = _settings().ChromePath;
        if (!string.IsNullOrWhiteSpace(configured) && File.Exists(configured)) return configured;
        var candidates = new List<string>();
        foreach (var hive in new[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
        {
            try
            {
                using var key = RegistryKey.OpenBaseKey(hive, RegistryView.Default)
                    .OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe");
                var path = key?.GetValue(null) as string;
                if (!string.IsNullOrWhiteSpace(path)) candidates.Add(path.Trim('"'));
            }
            catch
            {
                // ignore
            }
        }
        var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        var pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        candidates.Add(Path.Combine(pf, "Google", "Chrome", "Application", "chrome.exe"));
        candidates.Add(Path.Combine(pf86, "Google", "Chrome", "Application", "chrome.exe"));
        candidates.Add(Path.Combine(local, "Google", "Chrome", "Application", "chrome.exe"));
        candidates.Add(Path.Combine(pf86, "Microsoft", "Edge", "Application", "msedge.exe"));
        candidates.Add(Path.Combine(pf, "Microsoft", "Edge", "Application", "msedge.exe"));
        candidates.Add(Path.Combine(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"));
        foreach (var candidate in candidates)
        {
            try
            {
                if (File.Exists(candidate)) return candidate;
            }
            catch
            {
                // ignore
            }
        }
        return null;
    }

    public void DetectProvenanceFromExtension()
    {
        var browserId = _bridge.ExtensionBrowserId ?? "";
        foreach (var tab in _bridge.CurrentTabs)
        {
            var key = $"{browserId}:{tab.TabId}";
            _provenance.TryAdd(key, "user");
        }
    }

    public void TerminateManagedBrowser()
    {
        Process? process;
        lock (_gate)
        {
            process = _managedProcess;
            _managedProcess = null;
        }
        if (process == null) return;
        try
        {
            if (!process.HasExited)
            {
                var psi = new ProcessStartInfo
                {
                    FileName = Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
                    Arguments = $"/T /F /PID {process.Id}",
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                using var killer = Process.Start(psi);
                killer?.WaitForExit(5000);
            }
        }
        catch (Exception ex)
        {
            Log.Exception("managed browser terminate", ex);
        }
        try
        {
            process.Dispose();
        }
        catch
        {
            // ignore
        }
    }

    public void Dispose()
    {
        lock (_gate) _disposed = true;
        try
        {
            CloseNodeTabs();
        }
        catch
        {
            // ignore
        }
        TerminateManagedBrowser();
        try
        {
            Task.Run(async () => await _bridge.DisposeAsync().ConfigureAwait(false)).Wait(2000);
        }
        catch
        {
            // ignore
        }
    }
}
