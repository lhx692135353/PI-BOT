# Pi Bot 电脑端

Pi Bot 的电脑端是 Bot 们的 **harness**：登录后这台电脑注册到你的账号，Bot 在这里读写资料库、执行命令和运行 Web 功能测试。支持 Bot 私有 skills 和通过 Server 提供的联网搜索。

聊天输入框的「＋」可选择图片，也支持拖入图片或粘贴截图。发送前可预览、移除，支持只发图片；历史图片点击可放大。支持 JPEG、PNG、WebP、GIF，单条消息最多 10 件附件（图片和文件合计），单张原图不超过 20 MB、图片原图合计不超过 32 MB；模型需要支持视觉输入。

图片功能需同步升级 API、Worker、Runner 和客户端；服务端启动时自动应用 `0011-message-images` 迁移。

- 每个 Bot 的资料库是 `~/pi-bot/<slug>/`，可以用文件管理器打开。
- Bot 默认只能碰自己的资料库；要访问外面的路径（如 `~/Desktop`）会先弹出审批，由你在电脑或手机上批准，只对本次任务有效。
- 模型由管理员在云端后台配置，执行电脑通过云端模型代理调用，本机不保存任何模型密钥。
- 发给 Bot 的消息由云端处理；后台任务按本机、其他可用电脑、云端的顺序独立选择机器。

## 启动

