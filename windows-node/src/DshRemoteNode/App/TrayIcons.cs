using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using DshRemoteNode.Core;

namespace DshRemoteNode.App;

/// <summary>Runtime-generated tray icons, one per state (no binary icon assets needed).</summary>
public static class TrayIcons
{
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool DestroyIcon(IntPtr hIcon);

    private static readonly Dictionary<TrayState, Icon> Cache = new();

    public static Color ColorFor(TrayState state) => state switch
    {
        TrayState.Unregistered => Color.FromArgb(0x75, 0x75, 0x75),
        TrayState.Disconnected => Color.FromArgb(0xEF, 0x6C, 0x00),
        TrayState.DesktopBusy => Color.FromArgb(0x6A, 0x1B, 0x9A),
        TrayState.TasksRunning => Color.FromArgb(0x15, 0x65, 0xC0),
        _ => Color.FromArgb(0x2E, 0x7D, 0x32),
    };

    public static Icon For(TrayState state)
    {
        lock (Cache)
        {
            if (Cache.TryGetValue(state, out var icon)) return icon;
            icon = Create(state);
            Cache[state] = icon;
            return icon;
        }
    }

    private static Icon Create(TrayState state)
    {
        var color = ColorFor(state);
        using var bitmap = new Bitmap(32, 32);
        using (var g = Graphics.FromImage(bitmap))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Color.Transparent);
            using var brush = new SolidBrush(color);
            g.FillEllipse(brush, 1, 1, 30, 30);
            using var white = new Pen(Color.White, 2f);
            switch (state)
            {
                case TrayState.Connected:
                    using (var dot = new SolidBrush(Color.White)) g.FillEllipse(dot, 11, 11, 10, 10);
                    break;
                case TrayState.TasksRunning:
                    using (var dot = new SolidBrush(Color.White))
                    {
                        g.FillEllipse(dot, 7, 11, 7, 10);
                        g.FillEllipse(dot, 18, 11, 7, 10);
                    }
                    break;
                case TrayState.DesktopBusy:
                    g.DrawLine(white, 10, 10, 22, 22);
                    g.DrawLine(white, 22, 10, 10, 22);
                    break;
                case TrayState.Disconnected:
                    using (var dot = new SolidBrush(Color.White)) g.FillEllipse(dot, 11, 11, 10, 10);
                    g.DrawLine(new Pen(Color.FromArgb(0xEF, 0x6C, 0x00), 3f), 5, 24, 27, 8);
                    break;
                default:
                    g.DrawEllipse(white, 9, 9, 14, 14);
                    break;
            }
        }
        var handle = bitmap.GetHicon();
        try
        {
            var temporary = Icon.FromHandle(handle);
            return (Icon)temporary.Clone();
        }
        finally
        {
            DestroyIcon(handle);
        }
    }

    public static void DisposeAll()
    {
        lock (Cache)
        {
            foreach (var icon in Cache.Values)
            {
                try
                {
                    icon.Dispose();
                }
                catch
                {
                    // ignore
                }
            }
            Cache.Clear();
        }
    }
}
