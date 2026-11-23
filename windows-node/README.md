# Windows 节点

这里包含 DSH Remote Node 托盘程序和安装器。节点使用 C# / .NET 10，目标为 `net10.0-windows`、win-x64，自包含发布。

## 构建

在仓库根目录运行：

```bash
./scripts/build.sh win
```

产物包括 `DshRemoteNode.exe` 和 `DshRemoteNodeSetup.exe`，并复制到 `build/`。不需要第三方 NuGet 包。

## 运行方式

- 安装位置为 `%ProgramFiles%\DSH Remote Node`。
- 安装器为当前用户创建登录时运行、最高权限的计划任务。
- 节点不是 Windows 服务；未登录或退出托盘程序时离线。
- 设置和日志位于 `%LOCALAPPDATA%\DshRemoteNode`。
- 关闭状态窗口只会隐藏窗口，托盘菜单 **退出** 才会停止节点。
- 升级时退出节点并运行新版安装包；卸载会删除当前用户的设置、凭据和日志。

浏览器能力需要单独安装 `chrome-extension/` 中的扩展。扩展通过本机回环地址和令牌连接节点，节点不会修改日常浏览器配置。

## 已知限制

- 锁屏时桌面操作不可用，UAC 安全桌面需要本人操作。
- 桌面输入作用于当前真实桌面，不限制用户本人同时操作。
- Shell 使用 `cmd.exe`，不适合多行块命令和全屏交互程序。
- 浏览器扩展必须手动安装，并保持所在浏览器运行。

功能设计见 `docs/design.md`，线路协议见 `docs/protocol.md`。
