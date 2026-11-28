# DSH Remote Nodes 插件

这是项目的 DSH Host 插件，负责节点配对、反向通道、`remote_*` 工具，以及 Web 管理面板和会话状态条。

## 安装

解压 `dsh-remote-nodes-plugin.zip`，在 DSH Web 的 **插件 → 添加插件** 中选择解压后的目录。刷新页面后，从左栏 **远程节点** 添加设备。

完整安装和配对步骤见项目根目录的 `README.md`。

## 配置

通常不需要修改配置。需要调整时，可在插件配置中使用以下键：

| 键 | 默认值 | 用途 |
|---|---|---|
| `channelPath` | `/remote-nodes/channel` | 节点 WebSocket 路径 |
| `reconnectGraceMs` | `120000` | 断线后保留未完成请求的时间 |
| `maxPendingPerSession` | `64` | 每个 DSH 会话的并发请求上限 |
| `stateFile` | `$DSH_HOME/remote-nodes/state.json` | 节点注册表位置 |

文件传输的默认单文件上限为 512 MiB；更严格的上限由协议和 Windows 节点配额共同决定。传输记录保存在 Host 进程内，插件重载后旧 `transfer_id` 只能报告 `unknown`，不能续传。

插件随包提供 cmd 与 Windows PowerShell 5.1 的方言指导：一个短的 system prompt section、一个 `remote-terminal-dialects` skill，以及 `remote_shell` 结果中的 `shell_kind`。节点应用 1.2.0 起支持终端 profile；更早的节点只支持 cmd，节点列表会显示兼容性和升级提示。

侧栏终端通过 owner-only WebSocket 桥 `/remote-nodes-admin/terminal` 驱动，经 `terminal.*` 与节点 ConPTY 通信；右侧栏 tab 使用随包提供的 xterm 6.0.0 + addon-fit 0.11.0（MIT，资产在 `lib/client-assets/`），从 `/remote-nodes-admin/assets/` 加载。它不接入官方 terminal tab。该能力通过 `terminal.sidebar.v1` 协商，需要节点 1.3.0+ 和插件 1.5.0+；旧节点仍可使用行式 Shell。

插件不加载 npm 运行时依赖；侧栏终端的 xterm 以 vendored 静态资产随包提供。功能设计和协议分别见 `docs/design.md` 与 `docs/protocol.md`。
