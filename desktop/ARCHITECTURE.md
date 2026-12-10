# Pi Bot 整体架构

架构说明以 [`server/ARCHITECTURE.md`](../server/ARCHITECTURE.md) 为准，桌面、Android 和服务端共用该说明，避免各端对协议和运行路由的描述不一致。

桌面应用是外设节点：Electron 负责 UI 与本地 IPC，`NodeDaemon` 经设备签名的 `/ws/device` 提供电脑能力；所有智能体运行均由云端 Worker 和 Runner 执行。桌面安装、开发与系统权限见 [桌面 README](README.md)，协议切换与联调步骤见 [升级与验收记录](../walkthrough.md)。
