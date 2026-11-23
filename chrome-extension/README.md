# DSH Browser Bridge

这是 DSH Remote Nodes 的 Chrome 扩展。它连接本机 Windows 节点的回环 WebSocket，为 Agent 提供标签页和页面操作能力，不直接连接 DSH。

## 安装与配置

1. 打开 `chrome://extensions`，开启 **开发者模式**。
2. 选择 **加载已解压的扩展程序**，加载包含 `manifest.json` 的目录。
3. 在 Windows 节点的 **设置 → 浏览器桥接** 中复制端口和令牌。
4. 打开扩展选项页，填入端口和令牌并保存。
5. 保持浏览器运行，确认扩展显示已连接。

Windows 上建议使用解压目录安装。品牌 Chrome 137 及更高版本会忽略 `--load-extension`，节点不会自动安装扩展或修改现有浏览器配置。

## 权限与限制

扩展使用 `tabs`、`scripting`、`storage`、`webNavigation`、`debugger` 和 `<all_urls>`：

- 页面快照、点击和输入需要脚本注入及站点访问权限。
- `page.eval` 和部分回退操作需要 `debugger`，操作结束后会解除附着。
- 桥接地址、令牌和浏览器标识保存在扩展本地存储中。

扩展不加载远程代码，只连接配置的桥接地址。`page.eval` 能以页面权限执行 JavaScript，因此只应安装自己信任的版本。

`chrome://`、Chrome Web Store 等受限页面不能按普通页面操作。截图只覆盖活动标签页的可见区域；密码字段不会出现在快照中。

项目根目录的 `./scripts/build.sh extension` 会生成解压目录、ZIP 和本地签名 CRX。更多设计与限制见 `docs/design.md`。
