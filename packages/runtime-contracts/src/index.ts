import { ERROR_CODES } from "./generated.js";
export { ERROR_CODES, type ArtifactRef } from "./generated.js";
export * from "./images.js";
/** Platform-owned contracts. Display text is never an input to these decisions. */
export const PROTOCOL_VERSION = 3;
export const NODE_PROTOCOL_VERSION = 1;
export const ACTIVE_RUN_STATES = [
  "queued",
  "running",
  "waiting_approval",
] as const;
export const TERMINAL_RUN_STATES = [
  "completed",
  "failed",
  "cancelled",
] as const;
export type RunStatus =
  (typeof ACTIVE_RUN_STATES)[number] | (typeof TERMINAL_RUN_STATES)[number];
export type ErrorCode = (typeof ERROR_CODES)[number];
export interface AppError {
  code: ErrorCode;
  scope: string;
  retryable: boolean;
  outcome: "not_started" | "failed" | "unknown";
  message: string;
}
export class RuntimeError extends Error {
  constructor(readonly info: AppError) {
    super(info.message);
    this.name = "RuntimeError";
  }
}
export function errorInfo(value: unknown): AppError | undefined {
  if (value instanceof RuntimeError) return value.info;
  if (!value || typeof value !== "object") return;
  const v = value as {
    error_info?: AppError;
    info?: AppError;
    code?: unknown;
    scope?: unknown;
    retryable?: unknown;
    outcome?: unknown;
    message?: unknown;
  };
  const info = v.error_info ?? v.info ?? v;
  if (
    typeof info.code === "string" &&
    typeof info.scope === "string" &&
    typeof info.retryable === "boolean" &&
    typeof info.outcome === "string" &&
    typeof info.message === "string"
  )
    return info as AppError;
}
export function httpErrorInfo(
  status: number,
  message: string,
  scope = "api",
): AppError {
  const code: ErrorCode =
    (
      {
        400: "invalid_request",
        401: "unauthorized",
        403: "forbidden",
        404: "not_found",
        409: "conflict",
        422: "invalid_request",
        429: "unavailable",
        501: "unsupported",
        503: "unavailable",
        504: "timeout",
      } as Record<number, ErrorCode>
    )[status] ?? "internal";
  return {
    code,
    scope,
    retryable: status === 429 || status === 503 || status === 504,
    outcome: "not_started",
    message,
  };
}
export interface ToolDescriptor {
  visibility: "public" | "internal";
  effect: "read" | "write" | "delegate" | "control";
  activity: "searching" | "working" | "waiting";
  label: string;
  readonly: boolean;
  platformOwned?: boolean;
  fileOutput?: boolean;
}
const tool = (
  label: string,
  effect: ToolDescriptor["effect"],
  visibility: ToolDescriptor["visibility"] = "public",
  activity: ToolDescriptor["activity"] = "working",
  platformOwned = false,
): ToolDescriptor => ({
  label,
  effect,
  visibility,
  activity,
  readonly: effect === "read",
  platformOwned,
});
/** Registration, not inference from names or model prose. Unknown tools get no permissions. */
export const TOOL_REGISTRY: Readonly<Record<string, ToolDescriptor>> =
  Object.freeze({
    list_files: tool("浏览文件", "read", "public", "searching"),
    file_bytes: tool("读取文件字节", "read", "public", "searching"),
    file_fetch: tool("保存附件到执行环境", "write"),
    document_read: tool("阅读文档", "read", "public", "searching"),
    document_write: {...tool("创建文档", "write"),fileOutput:true},
    document_edit: {...tool("修改文档副本", "write"),fileOutput:true},
    document_publish: {...tool("发布文档", "write"),fileOutput:true},
    read_file: tool("阅读文件", "read", "public", "searching"),
    search_files: tool("搜索文件", "read", "public", "searching"),
    web_search: tool("查找资料", "read", "public", "searching"),
    image_models: tool("查询生图模型", "read", "public", "searching"),
    image_generate: { ...tool("生成图片", "write"), fileOutput: true },
    image_read: tool("查看原图", "read", "public", "searching"),
    image_annotate: { ...tool("标注原图", "write"), fileOutput: true },
    image_crop: { ...tool("裁剪原图", "write"), fileOutput: true },
    image_edit: { ...tool("修改图片", "write"), fileOutput: true },
    composio_search: tool("查找应用动作", "read", "public", "searching"),
    composio_connect: tool("连接应用账号", "control", "public", "waiting"),
    composio_execute: tool("执行应用动作", "control"),
    write_file: tool("写入文件", "write"),
    edit_file: tool("修改文件", "write"),
    file_transfer: { ...tool("传输文件", "write"), fileOutput: true },
    artifact: { ...tool("登记结果文件", "read", "public", "searching"), fileOutput: true },
    run_command: tool("运行命令", "write"),
    command_exec: tool("执行命令", "write"),
    command_poll: tool("读取命令会话", "control"),
    browser: tool("操作浏览器", "control"),
    desktop_screenshot: tool("查看桌面截图", "read", "public", "searching"),
    desktop_input: tool("操作桌面键鼠", "write"),
    desktop_observe: tool("观察实时桌面与元素", "read", "public", "searching"),
    desktop_find: tool("查找桌面界面元素", "read", "public", "searching"),
    desktop_act: tool("执行实时桌面操作", "write"),
    desktop_guide: tool("标注桌面教学指引", "read", "public", "working"),
    desktop_session: tool("控制实时桌面会话", "write"),
    coding_cli: tool("调用本机编程助手", "write"),
    phone_adb: tool("操作连接手机", "write"),
    electron_test: tool("测试 Electron 应用", "control"),
    pstack: tool("执行 pstack 流程", "control"),
    task_pause: tool("暂停并询问", "control", "internal"),
    request_outside_access: tool(
      "申请文件访问",
      "control",
      "public",
      "waiting",
    ),
    ask_agent: tool("联系智能体", "delegate", "public", "waiting"),
    endpoint_experience: tool("核查执行端经验", "read", "internal"),
    start_task: tool("安排后台任务", "delegate", "internal"),
    device_status: tool("查询电脑实时连接", "read", "internal"),
    task_status: tool("查看任务", "read", "internal"),
    task_message: tool("补充任务", "control", "internal"),
    cancel_task: tool("取消任务", "control", "internal"),
    skill_manage: tool("维护技能", "write", "internal", "working", true),
    skill_load: tool("读取技能", "read", "internal", "working", true),
    memory_manage: tool("维护记忆", "write", "internal", "working", true),
    history_search: tool("检索历史", "read", "internal", "searching", true),
    agent_directory: tool("查看协作者", "read", "internal", "searching", true),
    task_checkpoint: tool("保存检查点", "write", "internal", "working", true),
    resume_task: tool("继续任务", "delegate", "internal", "working", true),
    goal_manage: tool("管理目标", "control", "internal"),
    goal_finish: tool("提交目标结果", "control", "internal"),
    send_reply: tool("回复用户", "control", "internal", "working", true),
    codemode: tool("运行脚本", "control"),
    tool_search: tool("查找工具", "read", "public", "searching"),
    get_ui_catalog: tool("读取界面组件", "read"),
    show_ui: tool("展示界面", "control"),
    publish_report: { ...tool("保存报告", "write"), fileOutput: true },
    report_read: tool("读取报告片段", "read", "internal", "searching"),
  });
