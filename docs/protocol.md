# DSH Remote Nodes — 线路协议 v1

本文档是三个交付物之间的权威契约：

| 组件 | 目录 | 运行时 |
|---|---|---|
| DSH Host 插件 | `host-plugin/` | DSH Host 进程内的 Node ESM |
| Windows 节点应用 | `windows-node/` | C# / .NET，`net10.0-windows`，自包含 win-x64 |
| Chrome 扩展 | `chrome-extension/` | MV3 service worker |

Host 插件拥有反向通道和全部 `remote_*` Agent 工具；Windows 节点应用拥有执行池；
Chrome 扩展只向本机节点应用提供浏览器能力。

## 1. 信任模型

- 一个 DSH 实例 = 一个封闭控制域（`instance_id`）。
- 节点只与一个实例配对；迁移必须重新配对。
- 一个 DSH 会话可以使用所有已注册且未删除的节点。`dsh_session_id` 是资源归属键，
  不是节点凭据。
- 节点持有 `node_id` + 配对时签发的秘密 `token`；Host 只保存 `sha256(token)`。
- 节点主动发起连接，并在首帧证明身份；TLS 由 DSH Web 服务器提供（WSS）。
- Host 不得信任模型提供的 `node_id`、`node_run_id`、`dsh_session_id` 或 `request_id`。
  `node_id` 来自已鉴权的连接；`dsh_session_id` 来自工具执行上下文；`request_id`
  由 Host 生成。

## 2. 传输

- URL：`wss://<dsh-web-origin>/remote-nodes/channel`（Host 插件注册在现有 DSH Web 服务器上，
  HTTP 层为 `auth: 'anonymous'`，首帧完成节点鉴权）。
- 每个节点进程一条 WebSocket 连接，所有 DSH 会话在其上多路复用。
- 文本帧、UTF-8 JSON。协议 v1 不使用二进制帧（二进制内容以 base64 传输）。
- Host 侧限制：单条入站帧最大 1 MiB（超出则关闭连接）、首帧 10 秒内到达、鉴权超时 10 秒、
  每 20 秒 ping 心跳、60 秒无 pong/流量视为死连接。
- 节点同样每 20 秒发送 WebSocket ping；应用层 `ping` 消息也被接受。
- `hello` 必须是第一条消息；在此之前发送任何内容都会以 1008 关闭连接。

### 信封

每条消息都是 JSON 对象，至少包含：

```json
{ "v": 1, "type": "<message type>" }
```

未知 `type` 会被忽略（向前兼容）；未知字段会被忽略；未知 `v` 以 `hello_error` /
关闭码 1002 拒绝。

## 3. 连接生命周期

```text
节点应用启动 / Host 可达
        │
        ▼
 TCP+TLS 连接 wss://<host>/remote-nodes/channel
        │
        ▼
 node → hello {mode:"register" | "pair", ...}
        │
        ▼
 host → hello_ok {instance_id, node_id, token?, heartbeat_ms, run_epoch}
     | host → hello_error {code, message}  → 关闭
        │
        ▼
 稳定状态：request/result、probe/probe_result、ping/pong
        │
        ├─ 网络中断 → 节点继续运行其执行池；按退避重连
        │              Host 在宽限期内保留未完成的 request id
        ├─ 节点应用重启 → 新 node_run_id；Host 使该节点旧的
        │                 资源句柄失效，并对旧 request id 发起 probe
        └─ Host 重启/插件重载 → 节点重连；node_run_id 不变
```

### 3.1 `hello`（node → host，首帧）

注册模式（已配对）：

```json
{
  "v": 1,
  "type": "hello",
  "mode": "register",
  "node_id": "node_0123456789abcdef",
  "token": "<base64url secret>",
  "instance_id": "<instance id the node was paired with>",
  "node_run_id": "run_<random hex>",
  "app": "DshRemoteNode/1.3.0",
  "os": "Windows 10.0.19045",
  "name": "DESKTOP-01",
  "capabilities": ["shell", "shell:cmd", "shell:powershell", "fs", "browser", "desktop", "file_transfer"],
  "terminal": {
    "profile_id": "powershell-5.1",
    "type": "powershell",
    "variant": "windows-powershell",
    "label": "Windows PowerShell 5.1",
    "version": "5.1.19041.7802",
    "degraded": null,
    "assumed": false
  },
  "terminals": [
    { "profile_id": "cmd", "type": "cmd", "variant": "cmd", "label": "Command Prompt", "available": true },
    { "profile_id": "powershell-5.1", "type": "powershell", "variant": "windows-powershell", "label": "Windows PowerShell 5.1", "available": true }
  ],
  "features": ["terminal.profiles.v1", "terminal.sidebar.v1"],
  "browser": { "bridge_port": 47831, "extension_connected": true },
  "elevated": true,
  "state": "connected",
  "queued": 0,
  "running": 0,
  "desktop_busy": false
}
```

配对模式（尚无凭据，或用户显式重新配对）：

