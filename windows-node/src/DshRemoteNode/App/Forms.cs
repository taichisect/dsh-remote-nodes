using System.Diagnostics;
using System.Text.Json.Nodes;
using DshRemoteNode.Core;
using DshRemoteNode.Net;
using DshRemoteNode.Terminal;

namespace DshRemoteNode.App;

/// <summary>Status window (Chinese UI). Closing hides it: only 退出 ends the node.</summary>
public sealed class StatusForm : Form
{
    private readonly NodeController _controller;
    private readonly Action _openSettings;
    private readonly Action _openResources;
    private readonly Action _openLogs;
    private readonly Label _stateValue;
    private readonly Label _connectionValue;
    private readonly Label _nodeNameValue;
    private readonly Label _nodeIdValue;
    private readonly Label _runIdValue;
    private readonly Label _terminalValue;
    private readonly Label _urlValue;
    private readonly Label _bridgeValue;
    private readonly Label _desktopValue;
    private readonly Label _privilegeValue;
    private readonly Label _versionValue;
    private readonly Label _errorValue;

    public StatusForm(NodeController controller, Action openSettings, Action openResources, Action openLogs)
    {
        _controller = controller;
        _openSettings = openSettings;
        _openResources = openResources;
        _openLogs = openLogs;

        Text = "DSH Remote Node 状态";
        ClientSize = new Size(560, 500);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = true;
        ShowInTaskbar = true;
        AutoScaleMode = AutoScaleMode.Dpi;

        var table = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 2,
            Padding = new Padding(16, 14, 16, 8),
            AutoSize = false,
        };
        table.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 96));
        table.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));

        _stateValue = AddRow(table, "状态", "");
        _connectionValue = AddRow(table, "连接", "");
        _nodeNameValue = AddRow(table, "节点名称", "");
        _nodeIdValue = AddRow(table, "节点 ID", "");
        _runIdValue = AddRow(table, "运行 ID", "");
        _terminalValue = AddRow(table, "终端", "");
        _urlValue = AddRow(table, "DSH 地址", "");
        _bridgeValue = AddRow(table, "浏览器桥接", "");
        _desktopValue = AddRow(table, "桌面", "");
        _privilegeValue = AddRow(table, "权限", "");
        _versionValue = AddRow(table, "版本", "");
        _errorValue = AddRow(table, "最近错误", "");

        var buttons = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            FlowDirection = FlowDirection.RightToLeft,
            Height = 52,
            Padding = new Padding(16, 8, 16, 12),
        };
        var close = new Button { Text = "关闭", Width = 84, Height = 30, DialogResult = DialogResult.Cancel };
        close.Click += (_, _) => Hide();
        var logs = new Button { Text = "打开日志", Width = 96, Height = 30 };
        logs.Click += (_, _) => _openLogs();
        var reconnect = new Button { Text = "立即重连", Width = 96, Height = 30 };
        reconnect.Click += (_, _) => _controller.RequestReconnect();
        var resources = new Button { Text = "资源…", Width = 84, Height = 30 };
        resources.Click += (_, _) => _openResources();
        var settings = new Button { Text = "设置…", Width = 84, Height = 30 };
        settings.Click += (_, _) => _openSettings();
        buttons.Controls.Add(close);
        buttons.Controls.Add(logs);
        buttons.Controls.Add(reconnect);
        buttons.Controls.Add(resources);
        buttons.Controls.Add(settings);

        Controls.Add(table);
        Controls.Add(buttons);
        CancelButton = close;
        _controller.StateChanged += OnControllerStateChanged;
        RefreshView();
    }

    private static Label AddRow(TableLayoutPanel table, string caption, string value)
    {
        var row = table.RowCount++;
        table.RowStyles.Add(new RowStyle(SizeType.Absolute, 30));
        var label = new Label
        {
            Text = caption,
            Dock = DockStyle.Fill,
            TextAlign = ContentAlignment.MiddleLeft,
            ForeColor = Color.DimGray,
        };
        var valueLabel = new Label
        {
            Text = value,
            Dock = DockStyle.Fill,
            TextAlign = ContentAlignment.MiddleLeft,
            AutoEllipsis = true,
        };
        table.Controls.Add(label, 0, row);
        table.Controls.Add(valueLabel, 1, row);
        return valueLabel;
    }

    private void OnControllerStateChanged()
    {
        if (!IsHandleCreated) return;
        try
        {
            BeginInvoke(new Action(RefreshView));
        }
        catch
        {
            // form is closing
        }
    }

    public void RefreshView()
    {
        var status = _controller.BuildStatus(true);
        var paired = _controller.Credentials is { IsValid: true };
        _stateValue.Text = _controller.TrayLabel;
        _stateValue.ForeColor = TrayIcons.ColorFor(_controller.TrayState);
        var connection = Msg.Str(status, "connection") ?? "offline";
        var connectionText = connection switch
        {
            "connected" => "已连接",
            "connecting" => "连接中…",
            "unpaired" => "未配对",
            _ => "未连接",
        };
        var reconnects = Msg.Int(status, "reconnects", 0);
        _connectionValue.Text = $"{connectionText}（重连尝试 {reconnects}）";
        _nodeNameValue.Text = _controller.Settings.NodeName;
        _nodeIdValue.Text = paired ? _controller.Credentials!.NodeId : "未配对";
        _runIdValue.Text = paired ? _controller.NodeRunId : "-";
        var terminal = _controller.Terminals.Active;
        _terminalValue.Text = $"{terminal.Label}（{terminal.TypeKey}{(terminal.Available ? "" : "，不可用")}）";
        _urlValue.Text = string.IsNullOrEmpty(_controller.Settings.DshUrl) ? "未配置" : _controller.Settings.DshUrl;
        var bridge = _controller.Bridge;
        _bridgeValue.Text = _controller.Browser.BridgeAvailable
            ? $"127.0.0.1:{bridge.Port}（扩展{(bridge.ExtensionConnected ? "已连接" : "未连接")}）"
            : "不可用";
        _desktopValue.Text = _controller.Desktop.IsSessionLocked
            ? "会话已锁定"
            : (_controller.Desktop.IsBusy ? "桌面操作中" : "可用");
        _privilegeValue.Text = (AppPaths.IsElevated ? "管理员权限" : "普通权限") +
                               (_controller.Settings.Autostart ? " · 开机启动已启用" : " · 开机启动未启用");
        _versionValue.Text = $"v{AppPaths.AppVersion}";
        _errorValue.Text = string.IsNullOrEmpty(_controller.LastErrorCode)
            ? "无"
            : $"{_controller.LastErrorCode}: {_controller.LastErrorMessage}";
        _errorValue.ForeColor = string.IsNullOrEmpty(_controller.LastErrorCode) ? Color.Black : Color.Firebrick;
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            Hide();
            return;
        }
        _controller.StateChanged -= OnControllerStateChanged;
        base.OnFormClosing(e);
    }
}

