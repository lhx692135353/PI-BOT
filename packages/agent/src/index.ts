import { resolve as resolveObservedPath } from 'node:path';
import { reportContextExtension } from "./reports.js";
export { reportTools } from "./reports.js";
import { internalTool, toolDescriptor, type ModelCapabilities, RuntimeError } from "@pi-bot/runtime-contracts";
import { mkdirSync } from "node:fs";
import { MODEL_TIMEOUT_MS } from "./timeouts.js";
export { CONVERSATION_TIMEOUT_MS, MODEL_TIMEOUT_MS } from "./timeouts.js";
import { modelImages, type ChatImage } from './images.js';
import { compressModelImages, modelImageExtension } from './model-images.js';
import {
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from "@earendil-works/pi-ai";

import { ReplyPreview, replyTool, replyAnswer, type ReplyEvent } from "./replies.js";
export { replyAnswer, type ReplyEvent, type ReplySegment } from "./replies.js";
import { TASK_TOOL_NAMES } from "./tasks.js";
import { isInternalTool, SKILL_TOOLS, skillsExtension, type SkillOptions } from "./skills.js";
import { memoryExtension, MEMORY_TOOLS, type MemoryOptions } from "./hermes-memory/extension.js";
import { observationExtension, type Observation } from "./observations.js";
import { contextBudgetExtension } from "./context-budget.js";
import { reviewTools, superviseTask } from "./task-workflow.js";
export type { Observation } from "./observations.js";
export { textTokens, clipText } from "./context-budget.js";
export {
  chooseRoute, decideFromScores, fallbackInput, matchUserPick, routeState, systemOneBody, wantsNewSession,
  scoresFromFallbackText, scoresFromSystemOne,
  type RouteDecision, type RouteState, type SessionCard,
} from "./cli-router.js";

/**
 * A model reachable through the Pi Bot model proxy. `modelId` is the Pi Bot
 * model UUID; the proxy maps it to the provider model and injects the key.
 */
export interface ModelConfig {
  id: string;
  name: string;
  baseUrl: string;
  modelId: string;
  capabilities?: Partial<ModelCapabilities>;
  contextWindow: number;
  maxTokens: number;
}
export interface HistoryMessage {
  role: "user" | "assistant";
  content: string;
  images?: ChatImage[];
}
export interface ToolActivity {
  id: string;
  name: string;
  state: "running" | "completed" | "failed";
  summary?: string;
  resource_id?: string;
  target_id?: string;
  observed_path?: string;
}
export interface BotAgentOptions {
  model: ModelConfig;
  /** Short-lived proxy token; refresh with `setApiKey` on long runs. */
  apiKey: string;
  cwd: string;
  /** Pi's private state directory (no session files are written). */
  agentDir: string;
  systemPrompt: string;
  history: HistoryMessage[];
  memory?: MemoryOptions;
  readonly?: boolean;
  runId?:string;
  onObservation?:(event:Observation)=>void;
  tools: ToolDefinition[];
  /** Private skills are scoped by the authenticated run, never by model input. */
  skills?: SkillOptions;
  redactSecrets?: string[];
  onTool?: (activity: ToolActivity) => void;
  onManifest?: (tools: string[]) => void;
  taskWorkflow?: { enabled: boolean; coding?: boolean; api: string; token: () => string };
  onAction?: (activity: ToolActivity) => void;
  onReply?: (reply: ReplyEvent) => void | Promise<void>;

  /** Completed, brief remarks before tool use, kept separate from the answer. */
  onProgress?: (lines: string[]) => void;
  /** Stop a model stream that sends no events; running tools are exempt. */
  modelIdleTimeoutMs?: number;
}
export interface AgentHandle {
  tools: string[];
  prompt(text: string, onText: (text: string) => void, images?: ChatImage[]): Promise<string>;
  setApiKey(key: string): Promise<void>;
  steer?(text: string): Promise<void>;
  abort(): Promise<void>;
  dispose(): void;
}
export type AgentFactory = (options: BotAgentOptions) => Promise<AgentHandle>;

export { a2uiTools, UI_INSTRUCTIONS } from "./a2ui.js";
export { webSearchTool } from "./web-search.js";
export { composioTools } from "./composio.js";
export { automationTools } from "./automations.js";
export { taskTools, TASK_TOOL_NAMES } from "./tasks.js";
export { askAgentTool, type AskAgentOptions } from "./ask-agent.js";
export { isInternalTool, type SkillSummary } from "./skills.js";

export const CANCELLED = "CANCELLED";
export const THINKING_EXHAUSTED = "上一轮思考用完了输出额度，还没有给出回答。不要重新分析，直接根据已有思路简洁地给出回答；需要工具就直接调用。";
/** Safety ceiling for agent-authored progress. The agent chooses the words and how many segments. */
export const PROGRESS_SEGMENTS = 8;
export const PROGRESS_CHARS = 2000;

export function redactor(secrets: string[]) {
  const list = secrets.filter((s) => s.length >= 6);
  return (value: string) =>
    list.reduce((text, secret) => text.replaceAll(secret, "[已隐藏凭据]"), value);
}

const SUMMARY_KEYS = ["path", "query", "command", "pattern"];

/** One human-readable line for a tool call, preferring its most telling argument. */
export function summarize(value: unknown) {
  const args = value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  if (args && typeof args.agent === "string" && typeof args.task === "string") {
    const task = args.task.replace(/\s+/g, " ").trim();
    return `${args.agent}：${task.length > 60 ? `${task.slice(0, 59)}…` : task}`;
  }
  const key = args && SUMMARY_KEYS.find((k) => typeof args[k] === "string" && args[k]);
  const text = key ? String(args![key]) : typeof value === "string" ? value : JSON.stringify(value ?? "");
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

export class PiAgent implements AgentHandle {
  tools: string[];
  private cancelled = false;
  constructor(
    private session: AgentSession,
    private runtime: ModelRuntime,
    private provider: string,
    private redact: (value: string) => string,
    private onTool?: BotAgentOptions["onTool"],
    private onProgress?: BotAgentOptions["onProgress"],
    private modelIdleTimeoutMs = MODEL_TIMEOUT_MS,
    private privateSkills = false,
    private replies: ReplyEvent[] = [],
    private replyClock = { started: 0 },
    private executionCwd = process.cwd(),
    private previewReply?: (reply: ReplyEvent) => void,
    private streamHoldback = 0,
    private redactPreview: (text: string) => string = text => text,
    private flushReplies: (discard?: boolean) => Promise<void> = async () => {},
  ) {
    this.tools = session.getActiveToolNames();
  }
  setApiKey(key: string) {
    return this.runtime.setRuntimeApiKey(this.provider, key);
  }
  async prompt(text: string, onText: (text: string) => void, images?: ChatImage[]) {
    this.replies.length = 0;
    this.cancelled = false;
    this.replyClock.started = performance.now();
    let reportSummary: string | undefined;
    let content = "",
      failed = false,
      aborted = false,
      settled = false,
      renderedUi = false,
      exhausted = false;
    const preview = new ReplyPreview(r => this.previewReply?.(r), this.streamHoldback, this.redactPreview);
    const progress: string[] = [];
    let idleTimer: NodeJS.Timeout | undefined, timedOut = false;
    const filePaths = new Map<string,string>();
    const runningTools = new Set<string>();
    // Skill sessions can put private remarks in the same message as a tool.
    // Hold prose briefly so a tool call in the same burst never reaches the bubble.
    // Text that keeps arriving is the reply and is published as it grows.
    let answerHeld = false, answerSent = false, answerTimer: NodeJS.Timeout | undefined;
    const stopAnswerTimer = () => { clearTimeout(answerTimer); answerTimer = undefined; };
    const armIdleTimer = () => {
      clearTimeout(idleTimer);
      if (!runningTools.size) idleTimer = setTimeout(() => { timedOut = true; void this.session.abort(); }, this.modelIdleTimeoutMs);
    };
    armIdleTimer();
    const unsubscribe = this.session.subscribe((event) => {
      const e = event as any;
      if (e.type === "tool_execution_start") runningTools.add(String(e.toolCallId ?? e.toolName));
      if (e.type === "tool_execution_end" && e.toolName === "show_ui" && !e.isError) renderedUi = true;
      if (e.type === "tool_execution_end") {
        runningTools.delete(String(e.toolCallId ?? e.toolName));
        if (!e.isError && e.toolName === "publish_report" && e.result?.details?.artifact?.id) reportSummary = String(e.result.details.summary);
      }
      armIdleTimer();
      if (event.type === "message_start" && event.message.role === "assistant") {
        content = "";
        answerHeld = false;
        answerSent = false;
        stopAnswerTimer();
      }
      if (e.type === "tool_execution_start" && ["read_file","write_file","edit_file","list_files","search_files","file_bytes","file_fetch","document_read","document_write","document_edit","read","write","edit","ls","find","grep"].includes(e.toolName)) {
        const path = e.args?.path;
        if (typeof path === "string") filePaths.set(String(e.toolCallId),resolveObservedPath(this.executionCwd,path));
      }
      if (e.type === "tool_execution_start" )
        this.onTool?.({
          id: String(e.toolCallId ?? e.toolName),
          name: e.toolName,
          state: "running",
          summary: e.toolName === "publish_report" || internalTool(e.toolName) ? undefined : this.redact(summarize(e.args)),
        });
      if (e.type === "tool_execution_end" )
        this.onTool?.({
          id: String(e.toolCallId ?? e.toolName),
          name: e.toolName,
          state: e.isError ? "failed" : "completed",
          observed_path: filePaths.get(String(e.toolCallId)),
          resource_id: e.result?.details?.task?.id ?? e.result?.details?.artifact?.id ?? e.result?.details?.id,
          target_id: e.result?.details?.task?.agent?.id ?? e.result?.details?.agent?.id,
        });
      if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_delta") {
        const update = event.assistantMessageEvent;
        const block = update.partial.content[update.contentIndex];
        if (block && !this.cancelled) preview.update(block);
        // A tool call means this message's prose is still the process, not the reply.
        if (this.privateSkills && !answerHeld && block?.type === "toolCall" && block.name) {
          answerHeld = true;
          const waiting = answerTimer !== undefined;
          stopAnswerTimer();
          if (answerSent && !waiting) { answerSent = false; onText(""); }
        }
      }
      if (
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "text_delta"
      ) {
        content += event.assistantMessageEvent.delta;
        if (this.cancelled || answerHeld) {
          /* a tool already claimed this message */
        } else if (!this.privateSkills) onText(this.redact(content));
        else answerTimer ??= setTimeout(() => {
          answerTimer = undefined;
          if (answerHeld || this.cancelled) return;
          answerSent = true;
          onText(this.redact(content));
        }, 16);
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        const msg = event.message;
        content = msg.content
          .filter((c) => c.type === "text")
          .map((c) => c.text)
          .join("");
        // Goal operations are hidden from the tool log, but their user-facing
        // opening reply must survive just like a task-status query. Private
        // skill/memory/checkpoint remarks still stay out of the conversation.
        const privateRemark = reportSummary !== undefined || msg.content.some(c=>c.type === "toolCall" && toolDescriptor(c.name)?.fileOutput) || msg.content.some(c => c.type === "toolCall" && isInternalTool(c.name) && c.name !== "goal_manage") || msg.content.some(c => c.type === "toolCall" && c.name === "send_reply");
        stopAnswerTimer();
        // Tool prose stays in progress. A message with only text is the reply.
        if (!privateRemark && !answerHeld) {
          onText(this.redact(content));
        }
        failed = msg.stopReason === "error";
        aborted = msg.stopReason === "aborted";
        exhausted = msg.stopReason === "length" && !msg.content.some((c) => (c.type === "text" && c.text.trim()) || c.type === "toolCall");
        if (!failed && !aborted && msg.content.some((c) => c.type === "toolCall")) {
          const remark = this.redact(content).trim().slice(0, PROGRESS_CHARS);
          if (!privateRemark && remark && !progress.includes(remark) && progress.length < PROGRESS_SEGMENTS) {
            progress.push(remark);
            this.onProgress?.([...progress]);
          }
          // The next model message is the answer. This remark stays in progress.
          content = "";
          onText("");
        }
      }
      if (event.type === "agent_settled") settled = true;
    });
    try {
      await this.session.prompt(text, { expandPromptTemplates: false, images: modelImages(await compressModelImages(images)) });
      if (!settled) await this.session.waitForIdle();
      await this.flushReplies(this.cancelled);
      // Reasoning can consume the whole output budget before any answer; give it one more turn to conclude.
      if (exhausted && !this.cancelled && !timedOut && !renderedUi && !this.replies.length && reportSummary === undefined) {
        exhausted = false;
        settled = false;
        await this.session.prompt(THINKING_EXHAUSTED, { expandPromptTemplates: false });
        if (!settled) await this.session.waitForIdle();
        await this.flushReplies(this.cancelled);
      }
      if (this.cancelled) throw new Error(CANCELLED);
      if (timedOut) throw new RuntimeError({code:"timeout",scope:"model",retryable:true,outcome:"unknown",message:"模型长时间没有响应，已停止本次任务，请稍后重试"});
      if (aborted || this.cancelled) throw new Error(CANCELLED);
      if (failed) throw new RuntimeError({code:"unavailable",scope:"model",retryable:true,outcome:"unknown",message:"模型请求失败，请稍后重试或联系管理员检查模型配置"});
      content = reportSummary ?? replyAnswer(this.replies, content);
      if (!content && !renderedUi && !this.replies.length) throw new RuntimeError({code:"internal",scope:"model",retryable:false,outcome:"unknown",message:"模型未返回文本"});
      return this.redact(content);
    } finally {
      clearTimeout(idleTimer);
      stopAnswerTimer();
      unsubscribe();
      await this.flushReplies(this.cancelled);
    }
  }
  async steer(text: string) {
    await this.session.steer(text);
  }
  abort() {
    this.cancelled = true;
    return this.session.abort();
  }
  dispose() {
    this.session.dispose();
  }
}

const SESSION_TOOLS = ["codemode", "tool_search"] as const;
const discoverable = (exposure: string | undefined) => exposure === "deferred" || exposure === "codemode";

export const createBotAgent: AgentFactory = async (o) => {
  if(o.model?.capabilities?.tools === false)throw new RuntimeError({code:"unsupported",scope:"model",retryable:false,outcome:"not_started",message:"当前模型未启用原生工具调用，请配置支持工具调用的模型"});
  if (o.tools.some(tool => toolDescriptor(tool.name)?.platformOwned && tool.name !== "send_reply")) throw new Error("内部工具名称不能由外部工具覆盖");
  if (o.tools.some(t => t.name === "send_reply")) throw new Error("公开回复工具不能由外部工具覆盖");
  if (o.tools.some(t => (SESSION_TOOLS as readonly string[]).includes(t.name))) throw new Error("平台工具名称不能由外部工具覆盖");
  const replies: ReplyEvent[] = [];
  const replyClock = { started: 0 };
  const redact = redactor([o.apiKey, ...(o.redactSecrets ?? [])]);
  let pendingReplies = Promise.resolve();
  const previews = new Map<string, ReplyEvent>();
  let previewTimer: NodeJS.Timeout | undefined;
  const enqueueReply = (reply: ReplyEvent) => {
    const safe = {...reply, text: redact(reply.text), elapsed_ms: Math.max(0, Math.round(performance.now() - replyClock.started))};
    const publication = pendingReplies.then(async () => { await o.onReply?.(safe); });
    // A failed preview must not poison later snapshots or the final publication.
    // Explicit sends still await the original promise and observe their own failure.
    pendingReplies = publication.catch(() => {});
    return publication;
  };
  const flushPreviews = (discard = false) => {
    clearTimeout(previewTimer); previewTimer = undefined;
    if (!discard) for (const reply of previews.values()) void enqueueReply(reply).catch(() => {});
    previews.clear();
    return pendingReplies;
  };
  const supervision = o.taskWorkflow && o.runId && !o.readonly ? superviseTask({
    ...o.taskWorkflow,
    runId: o.runId,
    review: async (request, signal) => {
      const reviewer = await createBotAgent({
        ...o, apiKey: o.taskWorkflow!.token(), taskWorkflow: undefined, readonly: true, skills: undefined, memory: undefined,
        onReply: undefined, onAction: undefined, onTool: undefined, onProgress: undefined, onManifest: undefined,
        history: [], tools: o.tools.filter(tool => reviewTools.has(tool.name)),
        systemPrompt: "独立只读审查。核对代码、回归风险及验证证据。只报告有依据的发现与限制。",
      });
      const abort = () => { void reviewer.abort(); };
      signal?.addEventListener("abort", abort, { once: true });
      try {
        signal?.throwIfAborted();
        return await reviewer.prompt(request, () => {});
      } finally {
        signal?.removeEventListener("abort", abort);
        reviewer.dispose();
      }
    },
  }, o.tools) : undefined;
  const tools = [...(supervision?.tools ?? o.tools), ...(o.onReply ? [replyTool(async reply => {
    const safe = { ...reply, text: redact(reply.text), elapsed_ms: Math.max(0, Math.round(performance.now() - replyClock.started)) };
    if (replies.some(r => r.id === safe.id)) return;
    await flushPreviews();
    await enqueueReply(safe);
    replies.push(safe);
  })] : [])];
  mkdirSync(o.agentDir, { recursive: true, mode: 0o700 });
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const provider = `pi-bot-${o.model.id}`;
  runtime.registerProvider(provider, {
    baseUrl: o.model.baseUrl,
    api: "openai-responses",
    authHeader: true,
    models: [
      {
        id: o.model.modelId,
        name: o.model.name,
        reasoning: false,
        input: o.model.capabilities?.vision === false ? ["text"] : ["text", "image"],
        contextWindow: o.model.contextWindow,
        maxTokens: o.model.maxTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  await runtime.setRuntimeApiKey(provider, o.apiKey);
  const model = runtime.getModel(provider, o.model.modelId);
  if (!model) throw new Error("模型配置无法加载");
  const sessionManager = SessionManager.inMemory(o.cwd);
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const m of o.history)
    sessionManager.appendMessage(
      m.role === "user"
        ? { role: "user", content: m.images?.length ? [{ type: 'text', text: m.content }, ...modelImages(await compressModelImages(m.images))] : m.content, timestamp: Date.now() }
        : {
            role: "assistant",
            content: [{ type: "text", text: m.content }],
            api: "openai-responses",
            provider,
            model: o.model.modelId,
            usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now(),
          },
    );
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: true, maxRetries: 2, provider: { timeoutMs: MODEL_TIMEOUT_MS, maxRetries: 0 } },
    compaction: { enabled: true },
  });
  // Explicit factories only: never discover executable code or skills from the
  // user's home, library, ancestors, or another bot's private directory.
  const resourceLoader = new DefaultResourceLoader({
    cwd: o.cwd, agentDir: o.agentDir, settingsManager, systemPrompt: o.systemPrompt,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    appendSystemPromptOverride: () => [],
    extensionFactories: [{name:"model-images",factory:modelImageExtension},{name:"report-context",factory:reportContextExtension},{name:"context-budget",factory:contextBudgetExtension()},...(supervision?[{name:"task-supervision",factory:supervision.extension}]:[]),...(o.skills ? [{ name: "bot-skills", factory: skillsExtension(o.skills) }] : []),...(o.memory?[{name:"bot-memory",factory:memoryExtension(o.memory)}]:[]),...(o.runId?[{name:"bot-observation",factory:observationExtension(o.runId,o.onObservation)}]:[]),{name:"codemode",factory:createCodemodeExtension({mode:"on",models:false,inlineBudget:0})},{name:"tool-search",factory:createToolSearchExtension()}],
  });
  await resourceLoader.reload();
  if (resourceLoader.getExtensions().errors.length) throw new Error("内部能力插件加载失败");
  const allowed = new Set([...tools.map(t => t.name), ...(o.skills ? SKILL_TOOLS.filter(n => !o.readonly || n !== "skill_manage") : []),...(o.memory?MEMORY_TOOLS.filter(n=>n!== (o.memory!.lane==="task"?"resume_task":"task_checkpoint")):[]),...SESSION_TOOLS]);
  const { session } = await createAgentSession({
    cwd: o.cwd,
    agentDir: o.agentDir,
    modelRuntime: runtime,
    model,
    thinkingLevel: "off",
    noTools: "all",
    tools: [...allowed],
    customTools: tools,
    resourceLoader,
    sessionManager,
    settingsManager,
  });
  // A deferred or codemode-exposure tool named in the allowlist starts declared. Deactivate
  // it so tool_search can find it; direct tools stay declared and scripts can still call them.
  const deferred = new Set(session.getAllTools().filter(tool => discoverable(tool.exposure)).map(tool => tool.name));
  if (session.getActiveToolNames().some(name => deferred.has(name)))
    session.setActiveToolsByName(session.getActiveToolNames().filter(name => !deferred.has(name)));
  const active = session.getActiveToolNames();
  const registered = session.getAllTools().map(tool => tool.name);
  const declared = [...allowed].filter(name => !deferred.has(name));
  if (registered.length !== allowed.size || registered.some(name => !allowed.has(name)) || active.length !== declared.length || declared.some(name => !active.includes(name))) {
    session.dispose();
    throw new Error("工具隔离校验失败");
  }
  o.onManifest?.(active);
  const agent = new PiAgent(
    session,
    runtime,
    provider,
    redactor([o.apiKey, ...(o.redactSecrets ?? [])]),
    activity => { o.onAction?.(activity); if(!internalTool(activity.name))o.onTool?.(activity); },
    o.onProgress,
    o.modelIdleTimeoutMs,
    !!o.skills || !!o.onReply,
    replies,
    replyClock,
    o.cwd,
    o.onReply ? reply => {
      previews.set(reply.id, reply);
      previewTimer ??= setTimeout(() => { void flushPreviews().catch(() => {}); }, 60);
    } : undefined,
    Math.max(0, ...[o.apiKey, ...(o.redactSecrets ?? [])].filter(s => s.length >= 6).map(s => s.length - 1)),
    redact,
    flushPreviews,
  );
  if (supervision) {
    const prompt = agent.prompt.bind(agent);
    agent.prompt = async (input, onText, images) => {
      try {
        let text = await prompt(input, onText, images);
        if (!supervision.paused() && supervision.incomplete()) {
          text = await prompt("本次开发流程尚未完成。请完成可行的验证及审查，并调用 pstack finish。遇到实际阻塞请调用 task_pause。", onText);
        }
        const paused = supervision.paused();
        if (paused) return redact(paused);
        return supervision.incomplete() ? `开发流程尚未完成。\n${text}` : text;
      } catch (error) {
        const paused = supervision.paused();
        if (paused) return redact(paused);
        throw error;
      }
    };
  }
  return agent;
};

export {remoteTools} from "./remote.js";

export {documentTools} from './documents/tools.js';
export { imageGenerationTools } from './image-generation.js';
