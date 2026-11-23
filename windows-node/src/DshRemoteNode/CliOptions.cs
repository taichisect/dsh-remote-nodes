namespace DshRemoteNode;

/// <summary>
/// Command line options for tray, pairing, installation and test modes.
/// Anything not understood is ignored so the app keeps working if a caller
/// passes extra flags.
/// </summary>
public sealed class CliOptions
{
    public bool Help { get; private set; }
    public bool InstallAutostart { get; private set; }
    public bool Uninstall { get; private set; }
    public bool UninstallTaskOnly { get; private set; }
    public bool Quit { get; private set; }
    public string? StatusJsonPath { get; private set; }
    public string? TestCaptureDir { get; private set; }
    public bool TestHeadless { get; private set; }

    // Pairing / configuration.
    public string? PairUrl { get; private set; }
    public string? PairCode { get; private set; }
    public string? SetUrl { get; private set; }
    public bool Unpair { get; private set; }
    public string? Name { get; private set; }
    public string? DataDir { get; private set; }
    public string? LogLevel { get; private set; }
    public int? BridgePort { get; private set; }
    public string? UrlOverride { get; private set; }
    public bool InsecureTls { get; private set; }

    // Hidden test flags (allowed by the contract for the automated harness).
    public bool TestExitOnDisconnect { get; private set; }
    public int? TestExitAfterMs { get; private set; }

    public bool IsHeadlessPair => PairUrl != null && PairCode != null;

    public static CliOptions Parse(string[] args)
    {
        var o = new CliOptions();
        for (var i = 0; i < args.Length; i++)
        {
            var a = args[i];
            switch (a.ToLowerInvariant())
            {
                case "--help":
                case "-h":
                case "/?":
                    o.Help = true;
                    break;
                case "--install-autostart":
                    o.InstallAutostart = true;
                    break;
                case "--uninstall":
                    o.Uninstall = true;
                    break;
                case "--uninstall-task-only":
                    o.UninstallTaskOnly = true;
                    break;
                case "--quit":
                    o.Quit = true;
                    break;
                case "--status-json":
                    o.StatusJsonPath = Next(args, ref i);
                    break;
                case "--test-capture":
                    o.TestCaptureDir = Next(args, ref i);
                    break;
                case "--test-headless":
                    o.TestHeadless = true;
                    break;
                case "--pair":
                    o.PairUrl = Next(args, ref i);
                    o.PairCode = Next(args, ref i);
                    break;
                case "--pair-code":
                    // Test convenience: code only, URL comes from --url/settings.
                    o.PairCode = Next(args, ref i);
                    break;
                case "--set-url":
                    o.SetUrl = Next(args, ref i);
                    break;
                case "--unpair":
                    o.Unpair = true;
                    break;
                case "--name":
                    o.Name = Next(args, ref i);
                    break;
                case "--data-dir":
                case "--test-data-dir":
                    o.DataDir = Next(args, ref i);
                    break;
                case "--url":
                case "--test-url":
                    o.UrlOverride = Next(args, ref i);
                    break;
                case "--bridge-port":
                case "--test-bridge-port":
                    if (int.TryParse(Next(args, ref i), out var bp)) o.BridgePort = bp;
                    break;
                case "--log-level":
                    o.LogLevel = Next(args, ref i);
                    break;
                case "--insecure-tls":
                    o.InsecureTls = true;
                    break;
                case "--test-exit-on-disconnect":
                    o.TestExitOnDisconnect = true;
                    break;
                case "--test-exit-after-ms":
                    if (int.TryParse(Next(args, ref i), out var ms)) o.TestExitAfterMs = ms;
                    break;
                default:
                    break;
            }
        }
        return o;
    }

    private static string? Next(string[] args, ref int i)
    {
        if (i + 1 >= args.Length) return null;
        i++;
        var v = args[i];
        return string.IsNullOrWhiteSpace(v) ? null : v;
    }

    public static string Usage =>
        "DshRemoteNode.exe [--status-json <path>] [--test-capture <dir>] [--test-headless]\n" +
        "  [--pair <url> <code>] [--set-url <url>] [--unpair] [--name <name>]\n" +
        "  [--install-autostart] [--uninstall] [--uninstall-task-only] [--quit]\n" +
        "  [--data-dir <dir>] [--bridge-port <n>] [--log-level debug|info|warn|error]";
}