```json
{
  "v": 1,
  "type": "hello",
  "mode": "pair",
  "pairing_code": "ABCD-EFGH",
  "node_run_id": "run_<random hex>",
  "app": "DshRemoteNode/1.3.0",
  "os": "Windows 10.0.19045",
  "name": "DESKTOP-01",
  "capabilities": ["shell", "shell:cmd", "shell:powershell", "fs", "browser", "desktop", "file_transfer"],
  "terminal": {
    "profile_id": "powershell-5.1",
    "type": "powershell",
    "variant": "windows-powershell",
    "label": "Windows PowerShell 5.1",
    "version": "5.1.19041.7802",
    "degraded": null,
    "assumed": false
  },
  "terminals": [
    { "profile_id": "cmd", "type": "cmd", "variant": "cmd", "label": "Command Prompt", "available": true },
    { "profile_id": "powershell-5.1", "type": "powershell", "variant": "windows-powershell", "label": "Windows PowerShell 5.1", "available": true }
  ],
  "features": ["terminal.profiles.v1", "terminal.sidebar.v1"],
  "browser": { "bridge_port": 47831, "extension_connected": false },
  "elevated": true,
  "state": "connected",
  "queued": 0,
  "running": 0,
  "desktop_busy": false
}
```

`token` 是秘密值，Host 用保存的 `sha256(token)` 比对。节点侧用 Windows DPAPI
（CurrentUser 作用域）加密保存原始 token。

### 3.2 `hello_ok`（host → node）

```json
{
  "v": 1,
  "type": "hello_ok",
  "instance_id": "inst_<random hex>",
  "node_id": "node_0123456789abcdef",
  "token": "<only in pair mode: the issued secret>",
  "heartbeat_ms": 20000,
  "new_run": true,
  "features": ["terminal.profiles.v1", "terminal.sidebar.v1"]
}
```

- `token` **只在配对模式的 `hello_ok`** 中出现；注册模式绝不会回显。
- `features` 是 Host 支持的可选能力列表；节点据此决定是否启用终端 profile。缺失时节点按旧 Host 处理并回退 cmd。
- 旧节点可以省略 `terminal`、`terminals` 和 `features`；Host 按“仅 cmd”处理。新节点上报的 `terminal` 是 active profile，`terminals` 是可用 profile 列表。
- 当 Host 之前没见过该节点当前的 `node_run_id` 时，`new_run` 为 `true`。节点必须丢弃
  自身旧的每会话资源句柄（节点已经重启或唤醒，按契约其执行池为空）。
- `hello_ok` 之后，Host 对保留的 request id 发起 probe（见 3.5），并发送 `host_state`
  （见 3.6）。

### 3.2.1 终端 profile 与兼容字段

节点只上报它实际可以启动的终端 profile。当前 type 取值：

- `cmd`：持久的 `cmd.exe` 行式 Shell。
- `powershell`：持久的 Windows PowerShell 5.1 行式 Shell。
- `bash`：预留给后续的 MSYS2；当前版本不发送，Host 遇到未知 type 会拒绝打开 Shell。

`terminal` 是 active profile，字段为：

- `profile_id`：稳定的 profile id，例如 `powershell-5.1`、`cmd`。
- `type` / `variant`：方言键与实现变体；PowerShell 5.1 为 `windows-powershell`。
- `label` / `version`：显示名和探测到的版本；版本探测失败时 `version` 为 `null`。
- `degraded`：节点回退原因，例如 `host_unsupported`、`legacy_node`；正常为 `null`。
- `assumed`：Host 为旧节点推断的 cmd 描述；真实节点上报 false。

`terminals` 是可用 profile 列表，每项含 `profile_id`、`type`、`variant`、`label`、`version`、
`available`；不可用时可带 `reason`。`node.info` 返回完整列表，`hello` 可以只带 active + 小列表。

`features` 是能力列表。节点 1.2.0 起上报 `terminal.profiles.v1`，1.3.0 起同时上报
`terminal.sidebar.v1`；Host 1.5.0 起同时上报两者。Host 的 `hello_ok.features` 缺失
`terminal.profiles.v1` 时，节点必须回退 cmd 并上报 `degraded: "host_unsupported"`；缺失
`terminal.sidebar.v1` 时不得接受 `terminal.open`。旧节点缺少整个字段时，Host 按“仅 cmd、
无侧栏终端”处理。

Host 在节点列表和 `remote_node_status` 中返回兼容性摘要（`app_version`、`supported_features`、
`unsupported_features`、`min_app`），并在 `remote_shell.open` / 侧栏终端桥打开前校验能力；
低于最低版本或未知方言的节点不会被静默使用。侧栏终端最低节点 1.3.0、最低 Host 1.5.0。

### 3.3 `hello_error`（host → node，随后关闭）

```json
{ "v": 1, "type": "hello_error", "code": "unknown_node", "message": "human readable" }
```

错误码：`bad_protocol`、`bad_hello`、`unknown_node`、`unauthorized`、`revoked`、
`bad_pairing`、`pairing_expired`、`instance_mismatch`、`host_busy`、`internal`。

托盘行为：

| 错误码 | 节点托盘状态 |
|---|---|
| `bad_pairing`、`pairing_expired` | 未注册 + 错误文本；保留已有凭据（如有） |
| `instance_mismatch` | 未注册 + “绑定实例不匹配，需要重新配对” |
| `revoked`、`unknown_node`、`unauthorized` | 未注册 + “配对已失效，需要重新配对” |
| `bad_protocol` | 未连接 + 错误文本（需要升级应用） |

### 3.4 `request`（host → node）

```json
{
  "v": 1,
  "type": "request",
  "request_id": "req_<uuid>",
  "dsh_session_id": "<DSH SessionId>",
  "op": "shell.exec",
  "params": { },
  "deadline_ms": 120000
}
```

