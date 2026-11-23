using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;
using DshRemoteNode.Net;
using DshRemoteNode.Win32;

namespace DshRemoteNode.Desktop;

public sealed class DesktopLockLease : IDisposable
{
    private DesktopManager? _owner;
    private bool _disposed;

    internal DesktopLockLease(DesktopManager owner) => _owner = owner;

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        var owner = _owner;
        _owner = null;
        owner?.ReleaseLock();
    }
}

/// <summary>
/// Desktop capability: screenshots, SendInput and window management. Every
/// mutating operation takes the single-operation desktop lock; a competing
/// request fails immediately with desktop_busy. Screenshots do not lock.
/// </summary>
public sealed class DesktopManager : IDisposable
{
    private readonly SemaphoreSlim _lock = new(1, 1);
    private readonly object _gate = new();
    private DesktopLockInfo? _holder;

    private sealed class DesktopLockInfo
    {
        public string SessionId = "";
        public string RequestId = "";
        public string Op = "";
        public long SinceMs;
    }

    public bool IsBusy
    {
        get
        {
            lock (_gate) return _holder != null;
        }
    }

    public JsonObject LockState()
    {
        lock (_gate)
        {
            if (_holder == null) return J.Obj(("held", false));
            return J.Obj(
                ("held", true),
                ("session_id", _holder.SessionId),
                ("request_id", _holder.RequestId),
                ("op", _holder.Op),
                ("since_ms", _holder.SinceMs));
        }
    }

    private DesktopLockLease Acquire(string sessionId, string requestId, string op)
    {
        if (!_lock.Wait(0)) throw new OpException("desktop_busy", "another desktop operation is in progress");
        lock (_gate)
        {
            if (_holder != null)
            {
                _lock.Release();
                throw new OpException("desktop_busy", "another desktop operation is in progress");
            }
            _holder = new DesktopLockInfo
            {
                SessionId = sessionId,
                RequestId = requestId,
                Op = op,
                SinceMs = AppPaths.NowMs(),
            };
        }
        return new DesktopLockLease(this);
    }

    internal void ReleaseLock()
    {
        lock (_gate) _holder = null;
        try
        {
            _lock.Release();
        }
        catch (SemaphoreFullException)
        {
            // Should not happen; never let it kill an operation.
        }
    }

    // ------------------------------------------------------------ lock screen

    public bool IsSessionLocked
    {
        get
        {
            var hDesk = Native.OpenInputDesktop(0, false, Native.DESKTOP_READOBJECTS | Native.DESKTOP_SWITCHDESKTOP);
            if (hDesk == IntPtr.Zero) return true;
            Native.CloseDesktop(hDesk);
            return false;
        }
    }

    private bool HasInputDesktop => !IsSessionLocked;

    private void EnsureDesktop()
    {
        if (IsSessionLocked)
            throw new OpException("session_locked", "the Windows session is locked");
    }

    private static Rectangle VirtualScreen => SystemInformation.VirtualScreen;

    // ------------------------------------------------------------ screenshot

    public Bitmap CaptureScreen()
    {
        EnsureDesktop();
        var vs = VirtualScreen;
        if (vs.Width <= 0 || vs.Height <= 0)
            throw new OpException("desktop_unavailable", "no interactive desktop is available");
        var bitmap = new Bitmap(vs.Width, vs.Height, PixelFormat.Format32bppArgb);
        try
        {
            using var g = Graphics.FromImage(bitmap);
            g.CopyFromScreen(vs.Left, vs.Top, 0, 0, vs.Size, CopyPixelOperation.SourceCopy);
            return bitmap;
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException or ExternalException)
        {
            bitmap.Dispose();
            throw new OpException("desktop_unavailable", "screen capture failed");
        }
    }

