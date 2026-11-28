# 功能设计

这个项目只面向个人设备。我把连接、执行和浏览器操作拆成三个组件，让 Windows 节点主动连接 DSH，安装端不需要开放入站端口。

## 组件

| 组件 | 职责 |
|---|---|
| DSH 插件 | 节点配对与注册、反向通道、Agent 工具、管理面板和会话状态条 |
| Windows 节点 | Shell、文件、桌面操作，以及本机浏览器桥接 |
| Chrome 扩展 | 在当前浏览器中执行标签页和页面操作 |

```text
DSH Web / Agent
       │
       │ 节点发起的 WSS
       ▼
DSH 插件 ◄──────────────── Windows 节点
                                ▲
                                │ 127.0.0.1 WebSocket + 令牌
                          Chrome 扩展
```

Chrome 扩展不直接连接 DSH。DSH 插件也不直接调用浏览器 API，所有浏览器操作都经过 Windows 节点转发给扩展。

## 配对与控制域

一个 DSH 实例对应一个控制域。节点配对后属于这个实例，迁移到另一个实例需要重新配对。

配对从 DSH 面板开始。面板生成一次性配对码，节点用它完成首次连接，随后取得 `node_id` 和随机令牌。Host 只保存令牌哈希，Windows 节点用 DPAPI CurrentUser 加密保存原始令牌。

节点属于实例，不属于某个 DSH 用户。同一实例中的会话都可以选择已配对节点，因此这个设计不适合作为多人共享环境下的权限边界。面板和管理 API 则只允许实例所有者操作。

删除设备会断开连接并删除注册记录。节点必须重新配对，不能凭旧令牌恢复。

## DSH 插件

插件在现有 DSH Web 服务器上提供两条路径：

- `/remote-nodes/channel`：节点反向 WebSocket 通道。HTTP 层允许匿名接入，节点在首帧中完成鉴权。
- `/remote-nodes-admin/*`：面板使用的管理 API，要求 owner 身份。

所有 `remote_*` 工具共用节点通道。工具调用时由 Host 注入会话 ID 和请求 ID，模型只选择目标节点及操作参数。

普通远程操作的目标节点可以由当前用户轮次中的结构化 `@节点` 引用填充；没有引用时仍要求
显式 `node_id`。canonical 引用只把 `node_id` 当身份，显示名称只用于界面。显式参数与
本轮引用冲突、或多个引用要求省略目标时，Host 在派发前拒绝，不会猜测或静默换节点。
删除、改名和资源释放等破坏性操作仍要求显式 `node_id`。

文件传输由 Host 编排，使用现有反向通道按固定大小顺序分块。模型只看到路径、进度、大小、
摘要和状态，文件字节不会进入工具结果、Agent 上下文或日志。节点和 Host 都使用临时文件，
完整长度与 SHA-256 校验通过后才原子发布；默认不覆盖已有目标。跨节点重启的传输不恢复，
结果不明时返回 `unknown`，不会自动重放提交。

左栏面板用于添加、查看、重命名和删除设备。会话状态条显示在线节点和当前活动。这两个界面读取 Host 状态，不另外建立节点连接。

节点注册表保存在 `$DSH_HOME/remote-nodes/state.json`。文件包含节点信息和令牌哈希，不保存原始令牌。

## Windows 节点

### 进程与权限

节点是当前用户的托盘程序，不是 Windows 服务。安装器创建“登录时运行、最高权限”的计划任务，因此 Shell、文件和桌面操作具有当前用户的管理员权限。

未登录或退出托盘程序时节点离线。项目不包含后台服务、看门狗和自动更新器，UAC 安全桌面仍需要本人操作。

设置和日志位于 `%LOCALAPPDATA%\DshRemoteNode`。卸载会删除当前用户的配置、凭据和日志。

### Shell 与文件

节点维护一组已探测的终端 profile。默认 profile 是 Windows 内置的 Windows PowerShell 5.1
（`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`，不要求额外安装 pwsh 7）；
cmd 作为第二个内置 profile 始终可用。节点只允许选择一个 active profile，切换时关闭该节点上
所有现有 Shell，因为一个 Shell 的方言在打开时固定，混合方言会让模型指导失效。

Shell 是持久的：可以连续执行命令、读取输出、写入标准输入或结束进程。每个 Shell 属于一个
DSH 会话，输出使用有界缓冲区，溢出时明确标记数据缺口。`hello`、`node.info` 和
`state_changed` 上报 active profile 与可用 profile；`shell.open`、`shell.list` 和
`shell.exec` 的 `shell_kind` 是该 Shell 的权威方言。Host 根据这个字段加载方言指导，不在
cmd 和 PowerShell 之间翻译命令。

