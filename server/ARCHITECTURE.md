# Pi Bot 整体架构

> 本文是 `server/`、`desktop/`、`android/` 共用的架构说明。上线与验证见 [升级与验收记录](../walkthrough.md)。

## 云端唯一执行器

Pi Bot 是多用户 Bot 平台。人设、时间线、记忆、私有 skills、任务与目标保存在 PostgreSQL。API 接收聊天、审批和设备连接；Worker 认领运行、维护租约并将运行交给 Runner。Runner 执行唯一的 Pi Agent 循环，以 NDJSON 回传文本、工具状态和结果。所有新运行都用 `executor='cloud'`：`conversation` 通道处理回复和任务编排，`task` 通道执行后台工作、同步委托和目标检查。单个 Bot 的对话保持串行；后台任务受 Bot 和 Worker 的并发上限约束。Worker 可扩展到多副本，API 仍为单副本，因为设备 Socket 和接管状态在其进程内。

模型代理 `/llm/v1/responses` 和内部智能体 API 校验当前云端运行的短期令牌。Runner 不直接访问数据库、模型供应商密钥或虚机连接凭据；桌面客户端没有 Agent SDK 和模型令牌。联网搜索、连接器、私有 skills 和长期记忆也由云端处理。

## 电脑节点与运行路由

`NodeGateway` 将实体设备 `device:<id>` 和云端环境 `remote:<id>` 暴露给同一套 `nodeTools`。Runner 通过 `POST /agent/nodes/action` 调用节点；结束时释放本次运行的资源。`default_target` 记录缺省寻址，调用可以显式选择其他所属节点；`used_targets` 记录实际触达的节点。纯文字、搜索等工作不要求电脑在线。绑定特定电脑的目标检查可以保留 `waiting_device`，设备重新上报能力后重新调度。

- **桌面节点**：Electron 通过本地认证 IPC 连接 `Application` 和 `NodeDaemon`。节点使用 Ed25519 签名连接 `/ws/device`，以 `node_hello`（节点协议 1）报送平台和能力；服务端下发 `node_rpc`，节点返回 `node_progress` 和 `node_rpc_result`。不再发送整轮 `run` 或收取 `run_event`。
- **云端节点**：由 `PI_BOT_REMOTE_BACKEND` 选择 `none`、`local`、`ssh` 或 `kubevirt`。本地后端提供文件与命令；虚机能力取决于实际环境。配置见 [云端环境部署](../server/deploy/remote/README.md)。
- **文件**：文件和产物保留来源节点。资料库外访问由网关按节点、规范路径和操作类型校验；节点对实际路径再执行本地校验。桌面资料库变更可以用签名的 `/device/library/files` 镜像至云端用于预览，既不是完整备份，也不会自动同步到其他电脑。
- **终端**：`command_exec` 可以返回 `session_id`；`command_poll` 按字节游标续读，支持输入或终止会话。桌面节点持有 2 MiB 环形输出缓冲，缓冲截断时不能恢复已淘汰字节。命令工作目录受授权检查，但命令本身不等同于操作系统沙箱。
- **断线**：桌面 Socket 断开不会结束云端运行。短暂断线进入 15 秒重连宽限；网关用 `node_operations` 和节点操作缓存恢复已知结果。无法确认副作用时返回未知结果，先只读核查，不自动重放。
- **外设**：浏览器、桌面操控、手机及本机编程 CLI 只在可用节点上提供。实体机首次键鼠输入需审批或已保存授权；桌面接管入口与 `Cmd/Ctrl+Shift+Esc` 暂停控制，恢复后先刷新现场。macOS 需系统屏幕录制和辅助功能权限；Windows、Linux 取决于图形会话和辅助工具。浏览器登录交由用户在本机完成，不把凭据交给 Agent。

## 审批、客户端与实时状态

用户令牌用于手机和管理界面，设备签名用于桌面；运行令牌只用于内部云端调用。网关针对每次节点动作匹配持久授权与本次批准记录，仅下发本次需要的 `approved_grants`。撤销影响后续操作，不保证撤回已经执行的副作用。目标检查的写操作另记副作用日志。

桌面、Android 和 iOS 都可聊天、处理审批和浏览资料，Bot 编辑器不再选择 CLI 运行时。设备列表以服务端在线状态和节点上报的能力为准，不把未上报的能力显示为可用。客户端收到设备连接或能力变化事件后刷新；云端活动通过 `/ws/events`、`/ws/device` 与桌面 IPC 传播，桌面和 ESP32 可使用原有 `activity` / `bot.mood` 事件。A2UI 由云端 Runner 生成，Worker 验证后持久化，客户端只渲染已发布的结构化界面。Android 可选推送见 [FCM 通知说明](../docs/android-fcm.md)。

## 协议切换

升级前停止旧运行并备份数据库，同步升级 API、Worker、Runner 和桌面端。`0040-unified-cloud-harness` 收尾活跃的旧端侧运行，保留历史时间线；独立 Cursor / Codex Bot 迁移为标准 `pi` Bot，已有的电脑、工作目录和配置写入端点经验与人设说明。升级后编程 CLI 是按需节点工具，不再是 Bot 类型。旧版桌面端不能执行新协议节点动作；不保留端侧模型令牌、独立 CLI 会话或 JEV 路由。
