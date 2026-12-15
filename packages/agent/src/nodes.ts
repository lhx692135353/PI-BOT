import { toolDescriptor } from "@pi-bot/runtime-contracts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export interface NodeToolsOptions {
  /** Aggregated capabilities across the user's equipped nodes; optional tools are filtered when absent. */
  capabilities?: string[];
  /** When true (e.g. readonly automation round), only read-only node tools are exposed. */
  readonly?: boolean;
}

/**
 * Unified Computer Node tools for the Cloud Agent Harness.
 * Operates across any equipped physical client computer (`device:<uuid>`) or cloud VM (`remote:<uuid>`).
 * All authorization checks, reconnect recovery and audit logging happen in Cloud API `NodeGateway`.
 */
export function nodeTools(
  base: string,
  token: () => string,
  runId: string,
  options: NodeToolsOptions = {},
): ToolDefinition[] {
  const str = (maxLength = 2000) => Type.String({ maxLength });
  const opt = (t: any) => Type.Optional(t);
  const targetParam = opt(
    Type.String({
      maxLength: 64,
      description:
        "目标电脑节点 ID（如 device:<uuid> 或 remote:<uuid>）。仅有一台可用电脑或任务已设默认节点时可省略；多台电脑协同工作时显式指定。",
    }),
  );

  const definitions: [string, string, any][] = [
    [
      "list_files",
      "列出目标电脑资料库（或已获批外部目录）下的文件与子目录",
      Type.Object({ target: targetParam, path: opt(str()) }),
    ],
    [
      "read_file",
      "读取目标电脑上的 UTF-8 文本文件（最多 256KB，支持按行 offset/limit 分段读取）",
      Type.Object({
        target: targetParam,
        path: str(),
        offset: opt(Type.Integer({ minimum: 1 })),
        limit: opt(Type.Integer({ minimum: 1, maximum: 5000 })),
      }),
    ],
    [
      "write_file",
      "在目标电脑上创建或覆盖 UTF-8 文本文件，自动创建父目录；默认保存在 Bot 资料库内",
      Type.Object({
        target: targetParam,
        path: str(),
        content: Type.String({ maxLength: 2_000_000 }),
      }),
    ],
    [
      "edit_file",
      "精确替换目标电脑文本文件中的 old_text 为 new_text（默认要求唯一匹配，或设 replace_all=true）",
      Type.Object({
        target: targetParam,
        path: str(),
        old_text: Type.String({ minLength: 1 }),
        new_text: Type.String(),
        replace_all: opt(Type.Boolean()),
      }),
    ],
    [
      "search_files",
      "在目标电脑目录中按正则表达式搜索文件名与文本内容，可用 glob 过滤（最多返回 100 条匹配）",
      Type.Object({
        target: targetParam,
        pattern: Type.String({ minLength: 1, maxLength: 500 }),
        path: opt(str()),
        glob: opt(Type.String({ maxLength: 200 })),
      }),
    ],
    [
      "file_transfer",
      "在电脑节点与云端附件之间、或两台不同电脑节点（node_to_node）之间直接传输二进制或结果文件（最大 10MiB）",
      Type.Object({
        target: targetParam,
        direction: Type.Union([
          Type.Literal("node_to_artifact"),
          Type.Literal("artifact_to_node"),
          Type.Literal("node_to_node"),
        ]),
        path: str(),
        artifact_id: opt(Type.String({ format: "uuid" })),
        dest_target: opt(Type.String({ maxLength: 64 })),
        dest_path: opt(str()),
      }),
    ],
    [
      "command_exec",
      "在目标电脑上执行终端命令（macOS 使用 zsh，Linux 使用 bash，Windows 使用非交互 PowerShell）。短命令在 yield_ms 内直接返回完整输出与退出码；耗时命令返回 status='running' 与 session_id，可用 command_poll 续读输出（支持网络闪断重连恢复）",
      Type.Object({
        target: targetParam,
        command: Type.String({ minLength: 1, maxLength: 20_000 }),
        cwd: opt(str()),
        yield_ms: opt(Type.Integer({ minimum: 100, maximum: 120_000 })),
        timeout_seconds: opt(Type.Integer({ minimum: 1, maximum: 600 })),
      }),
    ],
    [
      "command_poll",
      "按 offset 增量读取运行中命令会话（session_id）的最新输出、向 stdin 发送输入，或设 kill=true 终止命令进程树",
      Type.Object({
        target: targetParam,
        session_id: Type.String({ minLength: 1, maxLength: 120 }),
        offset: opt(Type.Integer({ minimum: 0 })),
        wait_ms: opt(Type.Integer({ minimum: 0, maximum: 60_000 })),
        stdin: opt(Type.String({ maxLength: 20_000 })),
        kill: opt(Type.Boolean()),
      }),
    ],
    [
      "browser",
      "操作目标电脑上的受控浏览器；用 read 读取页面文本与可访问性结构，用 role+name 或 selector 定位点击/输入，用 screenshot 截图；遇到需要扫码或输入密码的站点可调用 op='handoff' 弹出可见窗口请用户完成后继续",
      Type.Object({
        target: targetParam,
        op: Type.Union(
          [
            "open",
            "read",
            "tabs",
            "click",
            "fill",
            "key",
            "upload",
            "download",
            "screenshot",
            "handoff",
            "close",
          ].map((x) => Type.Literal(x)),
        ),
        url: opt(str()),
        selector: opt(str()),
        role: opt(str(100)),
        name: opt(str(500)),
        text: opt(Type.String({ maxLength: 20_000 })),
        key: opt(str(100)),
        path: opt(str()),
        tab: opt(Type.Integer({ minimum: 0, maximum: 30 })),
      }),
    ],
    [
      "desktop_screenshot",
      "截取目标电脑当前桌面画面并返回截图图像尺寸（width × height）与逻辑屏幕尺寸；执行 desktop_input 前或人工接管恢复后必须先截图确认坐标",
      Type.Object({
        target: targetParam,
        display: opt(Type.Integer({ minimum: 0, maximum: 16 })),
      }),
    ],
    [
      "desktop_input",
      "模拟鼠标和键盘操作目标电脑桌面（Computer Use）；坐标采用 desktop_screenshot 返回的截图图像坐标系（0..width, 0..height），客户端会自动映射多显示器偏移与缩放。首次操控实体电脑需用户批准，人工接管暂停期间不可操作",
      Type.Object({
        target: targetParam,
        type: Type.Union(
          [
            "click",
            "double_click",
            "right_click",
            "move",
            "drag",
            "key",
            "text",
            "scroll",
          ].map((x) => Type.Literal(x)),
        ),
        x: opt(Type.Integer({ minimum: 0, maximum: 20_000 })),
        y: opt(Type.Integer({ minimum: 0, maximum: 20_000 })),
        x2: opt(Type.Integer({ minimum: 0, maximum: 20_000 })),
        y2: opt(Type.Integer({ minimum: 0, maximum: 20_000 })),
        button: opt(Type.Integer({ minimum: 1, maximum: 3 })),
        key: opt(str(100)),
        text: opt(Type.String({ maxLength: 20_000 })),
        direction: opt(
          Type.Union(["up", "down", "left", "right"].map((x) => Type.Literal(x))),
        ),
        steps: opt(Type.Integer({ minimum: 1, maximum: 50 })),
      }),
    ],
    [
      "desktop_observe",
      "获取目标电脑最新桌面画面与辅助功能元素列表（#1, #2...），仅在画面变化时刷新；优先于 desktop_screenshot 使用以降低延迟并精准定位元素",
      Type.Object({
        target: targetParam,
        display: opt(Type.Integer({ minimum: 0, maximum: 16 })),
        app: opt(str(200)),
        limit: opt(Type.Integer({ minimum: 1, maximum: 200 })),
        force: opt(Type.Boolean()),
        max_long_side: opt(Type.Integer({ minimum: 320, maximum: 2560 })),
      }),
    ],
    [
      "desktop_find",
      "按名称、值或角色在目标应用的辅助功能树中快速查找界面元素并返回 #N 引用与坐标",
      Type.Object({
        target: targetParam,
        query: str(200),
        role: opt(str(80)),
        app: opt(str(200)),
        limit: opt(Type.Integer({ minimum: 1, maximum: 30 })),
      }),
    ],
    [
      "desktop_act",
      "执行实时桌面结构化操作：优先使用 press_ref / focus_ref / type_ref 操作 #N 元素，或使用 open / scroll / click / key / text；支持 utterance 直接匹配本地零延迟快捷指令。涉及发送、删除、支付或密码时需 confirmed=true",
      Type.Object({
        target: targetParam,
        action: opt(
          Type.Union(
            [
              "press_ref",
              "focus_ref",
              "type_ref",
              "open",
              "click",
              "double_click",
              "right_click",
              "move",
              "drag",
              "scroll",
              "key",
              "text",
            ].map((x) => Type.Literal(x)),
          ),
        ),
        utterance: opt(str(200)),
        mode: opt(
          Type.Union(
            ["companion", "guide", "background", "drive"].map((x) => Type.Literal(x)),
          ),
        ),
        ref: opt(str(32)),
        app: opt(str(200)),
        x: opt(Type.Integer({ minimum: 0, maximum: 20_000 })),
        y: opt(Type.Integer({ minimum: 0, maximum: 20_000 })),
        x2: opt(Type.Integer({ minimum: 0, maximum: 20_000 })),
        y2: opt(Type.Integer({ minimum: 0, maximum: 20_000 })),
        button: opt(Type.Integer({ minimum: 1, maximum: 3 })),
        key: opt(str(100)),
        text: opt(Type.String({ maxLength: 20_000 })),
        direction: opt(
          Type.Union(["up", "down", "left", "right"].map((x) => Type.Literal(x))),
        ),
        steps: opt(Type.Integer({ minimum: 1, maximum: 50 })),
        confirmed: opt(Type.Boolean()),
        target_title: opt(str(200)),
      }),
    ],
    [
      "desktop_guide",
      "在目标电脑屏幕上绘制透明教学标注（point / circle / arrow / highlight / clear），仅指引用户而不替用户点击",
      Type.Object({
        target: targetParam,
        annotations: Type.Array(
          Type.Object({
            kind: Type.Union(
              ["point", "circle", "arrow", "highlight", "clear"].map((x) => Type.Literal(x)),
            ),
            x: opt(Type.Number()),
            y: opt(Type.Number()),
            x2: opt(Type.Number()),
            y2: opt(Type.Number()),
            width: opt(Type.Number()),
            height: opt(Type.Number()),
            radius: opt(Type.Number()),
            label: opt(str(120)),
            ttl_ms: opt(Type.Integer({ minimum: 0, maximum: 30_000 })),
          }),
          { maxItems: 20 },
        ),
      }),
    ],
    [
      "desktop_session",
      "管理目标电脑的实时桌面会话（start / pause / resume / stop / set_mode / status），可切换 companion / guide / background / drive 四种模式",
      Type.Object({
        target: targetParam,
        action: Type.Union(
          ["start", "pause", "resume", "stop", "set_mode", "status"].map((x) => Type.Literal(x)),
        ),
        mode: opt(
          Type.Union(
            ["companion", "guide", "background", "drive"].map((x) => Type.Literal(x)),
          ),
        ),
        app: opt(str(200)),
        private_mode: opt(Type.Boolean()),
        reason: opt(str(200)),
      }),
    ],
    [
      "coding_cli",
      "调用目标电脑本机安装的编程智能体 CLI（codex / cursor / claude）在指定项目目录执行复杂代码阅读与修改任务；若目录在资料库外需先调用 request_outside_access 获取权限",
      Type.Object({
        target: targetParam,
        engine: Type.Union([
          Type.Literal("codex"),
          Type.Literal("cursor"),
          Type.Literal("claude"),
        ]),
        directory: str(),
        prompt: Type.String({ minLength: 1, maxLength: 32_000 }),
        profile: opt(str(500)),
        resume_session_id: opt(str(200)),
        yield_ms: opt(Type.Integer({ minimum: 500, maximum: 120_000 })),
        timeout_seconds: opt(Type.Integer({ minimum: 10, maximum: 1800 })),
      }),
    ],
    [
      "phone_adb",
      "在连接了受控 Android 手机的电脑节点上执行受限 ADB 操作（如 shell input / dumpsys / exec-out screencap -p 截图）；人工接管手机期间不可执行",
      Type.Object({
        target: targetParam,
        command: Type.String({ minLength: 1, maxLength: 4000 }),
        timeout_seconds: opt(Type.Integer({ minimum: 1, maximum: 300 })),
      }),
    ],
    [
      "artifact",
      "登记目标电脑资料库中已生成的结果文件并获取可访问引用",
      Type.Object({ target: targetParam, path: str() }),
    ],
    [
      "request_outside_access",
      "申请目标电脑上 Bot 资料库以外的具体绝对路径访问权限（read / write / execute 分别授权，用户在手机或电脑批准后生效，不可申请整个磁盘根或整个用户主目录）",
      Type.Object({
        target: targetParam,
        path: str(),
        reason: Type.String({ minLength: 1, maxLength: 1000 }),
        access: opt(
          Type.Union([
            Type.Literal("read"),
            Type.Literal("write"),
            Type.Literal("execute"),
          ]),
        ),
      }),
    ],
  ];

  const caps = options.capabilities;
  const hasFeature = (name: string) => {
    if (!caps) return true;
    if (name === "browser") return caps.includes("browser");
    if (
      name === "desktop_screenshot" ||
      name === "desktop_input" ||
      name === "desktop_observe" ||
      name === "desktop_find" ||
      name === "desktop_act" ||
      name === "desktop_guide" ||
      name === "desktop_session"
    ) {
      return caps.includes("desktop") || caps.includes("live-desktop-v1");
    }
    if (name === "phone_adb") return caps.includes("phone");
    if (name === "coding_cli") return caps.some((c) => c.startsWith("coding-cli:"));
    return true;
  };

  return definitions
    .filter(([name]) => hasFeature(name))
    .filter(([name]) => !options.readonly || toolDescriptor(name)?.readonly === true)
    .map(
      ([name, description, parameters]) =>
        ({
          name,
          label: toolDescriptor(name)?.label ?? description.split("；")[0].slice(0, 30),
          description,
          parameters,
          execute: async (id: string, args: any, signal?: AbortSignal) => {
            const r = await fetch(base.replace(/\/+$/, "") + "/agent/nodes/action", {
              method: "POST",
              headers: {
                Authorization: "Bearer " + token(),
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                run_id: runId,
                call_id: id,
                action: name,
                args,
              }),
              signal: signal
                ? AbortSignal.any([signal, AbortSignal.timeout(1_900_000)])
                : AbortSignal.timeout(1_900_000),
              redirect: "error",
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) {
              throw new Error(
                typeof data.detail === "string" ? data.detail : "电脑节点操作失败",
              );
            }
            const { image, ...summary } = data;
            const content: any[] = [{ type: "text", text: JSON.stringify(summary) }];
            if (image && typeof image.data === "string") {
              content.push({
                type: "image",
                mimeType: image.mime ?? "image/png",
                data: image.data,
              });
            }
            return {
              content,
              details: {
                target: summary.target,
                observed_path: typeof summary.canonical_path === "string" ? summary.canonical_path : undefined,
                artifact: summary.artifact,
              },
            };
          },
        }) as ToolDefinition,
    );
}
