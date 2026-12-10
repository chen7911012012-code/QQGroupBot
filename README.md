# QQ Star Bot

按 GitHub star 自动审核 QQ 群入群申请。一个程序可以同时登录**两个机器人账号**，每个群各自绑定自己的 GitHub 项目，互不混用。

## 工作流程

1. 群里有人申请入群，申请里填了 GitHub username（入群问答或验证消息均可）。
2. 程序先查 GitHub 上有没有这个用户：
   - 没有 → 在群里提示「没有在 GitHub 上找到用户 xxx」。
   - 没填 username → 在群里提示「请填写 GitHub username」。
3. 再查这个人有没有给**本群配置的项目**点 star：
   - 点了 → 自动同意入群。
   - 没点 → 在群里提示去 `{repo}` 点 star。

## 面板

安装后启动，浏览器打开 `http://127.0.0.1:8899/?token=<panelToken>`。
token 在 `%LOCALAPPDATA%\QQStarBot\config.json` 的 `panelToken`。

面板五块：

- **机器人账号**：两个槽位，各自填 AppID / AppSecret，可以分别启用、分别连接、分别断开。
- **群与项目**：每个群一行，填这个群要查的 GitHub 项目链接，勾选「启用审核」。
- **提示文案**：三段文案可改，支持 `{user}` `{repo}` `{group}` `{account}`。
- **审核记录**：谁、哪个群、哪个项目、查了什么、结果是什么。
- **运行日志**：连接与事件日志。

## 多账号说明

两个账号是两条独立的 WebSocket 网关连接，各用各的 access_token，各有各的群列表与配置。
一个账号掉线不影响另一个。同一个 AppID 不要填到两个槽位（官方一个 AppID 只能有一个接收方）。

## 数据目录

`%LOCALAPPDATA%\QQStarBot\`

- `config.json`：面板 token、账号凭据、文案、可选 GitHub token
- `state.json`：群登记、审核记录、日志

## 从源码运行

```powershell
cd qqstarbot-app
node server.js
```

测试：

```powershell
node test/run.mjs     # 单元测试：用户名提取、项目链接、模板、GitHub 客户端
node test/e2e.mjs     # 端到端：两个账号 + 多群隔离 + 四条审核分支
```

## 可选：GitHub token

不填也能用（未登录 60 次/小时，够小群用）。填一个只读 token 可到 5000 次/小时。
