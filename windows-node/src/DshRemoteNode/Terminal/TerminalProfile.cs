using System.Text.Json.Nodes;
using DshRemoteNode.Net;

namespace DshRemoteNode.Terminal;

/// <summary>Dialect implemented by one terminal profile.</summary>
public enum TerminalType
{
    Cmd,
    PowerShell,
}

/// <summary>One launchable terminal profile known to the node.</summary>
public sealed class TerminalProfile
{
    public required string Id { get; init; }
    public required TerminalType Type { get; init; }
    public required string Label { get; set; }
    public required string Executable { get; init; }
    public bool Available { get; set; }
    public string? Version { get; set; }
    public string? UnavailableReason { get; set; }
    public bool Builtin { get; init; } = true;

    /// <summary>Wire dialect key (cmd | powershell).</summary>
    public string TypeKey => Type switch
    {
        TerminalType.Cmd => "cmd",
        TerminalType.PowerShell => "powershell",
        _ => "unknown",
    };

    /// <summary>Wire variant used to distinguish PowerShell 5.1/7 later.</summary>
    public string Variant => Type switch
    {
        TerminalType.Cmd => "cmd",
        TerminalType.PowerShell => "windows-powershell",
        _ => "unknown",
    };

    /// <summary>Profile entry for the node.info terminal list.</summary>
    public JsonObject ToListJson() => J.Obj(
        ("profile_id", Id),
        ("type", TypeKey),
        ("variant", Variant),
        ("label", Label),
        ("version", Version),
        ("available", Available),
        ("reason", UnavailableReason));

    /// <summary>Active terminal descriptor used by hello/node.info/state_changed.</summary>
    public JsonObject ToActiveJson(string? degraded) => J.Obj(
        ("profile_id", Id),
        ("type", TypeKey),
        ("variant", Variant),
        ("label", Label),
        ("version", Version),
        ("degraded", degraded),
        ("assumed", false));
}