    public JsonObject Screenshot(string? format, int quality)
    {
        EnsureDesktop();
        var fmt = (format ?? "png").Trim().ToLowerInvariant();
        if (fmt != "jpeg") fmt = "png";
        using var bitmap = CaptureScreen();
        using var ms = new MemoryStream();
        if (fmt == "jpeg")
        {
            var encoder = GetEncoder(ImageFormat.Jpeg);
            using var parameters = new EncoderParameters(1);
            parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Math.Clamp(quality <= 0 ? 85 : quality, 1, 100));
            bitmap.Save(ms, encoder, parameters);
        }
        else
        {
            bitmap.Save(ms, ImageFormat.Png);
        }
        var bytes = ms.ToArray();
        return J.Obj(
            ("data_b64", Convert.ToBase64String(bytes)),
            ("media_type", fmt == "jpeg" ? "image/jpeg" : "image/png"),
            ("width", bitmap.Width),
            ("height", bitmap.Height),
            ("session_locked", false));
    }

    private static ImageCodecInfo GetEncoder(ImageFormat format)
    {
        foreach (var codec in ImageCodecInfo.GetImageEncoders())
        {
            if (codec.FormatID == format.Guid) return codec;
        }
        return ImageCodecInfo.GetImageEncoders().First();
    }

    // ------------------------------------------------------------ input

    private static void Send(params Native.INPUT[] inputs)
    {
        if (inputs.Length == 0) return;
        var sent = Native.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<Native.INPUT>());
        if (sent != inputs.Length)
            throw new OpException("desktop_unavailable", "SendInput was blocked");
    }

    private static Native.INPUT Mouse(int dx, int dy, uint flags, uint data = 0) => new()
    {
        type = Native.INPUT_MOUSE,
        u = new Native.INPUTUNION
        {
            mi = new Native.MOUSEINPUT { dx = dx, dy = dy, mouseData = data, dwFlags = flags },
        },
    };

    private static Native.INPUT Key(ushort vk, bool up, bool unicode = false, ushort scan = 0) => new()
    {
        type = Native.INPUT_KEYBOARD,
        u = new Native.INPUTUNION
        {
            ki = new Native.KEYBDINPUT
            {
                wVk = unicode ? (ushort)0 : vk,
                wScan = unicode ? scan : (ushort)0,
                dwFlags = (unicode ? Native.KEYEVENTF_UNICODE : 0) | (up ? Native.KEYEVENTF_KEYUP : 0),
            },
        },
    };

    private static void MoveAbsolute(int x, int y)
    {
        var vs = VirtualScreen;
        var w = Math.Max(1, vs.Width - 1);
        var h = Math.Max(1, vs.Height - 1);
        var ax = (int)Math.Round((x - vs.Left) * 65535.0 / w);
        var ay = (int)Math.Round((y - vs.Top) * 65535.0 / h);
        Send(Mouse(ax, ay, Native.MOUSEEVENTF_MOVE | Native.MOUSEEVENTF_ABSOLUTE | Native.MOUSEEVENTF_VIRTUALDESK));
    }

    private static (uint down, uint up) ButtonFlags(string? button)
    {
        switch ((button ?? "left").Trim().ToLowerInvariant())
        {
            case "right": return (Native.MOUSEEVENTF_RIGHTDOWN, Native.MOUSEEVENTF_RIGHTUP);
            case "middle": return (Native.MOUSEEVENTF_MIDDLEDOWN, Native.MOUSEEVENTF_MIDDLEUP);
            default: return (Native.MOUSEEVENTF_LEFTDOWN, Native.MOUSEEVENTF_LEFTUP);
        }
    }

    public JsonObject Click(string sessionId, string requestId, int x, int y, string? button, bool doubleClick)
    {
        using var lease = Acquire(sessionId, requestId, "desktop.click");
        EnsureDesktop();
        var (down, up) = ButtonFlags(button);
        MoveAbsolute(x, y);
        Thread.Sleep(30);
        Send(Mouse(0, 0, down));
        Thread.Sleep(25);
        Send(Mouse(0, 0, up));
        if (doubleClick)
        {
            Thread.Sleep(60);
            Send(Mouse(0, 0, down));
            Thread.Sleep(25);
            Send(Mouse(0, 0, up));
        }
        return J.Obj(("clicked", true));
    }

    public JsonObject Move(string sessionId, string requestId, int x, int y)
    {
        using var lease = Acquire(sessionId, requestId, "desktop.move");
        EnsureDesktop();
        MoveAbsolute(x, y);
        return J.Obj(("moved", true));
    }

    public JsonObject Scroll(string sessionId, string requestId, int x, int y, int delta, bool horizontal)
    {
        using var lease = Acquire(sessionId, requestId, "desktop.scroll");
        EnsureDesktop();
        MoveAbsolute(x, y);
        Thread.Sleep(20);
        var notches = delta == 0 ? 1 : delta;
        var data = unchecked((uint)(notches * 120));
        Send(Mouse(0, 0, horizontal ? Native.MOUSEEVENTF_HWHEEL : Native.MOUSEEVENTF_WHEEL, data));
        return J.Obj(("scrolled", true));
    }

    public JsonObject TypeText(string sessionId, string requestId, string text, int intervalMs)
    {
        using var lease = Acquire(sessionId, requestId, "desktop.type");
        EnsureDesktop();
        intervalMs = Math.Clamp(intervalMs, 0, 1000);
        var count = 0;
        foreach (var ch in text)
        {
            if (ch == '\r') continue;
            if (ch == '\n')
            {
                Send(Key(0x0D, false), Key(0x0D, true));
            }
            else
            {
                Send(Key(0, false, unicode: true, scan: ch), Key(0, true, unicode: true, scan: ch));
            }
            count++;
            if (intervalMs > 0) Thread.Sleep(intervalMs);
        }
        return J.Obj(("typed_chars", count));
    }

    public JsonObject SendKeys(string sessionId, string requestId, string keys, int repeat)
    {
        using var lease = Acquire(sessionId, requestId, "desktop.key");
        EnsureDesktop();
        repeat = Math.Clamp(repeat <= 0 ? 1 : repeat, 1, 50);
        var combo = ParseKeyCombo(keys);
        for (var i = 0; i < repeat; i++)
        {
            foreach (var vk in combo.Modifiers) Send(Key(vk, false));
            Send(Key(combo.Vk, false));
            Send(Key(combo.Vk, true));
            for (var m = combo.Modifiers.Count - 1; m >= 0; m--) Send(Key(combo.Modifiers[m], true));
            if (repeat > 1) Thread.Sleep(30);
        }
        return J.Obj(("dispatched", repeat));
    }

    private sealed record KeyCombo(List<ushort> Modifiers, ushort Vk);

    private static readonly Dictionary<string, ushort> NamedKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        ["ENTER"] = 0x0D, ["RETURN"] = 0x0D, ["TAB"] = 0x09, ["ESC"] = 0x1B, ["ESCAPE"] = 0x1B,
        ["SPACE"] = 0x20, ["BACKSPACE"] = 0x08, ["BKSP"] = 0x08, ["DELETE"] = 0x2E, ["DEL"] = 0x2E,
        ["INSERT"] = 0x2D, ["INS"] = 0x2D, ["HOME"] = 0x24, ["END"] = 0x23, ["PAGEUP"] = 0x21,
        ["PAGEDOWN"] = 0x22, ["UP"] = 0x26, ["DOWN"] = 0x28, ["LEFT"] = 0x25, ["RIGHT"] = 0x27,
        ["PRINTSCREEN"] = 0x2C, ["CAPSLOCK"] = 0x14, ["NUMLOCK"] = 0x90, ["SCROLLLOCK"] = 0x91,
        ["WIN"] = 0x5B, ["LWIN"] = 0x5B, ["RWIN"] = 0x5C, ["APPS"] = 0x5D, ["MENU"] = 0x5D,
        ["F1"] = 0x70, ["F2"] = 0x71, ["F3"] = 0x72, ["F4"] = 0x73, ["F5"] = 0x74, ["F6"] = 0x75,
        ["F7"] = 0x76, ["F8"] = 0x77, ["F9"] = 0x78, ["F10"] = 0x79, ["F11"] = 0x7A, ["F12"] = 0x7B,
        ["F13"] = 0x7C, ["F14"] = 0x7D, ["F15"] = 0x7E, ["F16"] = 0x7F, ["F17"] = 0x80, ["F18"] = 0x81,
        ["F19"] = 0x82, ["F20"] = 0x83, ["F21"] = 0x84, ["F22"] = 0x85, ["F23"] = 0x86, ["F24"] = 0x87,
    };

    private static KeyCombo ParseKeyCombo(string keys)
    {
        if (string.IsNullOrWhiteSpace(keys)) throw new OpException("bad_request", "keys is required");
        var parts = keys.Split('+', StringSplitOptions.TrimEntries);
        var mods = new List<ushort>();
        var shift = false;
        for (var i = 0; i < parts.Length - 1; i++)
        {
            switch (parts[i].ToLowerInvariant())
            {
                case "ctrl":
                case "control":
                    mods.Add(0x11);
                    break;
                case "shift":
                    mods.Add(0x10);
                    shift = true;
                    break;
                case "alt":
                    mods.Add(0x12);
                    break;
                case "win":
                    mods.Add(0x5B);
                    break;
                case "":
                    break;
                default:
                    throw new OpException("bad_request", "unknown key modifier");
            }
        }
        var last = parts.Length == 0 ? "" : parts[^1];
        if (last.Length == 0) throw new OpException("bad_request", "missing key");
        if (last.Length == 1)
        {
            var scan = Native.VkKeyScanW(last[0]);
            if (scan == -1) throw new OpException("bad_request", "unsupported character");
            var vk = (ushort)(scan & 0xFF);
            if ((scan & 0x100) != 0 && !shift) mods.Add(0x10);
            if ((scan & 0x200) != 0) mods.Add(0x11);
            if ((scan & 0x400) != 0) mods.Add(0x12);
            return new KeyCombo(mods, vk);
        }
        if (!NamedKeys.TryGetValue(last, out var named))
            throw new OpException("bad_request", "unknown key name");
        return new KeyCombo(mods, named);
    }

    // ------------------------------------------------------------ windows

    public JsonObject Windows()
    {
        EnsureDesktop();
        var list = new JsonArray();
        var selfPid = Environment.ProcessId;
        Native.EnumWindows((hwnd, _) =>
        {
            try
            {
                var visible = Native.IsWindowVisible(hwnd);
                var titleLen = Native.GetWindowTextLengthW(hwnd);
                if (!visible && titleLen == 0) return true;
                var title = new StringBuilder(Math.Max(4, titleLen + 2));
                Native.GetWindowTextW(hwnd, title, title.Capacity);
                var sb = new StringBuilder(256);
                Native.GetClassNameW(hwnd, sb, sb.Capacity);
                Native.GetWindowRect(hwnd, out var rect);
                Native.GetWindowThreadProcessId(hwnd, out var pid);
                string processName = "";
                try
                {
                    processName = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName;
                }
                catch
                {
                    // protected or exiting process
                }
                list.Add(J.Obj(
                    ("hwnd", hwnd.ToInt64()),
                    ("title", title.ToString()),
                    ("class", sb.ToString()),
                    ("rect", J.Obj(
                        ("x", rect.Left), ("y", rect.Top), ("w", rect.Width), ("h", rect.Height))),
                    ("visible", visible),
                    ("minimized", Native.IsIconic(hwnd)),
                    ("process_name", processName),
                    ("pid", (long)pid)));
            }
            catch (Exception ex)
            {
                Log.Exception("window enumerate", ex);
            }
            return true;
        }, IntPtr.Zero);
        return J.Obj(("windows", list));
    }

    public JsonObject Focus(string sessionId, string requestId, long? hwndValue, string? title)
    {
        using var lease = Acquire(sessionId, requestId, "desktop.focus");
        EnsureDesktop();
        IntPtr target = IntPtr.Zero;
        if (hwndValue is { } value && value != 0)
        {
            target = new IntPtr(value);
            if (!Native.IsWindow(target)) throw new OpException("not_found", "window no longer exists");
        }
        else if (!string.IsNullOrWhiteSpace(title))
        {
            var query = title.Trim();
            IntPtr best = IntPtr.Zero;
            var bestScore = int.MaxValue;
            Native.EnumWindows((hwnd, _) =>
            {
                var len = Native.GetWindowTextLengthW(hwnd);
                if (len <= 0) return true;
                var sb = new StringBuilder(len + 2);
                Native.GetWindowTextW(hwnd, sb, sb.Capacity);
                var text = sb.ToString();
                if (!text.Contains(query, StringComparison.OrdinalIgnoreCase)) return true;
                var score = text.Equals(query, StringComparison.OrdinalIgnoreCase) ? 0
                    : text.StartsWith(query, StringComparison.OrdinalIgnoreCase) ? 1
                    : text.Length;
                if (Native.IsWindowVisible(hwnd)) score -= 1000;
                if (!Native.IsIconic(hwnd)) score -= 100;
                if (score < bestScore)
                {
                    bestScore = score;
                    best = hwnd;
                }
                return true;
            }, IntPtr.Zero);
            if (best == IntPtr.Zero) throw new OpException("not_found", "no window matched the title");
            target = best;
        }
        else
        {
            throw new OpException("bad_request", "hwnd or title is required");
        }

        if (Native.IsIconic(target)) Native.ShowWindow(target, Native.SW_RESTORE);
        var ok = Native.SetForegroundWindow(target);
        if (!ok)
        {
            // AttachThreadInput fallback for foreground-lock refusals.
            var foreground = Native.GetForegroundWindow();
            var fgThread = Native.GetWindowThreadProcessId(foreground, out _);
            var myThread = Native.GetCurrentThreadId();
            if (fgThread != 0 && Native.AttachThreadInput(myThread, fgThread, true))
            {
                try
                {
                    Native.BringWindowToTop(target);
                    ok = Native.SetForegroundWindow(target);
                }
                finally
                {
                    Native.AttachThreadInput(myThread, fgThread, false);
                }
            }
        }
        return J.Obj(("focused", Native.GetForegroundWindow() == target), ("hwnd", target.ToInt64()));
    }

    public JsonObject State()
    {
        uint sessionId;
        try
        {
            Native.ProcessIdToSessionId((uint)Environment.ProcessId, out sessionId);
        }
        catch
        {
            sessionId = 0;
        }
        var locked = IsSessionLocked;
        var dpi = 1.0;
        try
        {
            dpi = Native.GetDpiForSystem() / 96.0;
        }
        catch
        {
            // fall back
        }
        return J.Obj(
            ("session_locked", locked),
            ("session_id", sessionId),
            ("has_desktop", !locked),
            ("dpi_scale", Math.Round(dpi, 3)));
    }

    public void Dispose()
    {
        try
        {
            _lock.Dispose();
        }
        catch
        {
            // ignore
        }
    }
}
