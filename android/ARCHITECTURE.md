# Pi Bot 整体架构

架构说明以 [`server/ARCHITECTURE.md`](../server/ARCHITECTURE.md) 为准，桌面、Android 和服务端共用该说明，避免各端对协议和运行路由的描述不一致。

Android 使用 Kotlin 和 Jetpack Compose，通过 REST 与 `/ws/events` 处理聊天、审批、资料库预览和设备状态；不会运行本地 Agent。安装和开发见 [Android README](README.md)，协议切换与联调步骤见 [升级与验收记录](../walkthrough.md)。