- `deadline_ms` 是建议值：对于可能仍在执行且不可取消的操作，节点应停止等待并返回
  `running`，而不是把它当作失败。
- 节点必须并发接收请求；不同执行池可并行工作。运行中的任务不得阻塞控制消息。

### 3.5 `result` / `probe` / `probe_result`（重连连续性）

`result`（node → host）：

```json
{ "v": 1, "type": "result", "request_id": "req_...", "ok": true, "result": { } }
{ "v": 1, "type": "result", "request_id": "req_...", "ok": false, "error": { "code": "not_found", "message": "..." } }
```

断线后，节点会把**每个已接收请求的最终结果**保存在有界内存缓存中（默认 256 条，
TTL 10 分钟），即使连接断开也保留。Host 会在宽限期内（默认 120 秒，可配置）保留
未完成的 `request_id`。重连后 Host 发送：

```json
{ "v": 1, "type": "probe", "request_ids": ["req_a", "req_b"] }
```

节点对每个 probe 回答：

```json
{
  "v": 1,
  "type": "probe_result",
  "results": [ { "request_id": "req_a", "ok": true, "result": { } } ],
  "unknown": ["req_b"]
}
```

规则：

- 重放的 `request_id` 绝不能重新执行操作；节点返回缓存结果。
- `unknown` 表示结果已不在（节点重启、缓存淘汰）→ Host 将对应工具调用结算为 `unknown`。
- 有外部可见副作用的操作在双方都绝不会被重放。
- Shell 输出不参与 probe；它位于 shell 读取缓冲区中，DSH 会话重新建立 shell 句柄后
  通过 `shell.read` / `shell.result` 获取。
- 大数据结果不进入通用结果缓存。节点对请求执行中的重复 `request_id` 不得再次分派；
  已完成的大数据结果只保留有界 tombstone，probe 将其报告为 `unknown`，调用方必须用
  相应资源状态（例如 `fs.transfer.status`）恢复。小型控制结果仍按条数、总字节和 TTL
  缓存。
- 节点将 `probe_result` 按完整 JSON 帧的实际 UTF-8 字节拆成多帧发送；同一批 id 必须
  恰好出现在一个 result 或 unknown 列表中。Host 可以接收同一 probe 的多个
  `probe_result`。中途断线时，未结算 id 在下次重连后继续 probe。

### 3.6 `host_state`（host → node，hello_ok 之后及状态变化时）

```json
{
  "v": 1,
  "type": "host_state",
  "pending_requests": 3,
  "sessions": ["<dsh_session_id>", "..."],
  "server_time_ms": 1760000000000
}
```

仅为建议信息。节点不得因为某个会话从该列表中消失就使其资源失效（按产品设计，
资源生命周期由节点和本机托盘面板管理）。

### 3.7 `ping` / `pong`

```json
{ "v": 1, "type": "ping", "nonce": "123" }
{ "v": 1, "type": "pong", "nonce": "123" }
```

Host 每 `heartbeat_ms` 发送一次 `ping`；节点用相同 nonce 回复 `pong`。对称地，
节点也可以发送 `ping`，由 Host 回复。任意一侧在静默 60 秒后都认为连接已死。

### 3.8 `notify`（node → host，主动通知）

```json
{
  "v": 1,
  "type": "notify",
  "kind": "state_changed",
  "state": "connected",
  "queued": 1,
  "running": 2,
  "desktop_busy": false,
  "browser": { "bridge_port": 47831, "extension_connected": true },
  "terminal": {
    "profile_id": "powershell-5.1",
    "type": "powershell",
    "variant": "windows-powershell",
    "label": "Windows PowerShell 5.1",
    "version": "5.1.19041.7802",
    "degraded": null
  },
  "terminals": [
    { "profile_id": "cmd", "type": "cmd", "variant": "cmd", "label": "Command Prompt", "available": true },
    { "profile_id": "powershell-5.1", "type": "powershell", "variant": "windows-powershell", "label": "Windows PowerShell 5.1", "available": true }
  ],
  "features": ["terminal.profiles.v1", "terminal.sidebar.v1"]
}
```

用于在 `remote_node_status` 中镜像托盘状态，以及标记 shell 结果已就绪。`kind` 取值：
`state_changed`、`shell_state`、`browser_state`、`pairing_revoked`、`going_offline`，以及侧栏终端
的 `terminal_output`（`terminal_id`、`offset`、`data_b64`）和 `terminal_exit`
（`terminal_id`、`exit_code?`）。`terminal_output` 是原始 VT 字节的 base64 块。

## 4. 操作

`op` 是字符串值。每个 op 都返回对象。所有节点侧操作都归属于信封中的
`dsh_session_id`；节点按该 id 归集每会话资源。

### 4.1 Shell 池（`shell.*`）

每个 shell 都是节点拥有的长期行式终端子进程，方言由节点当前 active profile 决定（默认
Windows PowerShell 5.1，也可为 cmd）。一个 shell 只属于一个 DSH 会话。一个会话可以拥有
多个 shell；一个 shell 忙碌时，其他命令使用另一个 shell。节点切换 active profile 时会关闭
该节点上所有现有 shell，因为 shell 的方言在打开时固定。