export const toolDescriptor = (name: string): ToolDescriptor | undefined =>
  TOOL_REGISTRY[name];
export const internalTool = (name: string) =>
  toolDescriptor(name)?.visibility === "internal";

export interface ActionReceipt {
  id: string;
  run_id: string;
  tool_call_id: string;
  tool: string;
  status: "accepted" | "completed" | "failed" | "unknown";
  resource_id?: string;
  target_id?: string;
  error_info?: AppError;
  created_at: string;
}
export interface ModelCapabilities {
  chat: boolean;
  vision: boolean;
  voice: boolean;
  tools: boolean;
  reasoning: "none" | "configurable" | "required" | "unknown";
  reasoning_off?: Record<string, unknown>;
}
export const DEFAULT_MODEL_CAPABILITIES: ModelCapabilities = {
  chat: true,
  vision: true,
  voice: false,
  tools: true,
  reasoning: "unknown",
};
export const CONTEXT_DEFAULTS = {
  inputTokens: 16000,
  historyTokens: 4000,
  historyTurns: 6,
  memoryTokens: 1500,
  stateTokens: 1000,
  /** Conversation tokens a single run may resend per model call before older tool results are omitted. */
  runTokens: 32000,
  toolResultChars: 10000,
  keepToolResults: 3,
  maintenanceTokens: 24000,
} as const;
export const MAX_REPORT_BYTES = 10 * 1024 * 1024;
