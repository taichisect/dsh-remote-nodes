# DSH Remote Nodes

## 项目简介

我用这个项目把自己的 Windows 电脑接入 DeepSeek Harness（DSH），在对话中使用它的 Shell、文件、Chrome 和桌面。

项目分为三个部分：Windows 节点负责执行，DSH 插件负责连接和工具注册，Chrome 扩展负责浏览器操作。节点主动连接 DSH，不需要在 Windows 上开放入站端口。

节点以当前 Windows 用户的管理员权限运行；同一个 DSH 实例中的会话都可以使用已配对的节点。我只在自己可信的设备上使用它，也会保护好 DSH Web 入口。

## 使用办法

### 准备

- DSH `0.2.3-alpha.2`，以及插件安装权限。
- Windows 10 22H2 或更高版本，x64。节点只在用户登录后运行。
- 需要浏览器能力时，准备 Chrome 116 或更高版本。
- 从 Releases 下载 Windows 安装包、DSH 插件包；浏览器扩展按需下载。

### 1. 安装 DSH 插件

解压 `dsh-remote-nodes-plugin.zip`，在 DSH Web 的 **插件 → 添加插件** 中选择解压后的目录。安装完成后刷新页面，左栏会出现 **远程节点**。

如果 DSH 前面有反向代理，需要允许 `/remote-nodes/channel` 的 WebSocket Upgrade。

### 2. 安装 Windows 节点并配对

1. 运行 `DshRemoteNodeSetup.exe` 并确认 UAC。安装器会为当前用户创建登录时启动的计划任务。
2. 在 DSH 左栏打开 **远程节点 → 添加设备**，生成配对码。
3. 在 Windows 托盘图标上右键，打开 **设置**，填入 DSH Web 地址和配对码，然后点击 **配对**。
4. 托盘和 DSH 面板都显示已连接后，就可以开始使用。

配对码在 10 分钟内有效，只能使用一次。删除设备后，这台电脑需要重新配对才能接入。

### 3. 配置 Chrome 扩展

不需要远程浏览器时可以跳过这一步。

1. 解压 `dsh-browser-bridge.zip`。
2. 打开 `chrome://extensions`，开启 **开发者模式**，选择 **加载已解压的扩展程序**。
3. 在节点设置的 **浏览器桥接** 中复制端口和令牌，填到扩展选项页并保存。
4. 保持这个浏览器运行。扩展显示已连接后，Agent 才能操作浏览器。

建议使用解压目录安装。Windows 版 Chrome 和 Edge 对非商店 CRX 有限制；Chrome 137 及更高版本也不能通过命令行自动加载扩展。节点不会修改日常浏览器配置。

### 4. 在对话中使用

可以直接提出这些要求：

- “列出已连接的远程节点。”
- “看看办公机的 C 盘还有多少空间。”
- “用远程浏览器打开 example.com，把截图发给我。”
- “关闭这个节点上由自动化打开的资源。”

会话输入框下方会显示已连接节点数量。DSH 面板中可以重命名或删除设备，节点托盘的 **资源** 窗口可以查看和清理本机资源。

### 升级与卸载

- **升级**：退出托盘程序，运行新版安装包覆盖安装。配对信息会保留。
- **卸载**：在 Windows 的“应用和功能”中卸载 DSH Remote Node。当前用户的凭据、设置和日志也会删除。
- **暂时停用**：从托盘菜单选择 **退出**。关闭状态窗口只会隐藏窗口，不会停止节点。

### 常见问题

- **配对失败**：重新生成配对码，并检查 DSH 地址是否填写正确。
- **节点一直未连接**：检查 Windows 到 DSH 的出站网络，以及反向代理是否放行 WebSocket。
- **浏览器不可用**：检查扩展是否启用，端口和令牌是否与节点设置一致，并保持浏览器运行。
- **锁屏后桌面操作失败**：这是当前的限制。Shell、文件和浏览器能力不受影响。
- **无法操作 UAC 确认窗口**：UAC 安全桌面需要本人在 Windows 上操作。
- **Shell 命令不适用**：远程 Shell 使用 `cmd.exe`，不适合多行块命令和全屏交互程序。

## 自行构建

需要 Node.js 22 和 .NET SDK 10。Windows 程序可以在 Linux 或 macOS 上交叉构建。

```bash
./scripts/build.sh            # 构建全部交付物
./scripts/build.sh plugin     # DSH 插件
./scripts/build.sh win        # Windows 节点和安装包
./scripts/build.sh extension  # Chrome 扩展、ZIP 和 CRX
./scripts/build.sh docs       # 复制 README、LICENSE 和 docs
```

产物写入 `build/`。构建脚本会优先使用仓库内已有的 `.tools/dotnet`，否则使用 `PATH` 中的 `dotnet`。

CRX 签名私钥默认读取 `.secrets/crx/dsh-browser-bridge.pem`，也可以用 `CRX_KEY` 指定。首次构建时会生成新私钥；需要保持扩展 ID 不变时，请保管并复用同一把私钥。私钥不应提交到仓库。

## 文档

- [功能设计](docs/design.md)：组件职责、连接方式、资源生命周期和运行限制。
- [线路协议](docs/protocol.md)：Host、Windows 节点和 Chrome 扩展之间的协议契约。

## 许可证

[MIT](LICENSE)