- `shell.open` — `params: { cwd?, title? }` → `{ shell_id, cwd, title, shell_kind, terminal }`
  - `shell_kind` 是 `cmd` 或 `powershell`；`terminal` 是该 shell 固定的 profile 描述。
- `shell.exec` — `params: { shell_id, command, wait_ms? }` → `{ request_id, status, exit_code?, output?, output_gap?, shell_kind, terminal }`
  - 把命令写入 shell 的 stdin，最多等待 `wait_ms`（默认 15000，节点上限 120000）。若完成，
    返回 `status: "completed" | "failed"` 并包含自上次读取以来的最后一段输出（有界）。
    否则返回 `status: "running"` 和已产生的输出；调用方之后使用 `shell.read` /
    `shell.result`。
  - `status: "running"` 期间 shell 处于忙碌状态；对同一 shell 再次 `shell.exec` 返回
    `shell_busy`。
- `shell.read` — `params: { shell_id, max_bytes? }` → `{ data, eof, gap, unread_bytes, status }`
  - 返回 shell 尚未读取的输出。`gap: true` 表示由于节点的缓冲区上限（每 shell 1 MiB，
    丢弃最旧数据）有部分旧输出被丢弃。读取会把返回的字节从缓冲区移除。
- `shell.result` — `params: { shell_id }` → `{ request_id?, status, exit_code?, started_at?, ended_at?, output_gap? }`
  - shell 最后一条命令的最终结果，保留到下一条命令开始或 shell 关闭。
- `shell.write` — `params: { shell_id, data, newline? }` → `{ written }`（默认
  `newline: true`）。用于交互式程序。
- `shell.signal` — `params: { shell_id, signal: "ctrl-c" | "ctrl-break" | "kill" }` → `{ delivered }`
  - `ctrl-c`/`ctrl-break` 向 shell 的进程组发送控制台控制事件；如果平台拒绝，节点返回
    `{ delivered: false, code: "no_console" }`，调用方可以改用 `kill`。
- `shell.list` — `params: {}` → `{ shells: [ { shell_id, title, cwd, status, session_id, created_at, unread_bytes, gap, shell_kind, terminal } ] }`
- `shell.close` — `params: { shell_id }` → `{ closed }`（终止该 shell 进程树，不影响其他 shell）

输出/结果缓存规则：

- 每个 shell 有 1 MiB 环形缓冲区。溢出时丢弃最旧的未读字节，并把 shell 标记为 `gap`。
- shell 保留最后一条命令的元数据（request id、状态、退出码、时间戳）供 `shell.result` 使用。
- 长任务持续输出；完成时设置 `status: "completed" | "failed"` 并更新 `shell.result`。
- 节点正常退出会终止所有 shell 及其进程树；崩溃时只要求节点能力停止，残留 shell
  按设计是允许的。

### 4.1.1 侧栏终端（`terminal.*`）

侧栏终端与 `shell.*` 的行式 Shell 不同：每个 terminal 是独立 ConPTY，输出是原始 VT 字节流，
支持全屏程序、resize 和通过输入字节实现 Ctrl-C。它们不供模型工具使用，只由 Host 的
owner-only WebSocket 桥驱动；资源以 `terminals` 出现在 `node.resources`，释放 scope 为
`terminal`。一个 DSH 会话可以同时打开多个 terminal。

- `terminal.open` — `params: { cwd?, title?, cols?, rows? }` →
  `{ terminal_id, title, cwd, pid, cols, rows, status, terminal }`
  - 仅在双方协商 `terminal.sidebar.v1` 后可用；节点使用当前 active profile。
- `terminal.write` — `params: { terminal_id, data_b64 }` → `{ written }`
- `terminal.resize` — `params: { terminal_id, cols, rows }` → `{ cols, rows }`
- `terminal.read` — `params: { terminal_id, offset?, max_bytes? }` →
  `{ terminal_id, offset, next_offset, data_b64, gap, eof, status, exit_code?, cols, rows }`
  - `offset` 是从终端首字节起的绝对偏移；节点为每个 terminal 保留有界原始输出
    （当前 2 MiB）。`gap: true` 表示请求位置已被丢弃，返回从最早可用位置开始的数据；
    `eof` 表示进程已退出。该读取不消费缓冲，可用于重连重放。
- `terminal.close` — `params: { terminal_id }` → `{ closed: true }`
- `terminal.list` — `params: {}` → `{ terminals: [...] }`
- 通知：`terminal_output`（`terminal_id`、`offset`、`data_b64`）和
  `terminal_exit`（`terminal_id`、`exit_code?`）。`terminal_output` 的 `offset` 是该块首字节的
  绝对偏移。

### 4.2 文件系统池（`fs.*`）

异步文件操作，独立于 shell 池。没有跨操作全局锁；操作系统提供原子性的操作在 OS 层
是原子的。

- `fs.read` — `{ path, offset?, max_bytes?, encoding? }` → `{ path, data, encoding, eof, size }`
  （`encoding` 默认 `utf-8`，二进制可用 `base64`；单次 `max_bytes` 上限为 131072，
  不能作为大文件传输通道）
- `fs.write` — `{ path, data, encoding?, append?, create_dirs? }` → `{ path, bytes_written }`
  （单次 `data` JSON 字符串上限 131072 字符；大文件走 `fs.transfer.*`）