/// <summary>Settings window: server URL, pairing, bridge token, autostart, unpair.</summary>
public sealed class SettingsForm : Form
{
    private readonly NodeController _controller;
    private readonly TextBox _urlBox;
    private readonly TextBox _pairCodeBox;
    private readonly Button _pairButton;
    private readonly TextBox _nameBox;
    private readonly ComboBox _terminalBox;
    private readonly Button _terminalRefreshButton;
    private readonly Label _terminalTypeLabel;
    private readonly List<TerminalProfile> _terminalProfiles = new();
    private readonly Label _bridgeLabel;
    private readonly Button _copyTokenButton;
    private readonly CheckBox _autostartBox;
    private readonly CheckBox _insecureTlsBox;
    private readonly ComboBox _browserModeBox;
    private readonly TextBox _browserProfileBox;
    private readonly Label _statusLabel;
    private readonly Label _versionLabel;
    private bool _suppressEvents;

    public SettingsForm(NodeController controller)
    {
        _controller = controller;
        Text = "DSH Remote Node 设置";
        ClientSize = new Size(560, 600);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = true;
        AutoScaleMode = AutoScaleMode.Dpi;

        var table = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 2,
            Padding = new Padding(16, 14, 16, 8),
        };
        table.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 108));
        table.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));

        _urlBox = new TextBox { Dock = DockStyle.Fill };
        AddControlRow(table, "DSH 地址", _urlBox);

        var pairPanel = new FlowLayoutPanel { Dock = DockStyle.Fill, Height = 30, WrapContents = false };
        _pairCodeBox = new TextBox { Width = 150, PlaceholderText = "XXXX-XXXX" };
        _pairButton = new Button { Text = "配对", Width = 76, Height = 26 };
        _pairButton.Click += (_, _) => PairNow();
        pairPanel.Controls.Add(_pairCodeBox);
        pairPanel.Controls.Add(_pairButton);
        AddControlRow(table, "配对码", pairPanel);

        _nameBox = new TextBox { Dock = DockStyle.Fill };
        AddControlRow(table, "节点名称", _nameBox);

        var terminalPanel = new FlowLayoutPanel { Dock = DockStyle.Fill, Height = 30, WrapContents = false };
        _terminalBox = new ComboBox { Width = 300, DropDownStyle = ComboBoxStyle.DropDownList };
        _terminalBox.SelectedIndexChanged += (_, _) => UpdateTerminalTypeLabel();
        _terminalRefreshButton = new Button { Text = "重新探测", Width = 88, Height = 26 };
        _terminalRefreshButton.Click += (_, _) => RefreshTerminalChoices();
        terminalPanel.Controls.Add(_terminalBox);
        terminalPanel.Controls.Add(_terminalRefreshButton);
        AddControlRow(table, "终端", terminalPanel);

        _terminalTypeLabel = new Label { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft, ForeColor = Color.DimGray };
        AddControlRow(table, "终端类型", _terminalTypeLabel);

        var bridgePanel = new FlowLayoutPanel { Dock = DockStyle.Fill, Height = 30, WrapContents = false };
        _bridgeLabel = new Label { AutoSize = true, TextAlign = ContentAlignment.MiddleLeft };
        _copyTokenButton = new Button { Text = "复制令牌", Width = 88, Height = 26 };
        _copyTokenButton.Click += (_, _) => CopyBridgeToken();
        bridgePanel.Controls.Add(_bridgeLabel);
        bridgePanel.Controls.Add(_copyTokenButton);
        AddControlRow(table, "浏览器桥接", bridgePanel);

        _browserModeBox = new ComboBox { Dock = DockStyle.Fill, DropDownStyle = ComboBoxStyle.DropDownList };
        _browserModeBox.Items.AddRange(new object[] { "auto（自动，可尝试启动浏览器）", "attach_only（仅附加，不启动浏览器）" });
        AddControlRow(table, "浏览器模式", _browserModeBox);

        _browserProfileBox = new TextBox { Dock = DockStyle.Fill, PlaceholderText = "可选：留空使用默认浏览器配置" };
        AddControlRow(table, "浏览器配置目录", _browserProfileBox);

        _autostartBox = new CheckBox { Text = "为当前用户启用开机启动（计划任务）", Dock = DockStyle.Fill };
        AddControlRow(table, "开机启动", _autostartBox);

        _insecureTlsBox = new CheckBox { Text = "忽略证书错误（自签名/内网环境）", Dock = DockStyle.Fill };
        AddControlRow(table, "TLS", _insecureTlsBox);

        var emptyRow = table.RowCount++;
        table.RowStyles.Add(new RowStyle(SizeType.Absolute, 30));
        _versionLabel = new Label
        {
            Text = $"v{AppPaths.AppVersion} · {(AppPaths.IsElevated ? "管理员权限" : "普通权限")}",
            Dock = DockStyle.Fill,
            ForeColor = Color.DimGray,
        };
        table.Controls.Add(new Label(), 0, emptyRow);
        table.Controls.Add(_versionLabel, 1, emptyRow);

        var statusRow = table.RowCount++;
        table.RowStyles.Add(new RowStyle(SizeType.Absolute, 44));
        _statusLabel = new Label
        {
            Dock = DockStyle.Fill,
            AutoEllipsis = true,
            Text = "",
        };
        table.Controls.Add(new Label { Text = "状态", Dock = DockStyle.Fill, ForeColor = Color.DimGray }, 0, statusRow);
        table.Controls.Add(_statusLabel, 1, statusRow);

        var buttons = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            FlowDirection = FlowDirection.RightToLeft,
            Height = 56,
            Padding = new Padding(16, 8, 16, 12),
        };
        var close = new Button { Text = "关闭", Width = 84, Height = 30 };
        close.Click += (_, _) => Hide();
        var save = new Button { Text = "保存", Width = 84, Height = 30 };
        save.Click += (_, _) => SaveSettings();
        var unpair = new Button { Text = "解除配对", Width = 96, Height = 30 };
        unpair.Click += (_, _) => UnpairNow();
        var logs = new Button { Text = "打开日志目录", Width = 116, Height = 30 };
        logs.Click += (_, _) => OpenLogs();
        buttons.Controls.Add(close);
        buttons.Controls.Add(save);
        buttons.Controls.Add(unpair);
        buttons.Controls.Add(logs);

        Controls.Add(table);
        Controls.Add(buttons);
        AcceptButton = save;
        _controller.StateChanged += OnControllerStateChanged;
        ReloadFromSettings();
    }

    private static void AddControlRow(TableLayoutPanel table, string caption, Control control)
    {
        var row = table.RowCount++;
        table.RowStyles.Add(new RowStyle(SizeType.Absolute, 34));
        var label = new Label
        {
            Text = caption,
            Dock = DockStyle.Fill,
            TextAlign = ContentAlignment.MiddleLeft,
            ForeColor = Color.DimGray,
        };
        control.Dock = DockStyle.Fill;
        table.Controls.Add(label, 0, row);
        table.Controls.Add(control, 1, row);
    }

    public void ReloadFromSettings()
    {
        _suppressEvents = true;
        try
        {
            var settings = _controller.Settings;
            _urlBox.Text = settings.DshUrl;
            _nameBox.Text = settings.NodeName;
            ReloadTerminalChoices();
            _autostartBox.Checked = settings.Autostart;
            _insecureTlsBox.Checked = settings.InsecureTls;
            _browserModeBox.SelectedIndex = settings.BrowserMode == "attach_only" ? 1 : 0;
            _browserProfileBox.Text = settings.BrowserProfileDir ?? "";
            _bridgeLabel.Text = _controller.Browser.BridgeAvailable
                ? $"127.0.0.1:{_controller.Bridge.Port}"
                : $"端口 {settings.Bridge.Port}（不可用）";
            _pairCodeBox.Text = "";
            UpdateStatusLabel();
        }
        finally
        {
            _suppressEvents = false;
        }
    }

    private void OnControllerStateChanged()
    {
        if (!IsHandleCreated) return;
        try
        {
            BeginInvoke(new Action(UpdateStatusLabel));
        }
        catch
        {
            // closing
        }
    }

    private void UpdateStatusLabel()
    {
        var paired = _controller.Credentials is { IsValid: true };
        var connection = _controller.IsConnected ? "已连接" : (_controller.Pairing ? "配对中…" : "未连接");
        var text = $"配对：{(paired ? "已配对（" + _controller.Credentials!.NodeId + "）" : "未配对")} · 连接：{connection}";
        text += $" · 终端：{_controller.Terminals.Active.Label}";
        if (!_controller.HostSupportsTerminalProfiles && _controller.Terminals.Active.Type == TerminalType.PowerShell)
            text += "（DSH 插件不支持终端切换，已回退 cmd）";
        if (!string.IsNullOrEmpty(_controller.LastErrorCode))
            text += $" · 错误：{_controller.LastErrorCode}";
        _statusLabel.Text = text;
        _statusLabel.ForeColor = !string.IsNullOrEmpty(_controller.LastErrorCode) ? Color.Firebrick : Color.Black;
        _bridgeLabel.Text = _controller.Browser.BridgeAvailable
            ? $"127.0.0.1:{_controller.Bridge.Port}"
            : $"端口 {_controller.Settings.Bridge.Port}（不可用）";
    }

    private void ReloadTerminalChoices()
    {
        var selectedId = _terminalBox.SelectedIndex >= 0 && _terminalBox.SelectedIndex < _terminalProfiles.Count
            ? _terminalProfiles[_terminalBox.SelectedIndex].Id
            : _controller.Terminals.ActiveId;
        _terminalProfiles.Clear();
        _terminalBox.Items.Clear();
        foreach (var profile in _controller.Terminals.Profiles)
        {
            _terminalProfiles.Add(profile);
            _terminalBox.Items.Add($"{profile.Label}（{profile.TypeKey}{(profile.Available ? "" : "，不可用")}）");
        }
        var index = _terminalProfiles.FindIndex(profile =>
            string.Equals(profile.Id, selectedId, StringComparison.OrdinalIgnoreCase));
        _terminalBox.SelectedIndex = index >= 0 ? index : 0;
        UpdateTerminalTypeLabel();
    }

    private void RefreshTerminalChoices()
    {
        _controller.Terminals.RefreshDetection();
        ReloadTerminalChoices();
    }

    private void UpdateTerminalTypeLabel()
    {
        var index = _terminalBox.SelectedIndex;
        if (index < 0 || index >= _terminalProfiles.Count)
        {
            _terminalTypeLabel.Text = "未选择";
            return;
        }
        var profile = _terminalProfiles[index];
        var version = string.IsNullOrWhiteSpace(profile.Version) ? "版本未知" : profile.Version;
        var availability = profile.Available ? "可用" : (profile.UnavailableReason ?? "不可用");
        _terminalTypeLabel.Text = $"{profile.TypeKey} · {version} · {availability}";
    }

    private void PairNow()
    {
        var url = _urlBox.Text.Trim();
        var code = _pairCodeBox.Text.Trim();
        if (url.Length == 0)
        {
            MessageBox.Show(this, "请输入 DSH 地址。", "配对", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        if (code.Length == 0)
        {
            MessageBox.Show(this, "请输入配对码。", "配对", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        try
        {
            _controller.BeginPairing(url, code, _nameBox.Text.Trim());
            _pairCodeBox.Text = "";
            _statusLabel.Text = "配对中…";
            _statusLabel.ForeColor = Color.DarkOrange;
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, ex.Message, "配对失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private void SaveSettings()
    {
        var settings = _controller.Settings;
        var terminalIndex = _terminalBox.SelectedIndex;
        if (terminalIndex >= 0 && terminalIndex < _terminalProfiles.Count)
        {
            var selected = _terminalProfiles[terminalIndex];
            if (!string.Equals(selected.Id, _controller.Terminals.ActiveId, StringComparison.OrdinalIgnoreCase))
            {
                if (_controller.Shells.Count > 0)
                {
                    var confirm = MessageBox.Show(this,
                        $"切换终端会关闭当前 {_controller.Shells.Count} 个 Shell，是否继续？",
                        "切换终端", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
                    if (confirm != DialogResult.Yes)
                    {
                        ReloadTerminalChoices();
                        return;
                    }
                }
                try
                {
                    _controller.SetTerminalProfile(selected.Id);
                }
                catch (Exception ex)
                {
                    MessageBox.Show(this, ex.Message, "切换终端", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    ReloadTerminalChoices();
                    return;
                }
            }
        }
        var urlChanged = !string.Equals(settings.DshUrl, _urlBox.Text.Trim(), StringComparison.OrdinalIgnoreCase);
        var name = _nameBox.Text.Trim();
        if (name.Length > 0) settings.NodeName = name;
        settings.InsecureTls = _insecureTlsBox.Checked;
        settings.BrowserMode = _browserModeBox.SelectedIndex == 1 ? "attach_only" : "auto";
        settings.BrowserProfileDir = _browserProfileBox.Text.Trim().Length > 0
            ? _browserProfileBox.Text.Trim()
            : settings.BrowserProfileDir;
        var autostartChanged = settings.Autostart != _autostartBox.Checked;
        if (autostartChanged)
        {
            var enable = _autostartBox.Checked;
            var ok = RunSelfCommand(enable ? "--install-autostart" : "--uninstall-task-only");
            if (ok) settings.Autostart = enable;
            else
            {
                MessageBox.Show(this,
                    enable ? "启用开机启动失败（需要管理员权限）。" : "停用开机启动失败。",
                    "设置", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                _autostartBox.Checked = settings.Autostart;
            }
        }
        SettingsStore.Save(settings);
        if (urlChanged && _urlBox.Text.Trim().Length > 0)
        {
            try
            {
                _controller.SetServerUrl(_urlBox.Text.Trim());
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, ex.Message, "地址无效", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }
        UpdateStatusLabel();
        MessageBox.Show(this, "设置已保存。", "设置", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    private bool RunSelfCommand(string arguments)
    {
        if (AppPaths.IsElevated)
        {
            var result = Admin.RunProcess(AppPaths.AppExePath, arguments, 30000);
            return result.ExitCode == 0;
        }
        return Admin.RelaunchElevated(arguments);
    }

    private void UnpairNow()
    {
        var confirm = MessageBox.Show(this,
            "解除配对后，此节点将需要重新配对才能连接。确定继续吗？",
            "解除配对", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
        if (confirm != DialogResult.Yes) return;
        _controller.Unpair();
        ReloadFromSettings();
    }

    private void CopyBridgeToken()
    {
        try
        {
            var token = _controller.Settings.Bridge.Token;
            if (!string.IsNullOrEmpty(token))
            {
                Clipboard.SetText(token);
                MessageBox.Show(this, "浏览器扩展令牌已复制到剪贴板。", "浏览器桥接",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "复制失败：" + ex.Message, "浏览器桥接", MessageBoxButtons.OK,
                MessageBoxIcon.Warning);
        }
    }

    private void OpenLogs()
    {
        try
        {
            Directory.CreateDirectory(Log.LogDir);
            Process.Start(new ProcessStartInfo { FileName = "explorer.exe", Arguments = "\"" + Log.LogDir + "\"", UseShellExecute = true });
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "打开日志目录失败：" + ex.Message, "设置", MessageBoxButtons.OK,
                MessageBoxIcon.Warning);
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            Hide();
            return;
        }
        _controller.StateChanged -= OnControllerStateChanged;
        base.OnFormClosing(e);
    }
}

/// <summary>Resource panel: shells, browser tabs, desktop lock (local tray equivalent).</summary>
public sealed class ResourcesForm : Form
{
    private readonly NodeController _controller;
    private readonly ListView _shellsView;
    private readonly ListView _terminalsView;
    private readonly ListView _tabsView;
    private readonly Label _lockLabel;

    public ResourcesForm(NodeController controller)
    {
        _controller = controller;
        Text = "DSH Remote Node 资源";
        ClientSize = new Size(680, 460);
        StartPosition = FormStartPosition.CenterScreen;
        MinimizeBox = true;
        AutoScaleMode = AutoScaleMode.Dpi;

        _shellsView = new ListView
        {
            Dock = DockStyle.Fill,
            View = View.Details,
            FullRowSelect = true,
            GridLines = true,
        };
        _shellsView.Columns.Add("Shell ID", 110);
        _shellsView.Columns.Add("标题", 80);
        _shellsView.Columns.Add("状态", 70);
        _shellsView.Columns.Add("会话", 190);
        _shellsView.Columns.Add("未读字节", 80);

        _terminalsView = new ListView
        {
            Dock = DockStyle.Fill,
            View = View.Details,
            FullRowSelect = true,
            GridLines = true,
        };
        _terminalsView.Columns.Add("终端 ID", 110);
        _terminalsView.Columns.Add("标题", 130);
        _terminalsView.Columns.Add("状态", 70);
        _terminalsView.Columns.Add("会话", 190);
        _terminalsView.Columns.Add("PID", 60);
        _terminalsView.Columns.Add("尺寸", 60);

        _tabsView = new ListView
        {
            Dock = DockStyle.Fill,
            View = View.Details,
            FullRowSelect = true,
            GridLines = true,
        };
        _tabsView.Columns.Add("浏览器", 110);
        _tabsView.Columns.Add("标签 ID", 70);
        _tabsView.Columns.Add("标题", 220);
        _tabsView.Columns.Add("地址", 260);

        _lockLabel = new Label { Dock = DockStyle.Bottom, Height = 26, Text = "桌面锁：未占用", ForeColor = Color.DimGray };

        var tabs = new TabControl { Dock = DockStyle.Fill };
        var terminalPage = new TabPage("终端（资源）");
        terminalPage.Controls.Add(_terminalsView);
        var shellPage = new TabPage("命令 Shell");
        shellPage.Controls.Add(_shellsView);
        var tabPage = new TabPage("浏览器标签");
        tabPage.Controls.Add(_tabsView);
        tabs.TabPages.Add(terminalPage);
        tabs.TabPages.Add(shellPage);
        tabs.TabPages.Add(tabPage);

        var buttons = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            FlowDirection = FlowDirection.RightToLeft,
            Height = 48,
            Padding = new Padding(8, 6, 8, 8),
        };
        var close = new Button { Text = "关闭", Width = 84, Height = 30 };
        close.Click += (_, _) => Hide();
        var refresh = new Button { Text = "刷新", Width = 84, Height = 30 };
        refresh.Click += (_, _) => RefreshView();
        var closeTerminal = new Button { Text = "关闭选中终端", Width = 120, Height = 30 };
        closeTerminal.Click += (_, _) =>
        {
            if (_terminalsView.SelectedItems.Count == 0) return;
            var id = _terminalsView.SelectedItems[0].Text;
            if (_controller.TerminalSessions.CloseAny(id)) RefreshView();
        };
        buttons.Controls.Add(close);
        buttons.Controls.Add(refresh);
        buttons.Controls.Add(closeTerminal);

        Controls.Add(tabs);
        Controls.Add(_lockLabel);
        Controls.Add(buttons);
        RefreshView();
    }

    public void RefreshView()
    {
        try
        {
            var shells = _controller.Shells.Snapshot();
            _shellsView.BeginUpdate();
            _shellsView.Items.Clear();
            foreach (var shell in shells)
            {
                var item = new ListViewItem(Msg.Str(shell, "shell_id") ?? "");
                item.SubItems.Add(Msg.Str(shell, "title") ?? "");
                item.SubItems.Add(Msg.Str(shell, "status") ?? "");
                item.SubItems.Add(Msg.Str(shell, "session_id") ?? "");
                item.SubItems.Add(Msg.Int(shell, "unread_bytes", 0).ToString());
                _shellsView.Items.Add(item);
            }
            _shellsView.EndUpdate();

            var terminals = _controller.TerminalSessions.ResourcesJson();
            _terminalsView.BeginUpdate();
            _terminalsView.Items.Clear();
            foreach (var terminal in terminals)
            {
                var item = new ListViewItem(Msg.Str(terminal, "terminal_id") ?? "");
                item.SubItems.Add(Msg.Str(terminal, "title") ?? "");
                item.SubItems.Add(Msg.Str(terminal, "status") ?? "");
                item.SubItems.Add(Msg.Str(terminal, "session_id") ?? "");
                item.SubItems.Add(Msg.Int(terminal, "pid", 0).ToString());
                item.SubItems.Add($"{Msg.Int(terminal, "cols", 0)}x{Msg.Int(terminal, "rows", 0)}");
                if (Msg.Str(terminal, "status") == "exited")
                    item.ForeColor = Color.DimGray;
                _terminalsView.Items.Add(item);
            }
            _terminalsView.EndUpdate();

            _tabsView.BeginUpdate();
            _tabsView.Items.Clear();
            foreach (var browser in _controller.Bridge.StatusSnapshot()["browsers"] as JsonArray ?? new JsonArray())
            {
                if (browser is not JsonObject browserObj) continue;
                var browserId = Msg.Str(browserObj, "browser_id") ?? "";
                foreach (var tab in Msg.Arr(browserObj, "tabs") ?? new JsonArray())
                {
                    var item = new ListViewItem(browserId);
                    item.SubItems.Add(Msg.Long(tab, "tab_id", -1).ToString());
                    item.SubItems.Add(Msg.Str(tab, "title") ?? "");
                    item.SubItems.Add(Msg.Str(tab, "url") ?? "");
                    _tabsView.Items.Add(item);
                }
            }
            _tabsView.EndUpdate();

            var lockState = _controller.Desktop.LockState();
            _lockLabel.Text = Msg.Bool(lockState, "held", false)
                ? $"桌面锁：占用中（{Msg.Str(lockState, "op")} / {Msg.Str(lockState, "session_id")}）"
                : "桌面锁：未占用";
        }
        catch (Exception ex)
        {
            Log.Exception("resources refresh", ex);
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            Hide();
            return;
        }
        base.OnFormClosing(e);
    }
}
