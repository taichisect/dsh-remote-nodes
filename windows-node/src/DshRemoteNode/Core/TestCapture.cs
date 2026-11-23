using System.Drawing.Imaging;
using System.Text;
using System.Text.Json.Nodes;
using DshRemoteNode.Desktop;
using DshRemoteNode.Net;

namespace DshRemoteNode.Core;

/// <summary>
/// --test-capture hook: writes desktop.png, windows.json and status.json to a
/// directory and exits (used by the interactive-session E2E harness).
/// </summary>
public static class TestCapture
{
    public static int Run(string directory)
    {
        var dir = Path.GetFullPath(directory);
        Directory.CreateDirectory(dir);
        using var desktop = new DesktopManager();
        var result = J.Obj(("ok", true), ("dir", dir), ("time_ms", AppPaths.NowMs()));

        try
        {
            using var bitmap = desktop.CaptureScreen();
            var pngPath = Path.Combine(dir, "desktop.png");
            bitmap.Save(pngPath, ImageFormat.Png);
            result["desktop"] = J.Obj(
                ("ok", true),
                ("path", pngPath),
                ("width", bitmap.Width),
                ("height", bitmap.Height),
                ("bytes", new FileInfo(pngPath).Length));
            Log.Info($"test-capture desktop.png {bitmap.Width}x{bitmap.Height}");
        }
        catch (Exception ex)
        {
            result["desktop"] = J.Obj(("ok", false), ("error", ex.Message));
            Log.Warn("test-capture screenshot failed: " + ex.GetType().Name);
        }

        JsonObject windows;
        try
        {
            windows = desktop.Windows();
            result["windows"] = J.Obj(("ok", true), ("count", (windows["windows"] as JsonArray)?.Count ?? 0));
        }
        catch (Exception ex)
        {
            windows = J.Obj(("windows", new JsonArray()), ("error", ex.Message));
            result["windows"] = J.Obj(("ok", false), ("error", ex.Message));
        }
        windows["capture_time_ms"] = AppPaths.NowMs();
        WriteJson(Path.Combine(dir, "windows.json"), windows);

        // Prefer a live snapshot when a tray instance happens to be running.
        var response = PipeClient.Send(J.Obj(("cmd", "status")), 2500);
        JsonObject status;
        if (response != null && Msg.Bool(response, "ok", false) && Msg.Obj(response, "status") is { } live)
        {
            status = live;
            status["capture"] = result;
        }
        else
        {
            var settings = SettingsStore.Load();
            var credentials = SettingsStore.LoadCredentials(settings);
            status = NodeController.OfflineStatus(settings, credentials);
            status["capture"] = result;
        }
        try
        {
            status["desktop_state"] = desktop.State();
        }
        catch (Exception ex)
        {
            status["desktop_state"] = J.Obj(("error", ex.Message));
        }
        WriteJson(Path.Combine(dir, "status.json"), status);
        Log.Info("test-capture finished");
        ConsoleOut.TryWriteLine($"test-capture: wrote {dir}");
        return Msg.Bool(result, "ok", false) && (result["desktop"] is JsonObject d && Msg.Bool(d, "ok", false)) ? 0 : 1;
    }

    private static void WriteJson(string path, JsonObject obj)
    {
        try
        {
            File.WriteAllText(path,
                obj.ToJsonString(new System.Text.Json.JsonSerializerOptions { WriteIndented = true }),
                new UTF8Encoding(false));
        }
        catch (Exception ex)
        {
            Log.Exception("test-capture write", ex);
        }
    }
}