- `fs.list` — `{ path, recursive?, max_entries? }` → `{ path, entries: [ { name, path, type: "file"|"dir"|"symlink"|"other", size, mtime_ms } ], truncated }`
- `fs.stat` — `{ path }` → `{ path, type, size, mtime_ms, created_ms, attributes }`
- `fs.mkdir` — `{ path, recursive? }` → `{ path, created }`
- `fs.move` — `{ from, to, overwrite? }` → `{ from, to }`
- `fs.delete` — `{ path, recursive? }` → `{ path, deleted }`（递归删除时绝不跟随符号链接/junction）
- `fs.search` — `{ path, pattern, glob?, max_matches? }` → `{ matches: [ { path, line, text } ], truncated }`
  - `pattern` 是正则表达式；`glob` 过滤文件名。

### 4.3 浏览器池（`browser.*`）

节点拥有本地浏览器桥接（`127.0.0.1:<bridge_port>` 上的 WS 服务器），由 Chrome 扩展连接。
节点从不直接说 CDP；页面操作由扩展实现。节点按标签页串行化操作并路由给扩展。

锁：每个操作在其持续期间获取 `(browser_instance, tab_id)` 锁；不同标签页可并行；相同
标签页的操作排队，15 秒超时后返回 `tab_busy`。枚举类操作不取锁。

- `browser.status` — `{}` → `{ extension_connected, browsers: [ { browser_id, name, version, tabs: [ { tab_id, title, url, active } ] } ] }`
- `browser.ensure` — `{ launch?, timeout_ms? }` → `{ extension_connected, launched }`
  （没有扩展连接时启动配置的 Chrome）
- `browser.tabs` — `{ browser_id? }` → 与上面相同的 `browsers` 结构
- `browser.open` — `{ url, active?, browser_id? }` → `{ tab_id, browser_id, url }`
- `browser.close` — `{ tab_id }` → `{ closed }`
- `browser.navigate` — `{ tab_id, url, wait_ms? }` → `{ tab_id, url, status }`
- `browser.snapshot` — `{ tab_id, include_text?, max_chars?, max_elements? }` → `{ tab_id, url, title, text?, elements: [ { ref, tag, role, name, type?, value?, selector, rect, disabled?, focused? } ], partial }`
  - 快照时扩展会分配稳定的 `data-dsh-ref="eN"` 属性；`selector` 为 `[data-dsh-ref="eN"]`。
- `browser.click` — `{ tab_id, ref?, selector?, x?, y?, button?, click_count? }` → `{ clicked, url_after? }`
- `browser.type` — `{ tab_id, ref?, selector?, text, clear?, submit? }` → `{ typed }`
- `browser.key` — `{ tab_id, key, modifiers? }` → `{ dispatched }`
  （`key` 支持 `Enter`、`Tab`、`ArrowDown`、`Escape` 和单个字符；`modifiers` 如 `["ctrl"]`）
- `browser.eval` — `{ tab_id, expression, await_promise? }` → `{ value, type }`
  （JSON 安全序列化值，有界）
- `browser.screenshot` — `{ tab_id, format?: "png"|"jpeg", quality? }` → `{ data_b64, media_type, width, height }`
- `browser.wait` — `{ tab_id, for: "load"|"idle"|"selector"|"text"|"url", selector?, text?, url_pattern?, timeout_ms? }` → `{ satisfied, elapsed_ms }`

浏览器资源的来源会被跟踪：`browser.open` 打开的标签页是节点创建的；在已附着浏览器中
发现的标签页是用户标签页。`node.release` 会关闭节点创建的标签页，并从用户标签页上
解除附着而不关闭它们。

### 4.4 桌面能力（`desktop.*`）

桌面操作不属于任何池。每个操作都要获取**单次操作桌面锁**；如果锁已被其他操作持有，
新请求立即返回 `desktop_busy`（不排队）。锁总是在 `finally` 中释放，包括出错、超时
或取消的情况。截图**不**取锁。

锁屏语义：用户会话锁定时，`desktop.*` 返回 `session_locked`；Shell/文件/浏览器仍可用。

- `desktop.screenshot` — `{ format?, quality? }` → `{ data_b64, media_type, width, height, session_locked }`
- `desktop.click` — `{ x, y, button?: "left"|"right"|"middle", double? }` → `{ clicked }`
- `desktop.move` — `{ x, y }` → `{ moved }`
- `desktop.type` — `{ text, interval_ms? }` → `{ typed_chars }`
- `desktop.key` — `{ keys: "CTRL+SHIFT+S", repeat? }` → `{ dispatched }`
  （Win32 虚拟键；支持单个字符）
- `desktop.scroll` — `{ x, y, delta, horizontal? }` → `{ scrolled }`
- `desktop.windows` — `{}` → `{ windows: [ { hwnd, title, class, rect: {x,y,w,h}, visible, minimized, process_name, pid } ] }`
- `desktop.focus` — `{ hwnd?, title? }` → `{ focused, hwnd }`
- `desktop.state` — `{}` → `{ session_locked, session_id, has_desktop, dpi_scale }`

### 4.5 节点控制（`node.*`）

- `node.info` — `{}` → `{ node_id, node_run_id, app_version, os, elevated, autostart, uptime_ms, tray_state, bridges, browser, capabilities, terminal, terminals, features, host_features }`
- `node.resources` — `{}` → `{ shells: [...], terminals: [...], tasks: [...], browsers: [...], sessions: [...], transfers: [ { transfer_id, session_id, direction, status, path, size, next_offset, started_at_ms } ], desktop_lock: { held, session_id?, request_id?, op?, since_ms? } }`
  - `terminals` 是侧栏 ConPTY 终端资源；直接执行的 `shell.*` 命令只在 `shells` 中，不混入
    `terminals`。
  （传输只列元数据，不包含文件内容）