安装包入口：[GitHub Releases](https://github.com/lhx692135353/PI-BOT/releases)。桌面 beta 发布流程提供 Windows x64 未签名测试安装器、ZIP、Linux x64 桌面/服务压缩包和 SHA256 校验和；维护者发布版本后才会出现在该页。桌面端、它依赖的共享包或桌面工作流有改动时，`Desktop platforms` 会把 Linux、Windows 和未公证的 macOS arm64 DMG 上传为 Actions artifacts，属于有保留期限的测试产物。只改服务端、Android 或文档时不会生成这些包。该 DMG 使用临时签名，下载后会被系统拦截；日常开发仍按下文从源码构建。正式 Release 不附带该 DMG。

Windows beta 的安装与验收说明见 [Windows 指南](../docs/windows-client.md)。

Windows 本地服务只监听 `127.0.0.1`，默认优先按用户和数据目录计算 IPC 端口；若该端口落入 Windows 系统保留端口段（`EACCES`）或已被非本实例进程占用（`EADDRINUSE`），会自动回退到系统分配的可用回环端口，并在私有数据目录写入 `ipc-port` 供桌面客户端与 CLI 发现。也可用 `PI_BOT_IPC_PORT` 显式指定 1–65535 的固定端口（显式指定时不做端口回退，服务与桌面客户端、CLI 必须使用相同配置）。Windows 打包测试和独立运行时检查使用系统分配的可用端口，仍验证 token 鉴权与父进程退出清理。

退出登录会先断开连接并清除本机登录信息，保留资料库文件；服务端宕机或断网也可以退出。随后最多等待 3 秒尝试远端解绑。若解绑失败，服务端可能仍保留该电脑的绑定记录，恢复联网后可在其他已登录客户端的设备列表中解绑。

Linux 安装、后台服务与 systemd 请看 [Linux 指南](LINUX.md)。

## 聊天中发起 Web 功能测试

升级服务端及要执行测试的桌面端。在聊天里说「测一下 http://localhost:3000 的注册流程，验证提交后是否显示成功」。用户本轮明确提供的地址仅在本次任务中获得访问授权。如果站点地址由 Bot 推断，或页面遇到额外的 API、登录或静态资源域名，Bot 会在聊天里申请本次访问权限。授权随任务结束。每个任务使用临时浏览器会话，请使用测试数据。

普通任务在后台运行。已知需要扫码、登录，或你明确说「打开浏览器让我看」，会在执行电脑上显示独立测试窗口。中途遇到登录页，Bot 会在执行电脑打开测试窗口并暂停。请在该窗口操作，完成后回聊天点「返回 Bot 继续」。登录态仅用于这次测试，窗口随任务关闭。若登录被额外站点阻塞，可先点「返回 Bot 继续」，Bot 会检查被拦截的依赖并申请本次访问权限。

固定测试环境可选用本机服务数据目录下的 `browser-test.json`，登记预先允许的站点或指定浏览器。设置 `"enabled": false` 并重连桌面服务可以关闭此设备的浏览器测试。

```json
{
  "enabled": true,
  "origins": ["http://localhost:3000", "https://staging.example.com"]
}
```

数据目录默认是 macOS 的 `~/Library/Application Support/Pi Bot`、Windows 的 `%LOCALAPPDATA%\Pi Bot` 或 Linux 的 `${XDG_DATA_HOME:-~/.local/share}/pi-bot`，也可用 `PI_BOT_DATA_DIR` 指定。浏览器优先使用已安装的 Chrome Stable。需要备选 Chromium 时，以运行桌面服务的用户执行 `npx --yes playwright@1.65.1 install --no-shell chromium`。Linux 环境需要 Playwright 的系统依赖并允许 Chromium 沙箱运行。

Bot 根据项目或当前聊天所在的电脑选机，设备归属不确定时会在聊天里确认。截图和原始诊断放在数据目录的 `browser-test-evidence` 下，聊天里可以查看测试结果及本机证据路径。

## 聊天中发起 Electron 应用测试

例如「在 Pi Bot 的测试窗口检查登录页并截图」，或「在我的电脑测试这个 Electron 项目的登录流程」，附上已有测试应用的可执行文件位置，开发项目还可指定入口。服务端优先用用户明确指定的电脑或项目所在电脑。设备不明确时先寻找可用的执行电脑，有歧义再在聊天里确认。

打开应用前在聊天里确认本次启动授权。Pi Bot 在执行电脑上打开独立测试窗口，使用临时数据目录。需登录或扫码时，按聊天提示到执行电脑操作，然后在聊天中继续。任务退出后会关闭应用并清理测试数据，截图保存在执行电脑本地数据目录的 `electron-test-evidence` 中。

第三方应用需提供支持独立数据目录和 Playwright 调试的 Electron 测试版本。自动化操作覆盖 Electron 渲染窗口。系统级对话框由用户在执行电脑处理。已安装的 Pi Bot 或 `npm run desktop:dev` 运行的开发环境可以启动 Pi Bot 自身的测试实例。

个人设置里的「Pi 写代码时使用 pstack」按账号保存，默认关闭。开启后，内置 Pi 的新开发任务会在修改前确定范围，记录验证结果，完整开发还会经过独立只读审查。

Mac 前置条件：macOS、Xcode Command Line Tools（`xcrun swiftc --version` 可执行），以及一个可访问的 Pi Bot 服务器（见 [server/README.md](../server/README.md)）。

```sh
npm ci              # 在仓库根目录；会下载 Electron
npm run desktop:dev
```

使用 VS Code 调试时，先在仓库根目录复制示例：

```sh
cp .vscode/launch.example.json .vscode/launch.json
cp .vscode/settings.example.json .vscode/settings.json
```

然后在「运行和调试」中选择 `Pi Bot Desktop (Mac)`。在本地 `launch.json` 的 `env` 中配置默认后端和 HTTP 例外；本机 JDK 路径可写入 `settings.json`。这两个本地配置文件已被 Git 忽略，仓库只共享示例；调试账号与资料库保存在同样被忽略的 `.local/` 中。

`npm run dev` 在 macOS 上先构建 Swift Keychain helper、本地服务和 UI，再启动独立服务进程和 Electron。修改源码后重新执行。

开发启动和打包应用的登录页默认服务器都是本机 `http://127.0.0.1:8000`，可用 `PI_BOT_SERVER_URL` 覆盖默认填写值，或在登录页手动修改。已保存的服务器地址优先于默认值。本机回环地址允许 HTTP；远程部署默认要求 HTTPS。临时连接局域网 HTTP 后端时，用 `PI_BOT_HTTP_SERVER_URL` 明确允许那一个完整后端地址，不会放开其他 HTTP 地址。

```sh
PI_BOT_SERVER_URL=http://192.168.1.100:8000 \
PI_BOT_HTTP_SERVER_URL=http://192.168.1.100:8000 \
npm run desktop:dev
```

## 使用

1. 用管理员创建的账号登录。登录把本机添加为执行电脑，不替换其他设备。每个任务独立选择机器，Bot 不绑定电脑。
2. 「新建 Bot」：取名、写人设、选模型（默认跟随管理员设置的默认模型）、挑造型和颜色。资料库文件夹按名字生成，改名不会移动文件夹。
3. 在时间线里给 Bot 发消息。每个 Bot 只有一条连续的时间线，较早的对话由云端压缩为长期记忆。
4. Bot 工作时，侧栏里它的表情会变化：思考、工作、搜索、等你批准、完成庆祝；3 天没动静会睡着，并显示睡了几天。
5. 「打开资料库」直接看 Bot 产出的文件。手机可按文件来源选择在线机器浏览文件。

### 外观与导航

- 界面提供浅色、深色两种主题。首次跟随系统外观，之后通过左下角外观按钮、设置或登录页右上角切换；手动选择会保存在本机。
- 侧栏顶部可按 Bot 名字或最近一条对话摘要搜索，`Cmd+K` / `Ctrl+K` 聚焦搜索框，`Esc` 清除搜索；旁边的「＋」创建 Bot。
- 点击聊天标题或右上角资料面板按钮查看目标和资料库，`Esc` 收起面板。宽窗口使用独立右栏，窄窗口使用浮层；手机预览会随可用空间调整。
- Bot 头像保持明亮彩色，不随界面主题变暗；桌面配色提供八种彩色选项。旧墨色、可可色头像分别显示为蓝色、橙色，打开编辑器保存后才会更新账号中的头像配置。
- 首次启动默认最大化，关闭时记住窗口大小及最大化状态，之后恢复上次选择。

示例截图见[桌面外观预览](../docs/screenshots/desktop-appearance/README.md)，其中的账号和对话均为模拟数据。

## Bot 的工具

| 工具 | 说明 |
|---|---|
| `web_search` | 通过 Server 调用 Tavily SaaS，返回标题、链接和摘要（服务器配置 Tavily Key 时可用） |
| `list_files` / `read_file` / `search_files` | 浏览、读取、搜索资料库 |
| `write_file` / `edit_file` | 写文件、精确替换文本 |
| `run_command` | Mac 使用 zsh，Linux 使用 bash 执行命令，工作目录默认是资料库（也可以是已批准的外部目录），默认 2 分钟超时，可取消 |
| `request_outside_access` | 申请访问资料库以外的目录或文件 |

文件工具会解析符号链接，不能借链接逃出资料库；`run_command` 只限制工作目录，命令本身不做沙箱隔离，人设和审批是主要防线。联网搜索由电脑与云端共用 Server 的鉴权接口，不在客户端保存搜索密钥，也无需在执行电脑上安装搜索服务。

## 数据位置

| 内容 | 位置 |
|---|---|
| 资料库 | `~/pi-bot/<slug>/`（`PI_BOT_LIBRARY_ROOT` 可改） |
| 账号与设备信息 | Mac：`~/Library/Application Support/Pi Bot/account.json`；Linux：`$XDG_DATA_HOME/pi-bot/account.json`，默认 `~/.local/share/pi-bot/account.json`（`PI_BOT_DATA_DIR` 可改） |
| 设备私钥 | Mac 打包应用使用钥匙串 `dev.pi-bot.device`；Linux 与开发模式使用数据目录的 `secrets.json`（0600） |
| 服务 socket | Mac / Linux：`/tmp/pi-bot-<uid>-<hash>/service.sock`；Windows：`127.0.0.1` 回环端口（默认记录于数据目录 `ipc-port`） |

消息、记忆和审批都在云端；本机只有资料库文件和设备身份。

## 测试与打包

```sh
npm test --workspace=pi-bot-desktop          # 沙箱与工具测试
PI_BOT_TEST_DATABASE_URL=postgresql://... \
  npm test --workspace=pi-bot-desktop        # 加上真实服务器 + 真实 Pi agent 的端到端测试
npm run pack:mac --workspace=pi-bot-desktop  # 生成 Pi Bot.app / dmg
```

列表头像动画可在无账号的本地验证页检查：从仓库根目录运行 `npx vite --host 127.0.0.1`，打开 `/desktop/tests/bot-face-browser/`。页面挂载真实桌面 UI，提供任务状态切换和“减少动态效果”模拟开关；可检查整行悬停、键盘聚焦、睡眠唤醒及完成后的恢复。此页仅用于开发，不进入应用构建。

架构见 [ARCHITECTURE.md](./ARCHITECTURE.md)，需求与验收标准见 [REQUIREMENTS.md](./REQUIREMENTS.md)。

应用图标由 `scripts/build-icon.ts` 从共享 Bot 轮廓生成，采用白色底座和橙色小人近景构图，并输出 Dock、macOS / Windows 安装包及 Linux 使用的图标。登录后，Pi Bot 主智能体自动固定在列表顶部，其他 Bot 按最近活动排序。

A2UI 交互工具直接显示在时间线里，支持表单、实时计算、联动图表和表格。输入会保存，提交后 Bot 继续工作；组件和协议由 `packages/a2ui` 与 Android 共用。

异步任务模式：对话持续接话，每个 Bot 最多并行执行两个后台任务，其余排队；用聊天查询进度、补充要求或取消，结果完成后另发。各客户端需与 API、Worker、Runner 同步升级，服务端自动应用 `0010-multi-device`；升级前结束旧运行。详情见 [整体架构](ARCHITECTURE.md)。

记忆、协作目录、任务续接与云端 Langfuse 配置见[实现说明](../server/MEMORY-OBSERVABILITY.md)。


## 目标

没有进行中的目标时不会自动检查。有目标时，空闲会把检查间隔逐步拉长，最多六小时一次。目标检查在每轮开始前选择满足能力与资源条件的电脑或云端；文件依赖始终携带真实来源。云端仍可接受聊天、保存和管理目标。

直接在聊天中使用：

- “我的目标是把周报写进资料库，有进展再告诉我。”
- “现在有哪些目标？最近推进了什么？”
- “暂停这个目标。” / “恢复目标检查。”
- “这个目标完成了。” / “停止全部目标。”

没有新进展不发消息。某个目标有新进展时，在原时间线发一条；同一状态不重复发。检查可以在该目标写明的授权范围内改文件或跑命令，资料库外访问仍需审批。中断时操作结果无法确认会暂停并请你核实。

本版本升级需同步更新 API、Worker、Runner、Mac/Linux 执行端及 Android，服务端自动应用 `0010-multi-device`。升级说明与 Linux 安装见 [LINUX.md](LINUX.md)。Android 不提供系统后台推送。


## 云端桌面与文件

服务端开启云端环境后，可从 Bot 资料侧栏打开“云端桌面与文件”，在浏览器中查看／接管云端桌面、浏览文件并上传下载。接管暂停该 VM 上的 Agent 命令和界面操作。新操作默认在发消息的这台电脑上，明确要求云端时才在云端操作；已有任务保持原机器，离线不自动转移。云端结果链接会换取仅限该结果的查看入口。

环境由管理员按 [部署说明](../server/deploy/remote/README.md) 准备，首版只支持 Ubuntu 24.04 云端虚机。
