# AGENTS.md

这些约定适用于整个仓库。修改代码前先读相关实现、`docs/design.md` 和必要的协议章节，不要只根据文档猜测行为。

## 项目边界

- 这是用于个人可信设备的远程控制项目，不是多用户权限系统。
- 三个交付物分别是 `host-plugin/`、`windows-node/` 和 `chrome-extension/`。
- 不添加贡献者指南、Pull Request 流程或社区治理内容。
- 不引入 SSH、SCP、远程端口隧道或对应的辅助脚本、环境变量和测试入口。
- 不读取或提交 `.env`、`.secrets/`、`.local/` 中的个人环境信息。文档和测试使用示例地址，不写真实主机、账号、内网地址或凭据。
- 三个组件目前没有第三方运行时依赖。新增运行时依赖前先征得明确同意。

## 代码结构

| 路径 | 职责 |
|---|---|
| `host-plugin/index.js` | 插件接线、配置校验、路由和工具注册 |
| `host-plugin/lib/` | 通道、注册表、协议、管理 API 和 Agent 工具 |
| `host-plugin/client.js` | DSH Web 管理面板和会话状态条 |
| `host-plugin/docs/DETAIL.md` | DSH 插件详情页内容 |
| `windows-node/src/DshRemoteNode/` | Windows 托盘节点、执行池和本机浏览器桥接 |
| `windows-node/src/DshRemoteNodeSetup/` | 内嵌节点程序的提权安装器 |
| `windows-node/test-tools/` | 不依赖 SSH 的协议测试工具 |
| `chrome-extension/src/` | MV3 service worker、桥接协议和页面操作 |
| `chrome-extension/test/unit/` | 扩展单元测试 |
| `scripts/build.sh` | 构建交付物并复制发布文档 |
| `scripts/verify-ui.mjs` | 通过本机 Chrome DevTools Protocol 校验已有 DSH 页面 |

## 本地验证

默认只运行本地测试，不连接个人设备或外部服务：

```bash
cd host-plugin && node --test test/
cd chrome-extension && bash test/check-syntax.sh && node --test test/unit/
```

按修改范围构建：

```bash
./scripts/build.sh plugin
./scripts/build.sh extension
./scripts/build.sh win
./scripts/build.sh docs
```

Windows 构建需要 .NET SDK 10。完整构建使用 `./scripts/build.sh`。不要手工编辑 `build/` 中的副本；修改源文件后重新构建。

`scripts/verify-ui.mjs` 只用于明确要求的 UI 验证。它连接现有的本机 CDP 端口，不为它增加 SSH 隧道或远程通联步骤。

## 通道和协议约束

- `docs/protocol.md` 是线路协议的唯一权威文档。修改协议行为时同步更新它，并保持协议版本规则。
- 节点身份来自已鉴权的连接，DSH 会话 ID 来自工具执行上下文，请求 ID 由 Host 生成；不要改用模型输入代替这些值。
- Host 只保存令牌哈希。节点使用 Windows DPAPI CurrentUser 保存原始令牌。
- 配对码一次性使用，并具有有效期和尝试次数限制。不要在日志、状态文件或文档中记录真实配对码和令牌。
- 管理 API 必须保持 owner 校验。节点通道的 HTTP 层匿名不代表可以省略首帧鉴权。
- 断线重连通过 `probe` 补取结果，不自动重放有副作用的操作。无法确认的结果必须报告为 `unknown`。
- 心跳、超时、缓存容量等数值以协议和实现为准，不在其他文档维护一份容易过期的副本。

## 资源和安全约束

- 节点属于 DSH 实例，不属于某个 DSH 用户。不要在没有明确设计要求时把现有模型改成多用户 ACL。
- Shell、浏览器标签页和任务按 DSH 会话归集，但资源生命周期由节点管理。DSH 会话删除或空闲时不会自动清理远端资源。
- 桌面操作使用单次操作锁，竞争请求返回 `desktop_busy`；截图不取这把锁。锁屏时返回 `session_locked`。
- Windows 节点以当前用户的管理员权限运行，不是 Windows 服务。不要添加后台服务、看门狗或静默更新器。
- 日志只记录运行元数据，不记录命令、输出、文件内容、网页内容、DOM、输入文本或令牌。
- Chrome 扩展只连接本机回环桥接。不要让它直接连接 DSH，也不要静默修改用户的浏览器配置。
- 浏览器扩展需要手动安装。自动化测试可以使用独立测试 profile，但不能操作用户的日常浏览器 profile。
- 文件删除不能跟随符号链接或 junction。破坏性远程操作沿用现有的明确参数和错误语义。

## 文档约定

- `README.md` 面向使用者，保留开发者的第一人称，写到能够安装、配对、配置浏览器和自行构建。
- `docs/design.md` 解释功能设计和限制；`docs/protocol.md` 记录协议契约。
- `AGENTS.md` 只写 AI 修改项目时需要的约束和命令，不承担用户教程。
- 随交付物打包的组件 README、插件详情和安装器说明保持简短，并保证脱离源码仓库后仍有必要信息。
- 使用直接、具体的表述。避免宣传语、重复保证、过度加粗和没有实际信息的总结。
- 不在文档中恢复 SSH 联调过程、个人开发经历或参与开发指引。
- 移动或重命名文档后，同时更新源码注释、组件说明、测试描述和构建脚本中的引用。

## Git 提交

- Commit 标题必须使用中文，直接说明修改内容；需要正文时也用中文补充主要变更和验证结果。
- 提交前检查工作区差异和文件清单，不把构建产物、本地环境、日志或签名材料带入提交。

## 完成修改前

1. 运行与改动相关的本地测试；构建逻辑或文档结构变化时运行 `./scripts/build.sh docs`。
2. 检查旧文档路径和已删除测试入口没有残留引用。
3. 检查新增文件不包含真实环境信息、令牌或个人设备名称。
4. 区分源文件和 `build/` 生成物，并说明实际执行过哪些验证。
