using System.Diagnostics;
using System.Text.Json.Nodes;

namespace DshRemoteNode.Terminal;

/// <summary>
/// Detects the terminal profiles this Windows node can launch and resolves the
/// active one from settings. Detection is local metadata only: no profile runs
/// until a shell is opened.
/// </summary>
public sealed class TerminalCatalog
{
    private readonly object _gate = new();
    private readonly List<TerminalProfile> _profiles = new();
    private readonly bool _testMode;
    private string _activeId = "";
    private bool _probed;

    public TerminalCatalog(NodeSettings settings, bool testMode = false)
    {
        _testMode = testMode;
        Detect();
        SetActive(_testMode ? "cmd" : settings.Terminal.ProfileId);
    }

    /// <summary>Raised when a background version probe updates a profile.</summary>
    public event Action? VersionsChanged;

    /// <summary>Current profile list (a snapshot).</summary>
    public List<TerminalProfile> Profiles
    {
        get
        {
            lock (_gate) return _profiles.ToList();
        }
    }

    /// <summary>Active profile, or the built-in cmd fallback.</summary>
    public TerminalProfile Active
    {
        get
        {
            lock (_gate)
            {
                return FindLocked(_activeId) ?? FindTypeLocked(TerminalType.Cmd) ?? _profiles[0];
            }
        }
    }

    /// <summary>Active profile id as stored in settings.</summary>
    public string ActiveId
    {
        get
        {
            lock (_gate) return _activeId;
        }
    }

    /// <summary>
    /// The profile a new shell should use. A Host that does not advertise
    /// terminal-profile support keeps the protocol-v1 cmd behavior.
    /// </summary>
    public TerminalProfile Effective(bool hostSupportsProfiles, out string? degraded)
    {
        lock (_gate)
        {
            if (_testMode)
            {
                degraded = null;
                return FindTypeLocked(TerminalType.Cmd) ?? _profiles[0];
            }
            var active = FindLocked(_activeId) ?? FindTypeLocked(TerminalType.Cmd) ?? _profiles[0];
            if (active.Type != TerminalType.Cmd && !hostSupportsProfiles)
            {
                degraded = "host_unsupported";
                return FindTypeLocked(TerminalType.Cmd) ?? active;
            }
            degraded = null;
            return active;
        }
    }

    /// <summary>Active descriptor for hello/node.info/state_changed.</summary>
    public JsonObject ActiveJson(bool hostSupportsProfiles)
    {
        var profile = Effective(hostSupportsProfiles, out var degraded);
        return profile.ToActiveJson(degraded);
    }

    /// <summary>Profile list for node.info and diagnostics.</summary>
    public JsonArray ListJson()
    {
        var array = new JsonArray();
        foreach (var profile in Profiles) array.Add(profile.ToListJson());
        return array;
    }

    /// <summary>Select an available profile; returns false for unknown/unavailable ids.</summary>
    public bool SetActive(string profileId)
    {
        lock (_gate)
        {
            if (_testMode)
            {
                _activeId = _profiles.First(profile => profile.Type == TerminalType.Cmd).Id;
                return true;
            }
            var profile = FindLocked(profileId);
            if (profile == null || !profile.Available) return false;
            _activeId = profile.Id;
            return true;
        }
    }

    /// <summary>Re-check executables without resetting a known version.</summary>
    public void RefreshDetection()
    {
        lock (_gate)
        {
            foreach (var profile in _profiles)
            {
                var exists = File.Exists(profile.Executable);
                profile.Available = exists;
                if (!exists)
                {
                    profile.Version = null;
                    profile.UnavailableReason = "not_found";
                }
                else if (profile.UnavailableReason == "not_found")
                {
                    profile.UnavailableReason = null;
                }
            }
            if (FindLocked(_activeId) is not { Available: true })
            {
                _activeId = FindTypeLocked(TerminalType.PowerShell)?.Id
                    ?? FindTypeLocked(TerminalType.Cmd)?.Id
                    ?? _profiles[0].Id;
            }
        }
    }

    /// <summary>Probe PowerShell's version once; failures leave the profile usable with version null.</summary>
    public async Task ProbeAsync(CancellationToken ct)
    {
        TerminalProfile? profile;
        lock (_gate)
        {
            if (_probed) return;
            _probed = true;
            profile = FindTypeLocked(TerminalType.PowerShell);
            if (profile == null || !profile.Available) return;
        }

        string? version = null;
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = profile.Executable,
                Arguments = "-NoLogo -NoProfile -NonInteractive -Command \"$PSVersionTable.PSVersion.ToString()\"",
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            using var process = Process.Start(psi);
            if (process != null)
            {
                var stdout = process.StandardOutput.ReadToEndAsync(ct);
                var stderr = process.StandardError.ReadToEndAsync(ct);
                if (!process.WaitForExit(5000))
                {
                    try { process.Kill(entireProcessTree: true); } catch { /* already gone */ }
                }
                else
                {
                    var text = (await stdout.ConfigureAwait(false)).Trim();
                    _ = await stderr.ConfigureAwait(false);
                    if (text.Length is > 0 and <= 64) version = text;
                }
            }
        }
        catch (Exception ex)
        {
            Log.Debug($"terminal version probe failed: {ex.GetType().Name}");
        }

        if (version != null)
        {
            var changed = false;
            lock (_gate)
            {
                var current = FindTypeLocked(TerminalType.PowerShell);
                if (current != null && current.Version != version)
                {
                    current.Version = version;
                    current.Label = "Windows PowerShell " + version;
                    changed = true;
                }
            }
            if (changed) VersionsChanged?.Invoke();
        }
    }

    private void Detect()
    {
        lock (_gate)
        {
            _profiles.Clear();
            var cmdPath = Environment.GetEnvironmentVariable("COMSPEC");
            if (string.IsNullOrWhiteSpace(cmdPath) || !File.Exists(cmdPath))
                cmdPath = Path.Combine(Environment.SystemDirectory, "cmd.exe");
            var cmdAvailable = File.Exists(cmdPath);
            _profiles.Add(new TerminalProfile
            {
                Id = "cmd",
                Type = TerminalType.Cmd,
                Label = "Command Prompt",
                Executable = cmdPath,
                Available = cmdAvailable,
                UnavailableReason = cmdAvailable ? null : "not_found",
                Version = Environment.OSVersion.Version.ToString(),
            });

            var psPath = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
            var psAvailable = File.Exists(psPath);
            _profiles.Add(new TerminalProfile
            {
                Id = "powershell-5.1",
                Type = TerminalType.PowerShell,
                Label = "Windows PowerShell 5.1",
                Executable = psPath,
                Available = psAvailable,
                UnavailableReason = psAvailable ? null : "not_found",
            });
        }
    }

    private TerminalProfile? FindLocked(string profileId)
    {
        return _profiles.FirstOrDefault(profile => string.Equals(profile.Id, profileId, StringComparison.OrdinalIgnoreCase));
    }

    private TerminalProfile? FindTypeLocked(TerminalType type)
    {
        return _profiles.FirstOrDefault(profile => profile.Type == type && profile.Available)
            ?? _profiles.FirstOrDefault(profile => profile.Type == type);
    }
}