- `node.cancel` — `{ request_id }` → `{ cancelled }`
  （只取消支持取消的操作；shell 命令通过 `shell.signal` / `shell.close` 停止）
- `node.release` — `{ scope: "all"|"shell"|"terminal"|"browser"|"fs"|"desktop", id? }` →
  `{ released: { shells, terminals, tabs, tasks, transfers } }`
  - `scope: "terminal"` 加 `id` 关闭一个指定终端；无 `id` 关闭该 DSH 会话的全部侧栏终端。
  （`fs`/`all` 会取消当前会话未完成的传输并删除未发布临时文件）
- 节点退出通知是 **notify**，不是 request：断开前节点发送
  `{ "v":1, "type":"notify", "kind":"going_offline", "reason":"user_exit"|"suspend"|"unpair" }`。
  Host 立即把节点标记为离线，并把未完成请求结算为 `unknown`（而不是失败）。
  协议 v1 没有 `node.going_offline` 请求 op。

### 4.6 单文件传输（`fs.transfer.*`）

文件传输始终按一个普通文件处理，目标路径必须是远端驱动器绝对 Windows 路径；首版拒绝
UNC、设备路径和 alternate data stream。传输由 Host 编排，两个方向都使用固定大小的
顺序块；块内容只出现在 `fs.transfer.read/write` 的线路结果中，不进入 Agent 工具结果或
日志。

公共字段：

- `transfer_id` 由 Host 生成，格式 `xfr_<随机标识>`；节点把它绑定到
  `dsh_session_id`、节点当前 `node_run_id`、方向、路径和大小。
- `sha256` 是小写十六进制 SHA-256。
- 所有偏移和大小都是非负安全整数；`offset` 必须严格等于节点当前 `next_offset`。
- 数据块结果属于 bulk：节点不缓存内容；完成后仅保留 tombstone，probe 将该请求报告为
  `unknown`。Host 必须查询 `fs.transfer.status` 后从未确认的 offset 恢复。
- 同一块按 `(transfer_id, offset, sha256)` 幂等。完全相同内容返回原 ack 且不重写；
  同 offset 不同内容返回 `chunk_conflict`；缺口或重叠返回当前 `next_offset`，不得截断重来。

`fs.transfer.begin` — `params: { direction: "send"|"receive", transfer_id, path, size?, overwrite?, create_dirs? }`

- `send`：节点读取 `path`。`size` 忽略；节点打开一次稳定源句柄，返回实际大小。
- `receive`：节点准备接收 `size` 字节。目标默认不得已存在；`overwrite: true` 显式允许
  最终替换。临时文件必须位于目标同卷，提交前绝不发布。
- 返回 `{ transfer_id, direction, path, status, size, next_offset: 0 }`。
- 同一 `transfer_id` 重复 begin 必须返回同一状态，不得重置已接收数据。

`fs.transfer.write`（仅 receive）— `params: { transfer_id, offset, data_b64, sha256 }`

- 返回 `{ transfer_id, offset, bytes, next_offset, duplicate }`。
- 写入前校验 base64、块摘要、offset 和声明总大小；数据结果不缓存。

`fs.transfer.read`（仅 send）— `params: { transfer_id, offset, max_bytes }`

- 返回 `{ transfer_id, offset, data_b64, sha256, bytes, eof, next_offset, total_size }`。
- `max_bytes` 和 Host 的块大小建议为 262144 字节，完整 JSON 帧必须小于 1 MiB。
- 节点从 begin 打开的同一句柄顺序读取，不按路径重新打开。数据结果不缓存。
- 节点为每个 send 传输保留最近一块（最多 256 KiB）。如果该块的结果在链路上丢失，Host 查询
  status 后可以用**新 request_id** 再次请求同一个 `offset`，节点返回同一块且不推进
  `next_offset`、不重复累计摘要；更早的 offset 仍返回 `chunk_gap`。

`fs.transfer.commit` — `params: { transfer_id, size, sha256 }`

- `receive`：节点校验累计长度和整文件摘要，在 commit 点重新检查覆盖规则，然后原子发布。
- `send`：节点确认源句柄已读到 EOF，校验源文件在传输期间没有被替换或修改，并返回
  实际发送摘要；Host 只有收到相同摘要后才发布本地临时文件。
- 返回 `{ transfer_id, status: "completed", path, size, sha256 }`。
- commit 是单-flight；重复 commit 返回同一终态。结果无法确认时必须报告 `unknown`，
  调用方不得自动重新 commit。

`fs.transfer.status` — `params: { transfer_id }`

- 返回 `{ transfer_id, direction, status, path, size, next_offset, total_size?, sha256?, error? }`。
- `status` 取值：`receiving`、`sending`、`committing`、`completed`、`failed`、`aborted`。
- 状态绑定创建它的 DSH 会话；其他会话查询返回 `transfer_not_found`。
- 节点重启后状态消失。Host 必须把此前未完成的传输结算为 `unknown`。

`fs.transfer.abort` — `params: { transfer_id }`

