# 统一云端 Harness：升级与验收

## 切换前

1. 停止安排新任务，结束旧版运行，备份 PostgreSQL，并在独立测试库演练 `0040-unified-cloud-harness`。迁移会关闭未结束的旧端侧运行，将 Cursor / Codex Bot 迁移为标准 `pi` Bot，保留历史消息、设备、目录、配置和归档表 `cli_sessions_archive`。
2. 同步升级 API、Worker、Runner 与桌面客户端；移动端一起更新以显示节点能力。保持 API 单副本。旧桌面协议不能执行新节点任务；旧版模型令牌从切换起不再被接受。
3. 若需回滚，先停止新写入并保留新库快照，再按数据库恢复方案恢复切换前的备份；不建议把旧服务直接连到已迁移的数据库。

## 自动验证

- 使用 Node 24 运行 `npm run typecheck`、`npm run build` 和 `git diff --check`。
- Node 24.24.0 + PostgreSQL 16 的全量 `npm test`：449 通过、0 失败、46 跳过；最后的事件驱动审批和 CLI 会话归档另做了专项回归，分别通过 55 项和 10 项。重跑时用独立数据库设置 `PI_BOT_TEST_DATABASE_URL`，**不要指向生产或共享开发库**：部分用例会重建 `public` schema。
- 在 `desktop/` 运行 `npm run pack:mac`。打包期检查运行时目录和 `app.asar` 不包含 Agent SDK；macOS arm64 的 DMG 校验和应用签名验证已通过，随包 Playwright 已使用系统 Chrome 跑过冒烟。Windows / Linux 安装包未在对应平台验收。
- Android 的 `./gradlew :app:testDebugUnitTest :app:assembleDebug` 已通过。`ios/PiBotKit` 的 `swift test`（48 项）与 iOS Simulator 的 `xcodebuild` 已通过。自动构建不等同于实机界面验收。
- PostgreSQL 专项已验证迁移保留历史与 CLI 元数据、同一任务访问两台节点、同一节点实际 WebSocket 重连后恢复 shell 的 stdout/stderr、持久授权撤销、接管后重新读取界面，以及旧版模型令牌失效。

## 发布前实机核对

1. **跨设备**：同一账号绑定 Mac 与另一台电脑。从手机发起一个任务，读取 Mac 资料库并在另一台电脑对测试项目运行构建。确认仍是同一个云端运行，文件来源正确，`used_targets` 记录实际使用的两个节点。
2. **弱网**：运行固定打印序号的 30 秒命令，断开 Wi‑Fi 约 5 秒后恢复。确认按偏移续读不重不漏；另测超过宽限或缓冲截断时，界面不把未知结果显示成成功，也不主动重放写操作。
3. **人工接管**：分别验证 macOS 未授权、已授权和运行中按 `Cmd+Shift+Escape` 的情形；暂停后不再执行键鼠动作，释放后先截图再操作。Windows / Linux 单独验证权限、坐标和辅助工具探测。
4. **浏览器**：验证首次导航和跨域访问的站点授权、可见窗口的人工接管、取消和登录态隔离。当前仅验证随包浏览器能启动；桌面浏览器的逐站点授权和在途取消未达到原方案要求，不能把浏览器能力视为已通过上线验收。
5. **编程 CLI 与 ESP32**：在一份用户授权的测试仓库调用本机 CLI，确认审批、实时进度、取消和 `activity` / `bot.mood` 到桌面及 ESP32 的映射。该项未实机验证。