节点应用 1.2.0 起支持终端 profile 和 PowerShell 行式 Shell；更早的节点只支持 cmd。Host
通过 `hello_ok.features` 和节点 `hello.features` 协商；旧 Host 连接新节点时，节点回退
cmd 并上报 `degraded: "host_unsupported"`，旧节点的 cmd 能力保持可用。DSH 侧在节点列表和
状态中显示版本与缺失能力，低于最低版本的节点不会被静默当作新节点使用。

行式 Shell 不适合多行块和全屏交互程序。侧栏持久终端与它分开，使用 Windows ConPTY：
每个终端是节点上的独立进程，输出原始 VT 字节流，支持全屏程序、resize 和通过输入字节发送
Ctrl-C。节点按 DSH 会话维护终端池，每个终端保留 2 MiB 有界原始输出，提供
`terminal.open/write/resize/read/close/list`，输出通过 `terminal_output`、退出通过
`terminal_exit` 通知。`node.resources` 的 `terminals` 只列这些用户终端；直接执行的
`remote_shell` 命令只在 `shells` 中，不冒充终端资源。

Host 通过 owner-only WebSocket 桥连接浏览器和节点，转发原始输出与输入；不把节点终端接入
官方 `terminalController`，因为官方 tab 绑定本地 Host 终端。客户端在右侧栏注册独立的
`multiple: true` tab，使用随插件打包的 xterm 6 + addon-fit 渲染；多窗口由多个右侧栏 tab
提供，全屏使用浏览器全屏或侧栏呈现，不修改官方 terminal tab。该能力通过
`terminal.sidebar.v1` 协商，最低节点 1.3.0、最低 Host 1.5.0；旧节点仍可使用行式 Shell。

cmd 行式 Shell 不再使用 `chcp 65001`；它按系统 OEM 代码页（中文 Windows 通常为 936）编码 stdin、解码 stdout，
因此中文命令和中文路径可以直接使用。OEM 代码页无法表示的字符（例如部分 emoji）仍需改用 PowerShell。

文件操作独立于 Shell，支持读写、目录、移动、删除和正则搜索。递归删除不跟随符号链接或 junction。单次文件读写受通道帧上限制约；较大的单个文件通过 Host 编排的 `remote_file_transfer` 推送或拉取，不把完整内容交给 Agent。传输只接受普通文件，默认不覆盖，并限制并发、单文件大小、暂存空间和完成状态保留时间。

### 桌面

桌面功能包括截图、鼠标、键盘、窗口枚举和聚焦。普通桌面操作使用单次操作锁，避免两个自动化操作同时控制输入；截图不获取这把锁。

锁屏时桌面操作返回 `session_locked`，Shell、文件和浏览器仍可运行。点击和输入作用于用户的真实桌面，单次操作锁不会阻止用户本人同时操作电脑。

## Chrome 扩展

扩展通过令牌连接节点的 `127.0.0.1` 桥接，提供标签页、页面快照、点击、输入、脚本执行、等待和截图能力。

我采用手动安装和附着方式，不让节点修改用户的浏览器配置。Windows 上推荐使用解压目录安装；CRX 主要用于支持非商店扩展的 Chromium 环境。CRX 的扩展 ID 来自签名公钥，自行签名时要复用私钥才能保持 ID 不变。

扩展需要 `tabs`、`scripting`、`storage`、`webNavigation`、`debugger` 和 `<all_urls>` 权限。其中：

- `scripting` 和 `<all_urls>` 用于在用户页面中执行快照和输入操作。
- `debugger` 用于页面脚本执行及必要的 CDP 回退，每次操作后解除附着。
- `storage` 只保存桥接配置和浏览器标识。

`page.eval` 能以页面权限执行 JavaScript，因此它和 Shell、文件操作一样属于完整远程控制能力。`chrome://`、Chrome Web Store 等受限页面不能按普通页面处理，截图也只覆盖活动标签页的可见区域。

## 会话资源与断线恢复

Shell、浏览器标签页、传输和任务按 DSH 会话归集，但资源由节点持有。会话删除或空闲不会自动清理远端资源；可以通过对应关闭操作、`remote_node_release`、托盘资源窗口或退出节点来清理。

断线期间，节点继续处理已经接收的操作并缓存最终结果。重连后 Host 使用 `probe` 查询结果，不重新执行请求。超过保留时间或节点重启后，无法确认的结果返回 `unknown`。

节点应用重启会生成新的运行标识，旧的资源句柄随之失效。Host 重载不会改变节点本身的运行标识。

具体消息、字段、超时和错误码见 [线路协议](protocol.md)。

## 日志与隐私

节点日志记录状态变化、重连原因、资源增减和错误等运行元数据，不记录命令内容、输出、文件内容、网页内容、DOM、输入文本或令牌。

DSH 状态文件只保存节点令牌哈希。配对码保存在内存中，一次性使用并限时有效。

这些措施用于减少凭据和内容泄漏，不改变软件本身具有完整远程控制权限这一事实。
