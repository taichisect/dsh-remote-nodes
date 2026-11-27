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

插件没有第三方运行时依赖。功能设计和协议分别见 `docs/design.md` 与 `docs/protocol.md`。