- 关闭句柄并删除未发布临时文件。已 completed 的传输返回 completed，不得删除已发布文件。
- 重复 abort 返回同一终态。

限制：每会话最多一个进行中的传输，每节点最多两个；同一传输同一时刻只有一个未确认
块。节点和 Host 都限制单文件大小、会话暂存字节和完成状态保留时间。进行中的传输在
长时间没有任何块活动后会超时并清理，避免断线后永久占用名额。超出配额返回
`quota_exceeded`，不分配完整文件内存。

### 4.7 错误对象

```json
{ "code": "shell_not_found", "message": "no shell with this id in the current session" }
```

错误码：`bad_request`、`unknown_op`、`unknown_session`、`not_found`、`shell_busy`、
`shell_not_found`、`tab_busy`、`tab_not_found`、`browser_unavailable`、
`extension_unavailable`、`session_locked`、`desktop_busy`、`desktop_unavailable`、
`access_denied`、`io_error`、`timeout`、`not_supported`、`internal`、`unknown`、
`transfer_busy`、`transfer_not_found`、`chunk_conflict`、`chunk_gap`、
`size_mismatch`、`hash_mismatch`、`source_changed`、`target_changed`、
`quota_exceeded`、`payload_too_large`。

## 5. 配对流程

```text
用户：请 Agent 生成配对码
Agent：remote_node_admin { action: "pair_begin" }
Host：生成 8 位一次性配对码，TTL 10 分钟，返回给用户展示
用户：在 Windows 节点应用中输入 DSH 地址 + 配对码
节点：连接，发送 hello {mode: "pair", pairing_code}
Host：校验配对码（单次使用），签发 node_id + token，保存哈希，
      回复 hello_ok，持久化注册表
节点：用 DPAPI 保存 node_id/token/instance_id/dsh_url，正式连接
```

- 配对码使用 Crockford base32，格式 `XXXX-XXXX`，不区分大小写；每个码最多尝试 5 次，
  超过后作废。
- 配对按来源 IP 限速：每分钟最多 10 次尝试。
- 同一台机器重新配对会得到新的 `node_id`；旧记录必须删除（面板中的 **删除设备**
  会移除记录，不保留归档行）。

## 6. Host 持久化

`$DSH_HOME/remote-nodes/state.json`（回退 `~/.dsh/remote-nodes/state.json`）：

```json
{
  "version": 1,
  "instance_id": "inst_<random hex>",
  "nodes": {
    "node_...": {
      "node_id": "node_...",
      "name": "DESKTOP-01",
      "token_sha256": "<hex>",
      "platform": "Windows 10.0.19045",
      "app_version": "DshRemoteNode/1.1.0",
      "capabilities": ["shell", "fs", "browser", "desktop", "file_transfer"],
      "created_at_ms": 1760000000000,
      "last_seen_ms": 1760000000000,
      "last_run_id": "run_...",
      "revoked": false,
      "revoked_at_ms": null
    }
  }
}
```

写入是原子的（临时文件 + rename）。文件中不包含原始 token。

`revoked` / `revoked_at_ms` 是旧版字段：插件 1.1.0 及更早版本会保留已吊销的配对记录，
而不是删除它。当前版本在删除设备时会删除整行，因此新状态文件中没有 revoked 记录；
旧记录在从面板删除前仍会拒绝其 token（`hello_error` 码 `revoked`）。

## 7. 浏览器桥接协议（节点 ↔ Chrome 扩展）

本地 WebSocket：`ws://127.0.0.1:<bridge_port>/extension?token=<bridge_token>`。

`bridge_port` / `bridge_token` 是节点应用设置（默认端口 47831）；token 生成一次并保存在
节点设置中，用户手动安装（附着）的浏览器需要在扩展选项页填入。扩展重连循环使用
1 秒 → 30 秒的指数退避。回环连接不使用 TLS；token 用于向节点认证扩展。

扩展配置解析顺序：

1. `chrome.storage.local`（手动选项保存，用于用户自己的浏览器）；
2. 扩展根目录下可选的 `bridge-config.json`
   （`{ "host": "127.0.0.1", "port": 47831, "token": "..." }`），由节点应用在启动其
   托管浏览器前写入 `%LOCALAPPDATA%\DshRemoteNode\managed-ext\` 副本，并供自动化测试使用；
   交付的扩展中不包含此文件；
3. 默认值 `127.0.0.1:47831` 与空 token（配置前连接会被拒绝）。

扩展首帧：

```json
{ "v": 1, "type": "register", "browser_id": "br_<uuid>", "browser_name": "Chrome", "browser_version": "158.0.8127.37", "extension_version": "1.0.0", "tabs": [ { "tab_id": 12, "title": "...", "url": "..." } ] }
```

节点回答：

```json
{ "v": 1, "type": "register_ok", "heartbeat_ms": 20000 }
```

节点 → 扩展命令：

```json
{ "v": 1, "type": "command", "command_id": "cmd_<uuid>", "op": "tab.snapshot", "params": { "tab_id": 12 } }
```

扩展 → 节点回复：

```json
{ "v": 1, "type": "command_result", "command_id": "cmd_<uuid>", "ok": true, "result": { } }
{ "v": 1, "type": "command_result", "command_id": "cmd_<uuid>", "ok": false, "error": { "code": "...", "message": "..." } }
```

扩展 → 节点事件：`browser_event`（`tab_created`、`tab_updated`、`tab_removed`、
`browser_closing`），以及 `ping`/`pong`。

扩展 op（`op`）：`browser.info`、`tab.list`、`tab.open`、`tab.close`、`tab.navigate`、
`tab.snapshot`、`page.click`、`page.type`、`page.key`、`page.eval`、`tab.screenshot`、
`tab.wait`。

扩展不能启动、停止或控制节点应用；如果桥接不可达，浏览器能力就是不可用。

## 8. DSH 会话 ↔ 节点会话

- Host 从工具执行上下文（`exec.agent.id`）取得 `dsh_session_id`，没有该 id 的工具调用
  会被拒绝。
- 每个远程 op 都携带该 id 派发；节点首次使用时创建空的每会话上下文，并按该 id 归集
  所有 shell、浏览器标签页和任务记录。
- DSH 会话被删除、空闲或处置时不会自动清理；资源通过 `node.release`、各关闭工具、
  本机托盘资源面板或节点退出来关闭。
- 会话 id 在 DSH 重连和节点重连后保持不变；节点进程启动或唤醒时 `node_run_id` 变化，
  使所有旧资源句柄失效。
- Host 可以在用户消息中识别节点引用。canonical 形式是
  `@[<label>](dsh-remote-node:<node_id>)`，identity 只取 `node_id`，label 不参与解析。
  Host 只在当前用户轮次的直接消息中解析引用，并在同轮工具调用执行前按
  `exec.rootCallId` 对应 `tool/call` 的 `turn/step` 复核。`@名称` 普通文本不绑定节点。
- 一个当前轮次引用可以填充省略的 `node_id`；显式参数与引用不一致时，Host 必须在派发前
  以 `node_selection_conflict` 拒绝。多个不同引用不设默认节点；省略目标时返回
  `node_selection_ambiguous`，显式参数只能选择引用集合中的节点。删除、改名、release
  等破坏性操作仍要求显式 `node_id`。

## 9. 工具面（Host 插件）

工具名使用 `remote_` 前缀，绝不把 `node_id` 当作会话 id 暴露。普通远程操作可以省略
`node_id`，由当前轮次的结构化 `@节点` 引用解析；没有引用时仍必须显式提供。

| 工具 | 用途 |
|---|---|
| `remote_node_list` | 列出已注册节点及其在线/运行/能力/活动状态 |
| `remote_node_status` | 单个节点的连接、执行池、锁、桥接和托盘状态 |
| `remote_node_admin` | `pair_begin`（生成一次性配对码）、`rename`、`delete`（删除设备与凭据，不保留归档） |
| `remote_shell` | 在节点当前终端方言（默认 Windows PowerShell 5.1，可选 cmd）的持久 shell 上执行 `open`、`exec`、`read`、`result`、`write`、`signal`、`list`、`close` |
| `remote_fs` | `read`、`write`、`list`、`stat`、`mkdir`、`move`、`delete`、`search` |
| `remote_file_transfer` | `push`、`pull`、`status`、`cancel`；在 DSH 本地路径与节点绝对路径之间传输单个普通文件 |
| `remote_browser` | 通过节点的 Chrome 扩展桥执行 `status`、`ensure`、`tabs`、`open`、`close`、`navigate`、`snapshot`、`click`、`type`、`key`、`eval`、`screenshot`、`wait` |
| `remote_desktop_screenshot` | 以图片附件形式返回桌面截图 |
| `remote_desktop` | `click`、`move`、`type`、`key`、`scroll`、`windows`、`focus`、`state` |
| `remote_node_resources` | 查看活跃 shell、侧栏终端、任务、标签页、传输与桌面锁 |
| `remote_node_release` | 关闭节点上的单个资源或全部资源；`fs` scope 同时取消该会话的未完成传输 |

结果约定：每个工具都返回一个 JSON 对象，至少包含 `node_id`，以及 op 结果或 `error`
对象。只有 DSH 侧问题（未知节点、节点离线、超时、目标选择冲突）才让工具调用失败
（抛错）；节点侧 op 错误以 `ok: false` 返回在结果值中，便于模型推理。连接在宽限期后
丢失的请求返回 `status: "unknown"`（绝不静默重试）。`remote_file_transfer` 只返回
路径、大小、进度、摘要和状态，不返回文件内容。

## 10. 版本

- `v` 是协议版本（当前为 1）。新增可选字段和新 op 向前兼容；不兼容改动会提升 `v`。
- 文件传输通过节点 capability `file_transfer` 协商。旧节点没有该能力时，Host 在发送
  `fs.transfer.*` 前返回清晰错误；不会把 `unknown_op` 当作传输失败重试。
- 节点上报 `app` 版本；当节点需要升级时，Host 会在 `hello_ok` 中返回 `min_app`。
- 终端 profile 通过 `terminal.profiles.v1` 协商，并由节点 app 版本（最低 1.2.0）与
  `features` 双重确认。侧栏终端通过 `terminal.sidebar.v1` 协商（最低节点 1.3.0、最低
  Host 1.5.0）。Host 在节点列表/状态中显示 `supported_features` 与
  `unsupported_features`；低于最低版本或未知方言时拒绝打开新 shell，旧节点的 cmd 能力
  仍可用。Host 在 `hello_ok.features` 中声明支持；节点在旧 Host 上回退 cmd 并上报
  `degraded: "host_unsupported"`。
