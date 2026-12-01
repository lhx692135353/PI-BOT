import { markBotRead } from "./bots.js";
import { listMeetingAsr, meetingAsrEnabled, saveMeetingAsr } from "./meeting-asr.js";
import { meetings } from "./meeting.js";
import { imageTaskFields } from "./image-source.js";
import { imageGenerationRoutes } from "./image-generation-routes.js";
import { endpointExperience, resolveExperienceConflict } from './endpoint-experience.js';
import {documentRoutes,readableDocument} from './documents.js';
import { isCliRuntime } from "./cli.js";
import { saveCliSession } from "./cli-sessions.js";
import { routingFields } from "./targets.js";
import { authorizationRoutes } from './authorizations.js';
import { reportRoutes, messageAttachments } from "./reports.js";
import { conversation } from "./task-conversation.js";
import { remoteRoutes } from './remote/routes.js';
import type {RemoteService} from './remote/service.js';
import { phoneRoutes } from './phone-routes.js';
import { pushRoutes, type AndroidPushConfig } from './push.js';
import type { FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ATTACHMENT_LIMIT_HINT, MAX_MESSAGE_ATTACHMENTS, withinAttachmentLimit, type ChatImage } from '@pi-bot/agent/images';
import { imagesSchema } from './images.js';
import { composioGateway, composioPublic, composioResult, composioSaveBody, saveComposio } from "./composio.js";
import { jevCredentials, jevPublic, jevSaveBody, probeJev, saveJev } from "./jev.js";
import { fail, type Database, type Row, type Tx } from "./db.js";
import type { Settings } from "./config.js";
import type { Hub } from "./hub.js";
import {
  decodeBase64,
  issueLlmToken,
  issueToken,
  issueRecordingTicket,
  issueVoiceTicket,
  readRecordingTicket,
  passwordHash,
  passwordMatches,
  Vault,
  type LlmClaims,
} from "./security.js";
import {
  botInput,
  botOut,
  botPatch,
  createBot,
  ensureMainBot,
  messageOut,
  messagesPage,
  ownBot,
  postMessage,
  runOut,
  updateBot,
} from "./bots.js";
import { cancelRun, decideApproval, dispatchDevice, failDeviceRuns } from "./runs.js";
import { cancelTask, createTask, readTask, reportLater, TERMINAL, listTasks, messageTask, callerRun } from "./agents.js";
import { registerDevice, deviceOut, deviceList, deviceStatus, cloudComputer, libraryFileId } from './devices.js';
import { ensureEnvironment } from './remote/environments.js';
import { posix } from 'node:path';
import { complete, findModel, proxyResponses, proxySystemOne, recordUsage } from "./llm.js";
import { effectiveModelCapabilities, listCatalog, providerBase } from "./providers.js";
import type { WebSearch } from "./search.js";
import { manageSkill, skillRequest } from "./skills.js";

import { goalRequest, goalFinishRequest, listGoals, manageGoals, saveGoalDecision, recordAutomationEffect } from "./automations.js";
import {saveUiState,submitUiAction} from "./ui.js";
import { manageMemory, memoryRequest, searchMemoriesHybrid, searchHistory, directory, checkpoint, checkpointSchema, resumeTask, recordFileMemory, classifyAttachmentType, type MemoryAttachment } from "./memory.js";
import { embeddingConfig, embeddingConfigBody, saveEmbeddingConfig, testEmbeddingConfig } from "./memory-embeddings.js";

export type Auth = "none" | "user" | "admin" | "device" | "actor" | "llm";
export interface Context {
  db: Database;
  tx: Tx;
  s: Settings;
  hub: Hub;
  webSearch: WebSearch;
  remote: RemoteService;
  pushConfig?: AndroidPushConfig;
  user: Row;
  device?: Row;
  llm?: LlmClaims;
  body: any;
  query: any;
  params: Record<string, string>;
  req: FastifyRequest;
  reply: FastifyReply;
  /** Runs after the transaction commits, e.g. pushing work to a socket. */
  after(fn: () => unknown): void;
}
export interface Route {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  auth: Auth;
  tag: string;
  summary: string;
  body?: z.ZodType;
  query?: z.ZodType;
  /** Long-running handlers manage their own transactions. */
  tx?: false;
  /** Internal agent operations are excluded from public API discovery. */
  internal?: boolean;
  handler(ctx: Context): Promise<unknown>;
}

const uuid = z.string().uuid();
const username = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.@-]{1,64}$/, "用户名只能包含字母、数字和 _ . @ -");
const password = z.string().min(8, "密码至少 8 位").max(200);
const httpUrl = z
  .string()
  .url()
  .refine((v) => {
    const u = new URL(v);
    return ["https:", "http:"].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash;
  }, "需要 HTTP(S) 根地址，不包含账号、查询参数或片段");
const providerName = z.enum(["xai", "bailian", "custom"]);
const modelCapabilities = z.object({chat:z.boolean(),vision:z.boolean(),voice:z.boolean(),tools:z.boolean(),reasoning:z.enum(["none","configurable","required","unknown"]),reasoning_off:z.record(z.string(),z.unknown()).optional()}).strict();
const modelFields = z.object({
  capabilities: modelCapabilities.optional(),
  name: z.string().trim().min(1).max(80),
  provider: providerName.optional(),
  base_url: httpUrl.optional(),
  provider_model: z.string().trim().min(1).max(200),
  voice_model: z.string().trim().max(200).nullable().optional(),
  provider_search: z.boolean().optional(),
  api_key: z.string().min(1).max(8192),
  context_window: z.number().int().min(1024).max(4000000),
  max_tokens: z.number().int().min(16).max(1000000),
  enabled: z.boolean().default(true),
  is_default: z.boolean().default(false),
});
const libraryPath = z.object({ path: z.string().max(2000).default(""), target:z.string().regex(/^(device|remote):[0-9a-f-]{36}$/).optional() });

export const userOut = (u: Row) => ({
  id: u.user_id,
  username: u.username,
  display_name: u.display_name || u.username,
  role: u.role,
  disabled: u.disabled,
  created_at: u.created_at,
});
const modelOut = (m: Row) => ({
  id: m.model_id,
  name: m.name,
  provider: m.provider ?? "custom",
  base_url: m.base_url,
  provider_model: m.provider_model,
  voice_model: m.voice_model ?? null,
  provider_search: m.provider_search === true,
  capabilities: effectiveModelCapabilities(m),
  context_window: m.context_window,
  max_tokens: m.max_tokens,
  enabled: m.enabled,
  is_default: m.is_default,
  created_at: m.created_at,
  updated_at: m.updated_at,
});
function normalizeModel(body: { provider?: string; base_url?: string; voice_model?: string | null; provider_search?: boolean }, current?: Row) {
  const provider = body.provider ?? current?.provider ?? "custom";
  if (provider !== "xai" && provider !== "bailian" && provider !== "custom") fail(422, "不支持的服务商");
  const fixed = providerBase(provider);
  const raw = fixed ?? String(body.base_url ?? current?.base_url ?? "").trim().replace(/\/+$/, "");
  if (!fixed) {
    const parsed = httpUrl.safeParse(raw);
    if (!parsed.success) fail(422, "需要 HTTP(S) 接口地址");
  }
  const voice = body.voice_model === undefined ? current?.voice_model ?? null : body.voice_model;
  const requested = body.provider_search === undefined ? current?.provider_search === true : body.provider_search;
  return {
    provider,
    base_url: fixed ?? raw,
    voice_model: typeof voice === "string" && voice.trim() ? voice.trim() : null,
    provider_search: requested,
  };
}
async function computerStatus(tx: Tx, hub: Hub, userId: string) {
  const devices = await deviceList(tx, hub, userId);
  return { online: devices.some(d => d.online), device: devices.find(d => !d.revoked_at) ?? null };
}
async function setDefault(tx: Tx, id: string) {
  await tx.rows("UPDATE models SET is_default=false WHERE is_default AND model_id<>$1", [id]);
  await tx.rows("UPDATE models SET is_default=true, enabled=true WHERE model_id=$1", [id]);
}
async function ensureDefault(tx: Tx) {
  if (await tx.one("SELECT 1 FROM models WHERE is_default AND enabled")) return;
  await tx.rows("UPDATE models SET is_default=false WHERE is_default");
  const first = await tx.one("SELECT model_id FROM models WHERE enabled ORDER BY created_at LIMIT 1");
  if (first) await setDefault(tx, first.model_id);
}
async function fileSources(ctx: Context) {
  await ctx.db.tx(tx => ownBot(tx,ctx.user.user_id,ctx.params.id));
  const devices = await ctx.db.tx(tx => deviceList(tx,ctx.hub,ctx.user.user_id));
  const cloud = await ctx.db.tx(async tx => {
    if (ctx.s.remoteBackend === "local") await ensureEnvironment(tx,ctx.s,ctx.user.user_id);
    return cloudComputer(tx,ctx.s,ctx.user.user_id);
  });
  // The cloud computer holds the library, so it is listed first and opened by default.
  const sources = [
    ...(cloud?.target ? [{target:cloud.target,label:cloud.label,online:cloud.online,kind:"cloud"}] : []),
    ...devices.filter(d => !d.revoked_at).map(d => ({target:"device:"+d.id,label:d.label,online:d.online,kind:"device"})),
  ];
  return {sources:[...new Map(sources.map(x => [x.target,x])).values()]};
}
async function deviceFiles(ctx: Context, method: "list" | "read") {
  const bot = await ctx.db.tx(tx => ownBot(tx,ctx.user.user_id,ctx.params.id));
  const {sources} = await fileSources(ctx);
  const requested = ctx.query.target ?? sources.find(x => x.kind === "cloud")?.target;
  const source = requested ? sources.find(x => x.target === requested) : sources.find(x => x.online) ?? sources[0];
  if (!source) fail(404,"请选择有效的文件来源；当前没有可浏览的机器");
  if (!source!.online) fail(409,"文件所在机器离线或尚未就绪，文件暂时无法读取");
  let result: Row;
  if (source!.target.startsWith("device:")) {
    result = await ctx.hub.rpc(ctx.user.user_id,`files.${method}`,{slug:bot.slug,path:ctx.query.path},ctx.s.rpcTimeoutMs,source!.target.slice(7)) as Row;
  } else {
    const env = await ctx.db.tx(tx => tx.get("remote_environments",source!.target.slice(7)));
    const connection = await ctx.remote.connect(env);
    result = await connection.call({action:method === "list" ? "list_files" : "read_file",slug:bot.slug,args:{path:ctx.query.path || "."},operation_id:randomUUID()});
    if (method === "read") result = {kind:"text",path:ctx.query.path,name:ctx.query.path.split("/").pop(),...result};
  }
  if (method === "list") {
    const dir = String(result.path ?? "");
    const entries = (result.entries ?? []).map((e: Row) => ({...e,id:libraryFileId(bot.bot_id,posix.join(dir || ".",e.name))}));
    result = {...result,entries:[...new Map(entries.map((e: Row) => [e.id,e])).values()]};
  } else if (result.path) result = {...result,id:libraryFileId(bot.bot_id,String(result.path))};
  return {...result,target:source!.target,source_label:source!.label};
}

// Large/reasoning models can take well over 30s to answer; give the admin test enough headroom.
const MODEL_TEST_TIMEOUT_MS = 120_000;

export const routes: Route[] = [
  ...imageGenerationRoutes,
  ...authorizationRoutes,
  ...pushRoutes,
  ...reportRoutes,
  ...documentRoutes,
  {method:"GET",path:"/bots/:id/files/sources",auth:"actor",tag:"files",summary:"资料库的可选文件来源",tx:false,handler:fileSources},
  ...phoneRoutes,
  ...remoteRoutes,
  {method:"POST",path:"/agent/automations/effect",auth:"llm",tag:"agents",summary:"目标检查操作日志",internal:true,
    body:z.object({run_id:uuid,tool_call_id:z.string().min(1).max(200),phase:z.enum(["start","end"]),confirmed:z.boolean().optional(),tool_name:z.enum(["write_file","edit_file","run_command"]).optional(),summary:z.string().max(2000).optional(),result:z.string().max(4000).optional()}).strict(),
    handler:async({tx,user,llm,body})=>recordAutomationEffect(tx,user.user_id,llm!,body)},
  { method:"POST",path:"/agent/automations",auth:"llm",tag:"agents",summary:"管理目标",internal:true,body:goalRequest,
    handler:async({tx,s,hub,user,llm,body})=>manageGoals(tx,user.user_id,llm!,body,undefined,s,hub) },
  { method:"POST",path:"/agent/automations/finish",auth:"llm",tag:"agents",summary:"提交目标检查结果",internal:true,body:goalFinishRequest,
    handler:async({tx,user,llm,body})=>saveGoalDecision(tx,user.user_id,llm!,body) },
  {method:"POST",path:"/agent/memory",auth:"llm",tag:"memory",summary:"当前 Bot 的私有记忆",internal:true,tx:false,body:memoryRequest,
    handler:async({db,s,user,llm,body})=>body.action==="search"
      ? searchMemoriesHybrid(db,s,user.user_id,llm!,body)
      : db.tx(tx=>manageMemory(tx,user.user_id,llm!,body))},
  {method:"POST",path:"/agent/history/search",auth:"llm",tag:"memory",summary:"检索当前 Bot 历史",internal:true,
    body:z.object({run_id:uuid,query:z.string().max(200)}).strict(),handler:async({tx,user,llm,body})=>searchHistory(tx,user.user_id,llm!,body.run_id,body.query)},
  {
    method: "POST", path: "/agent/cli-sessions", auth: "llm", tag: "agents", summary: "保存本机 CLI 会话索引",
    body: z.object({
      run_id: uuid,
      session_id: uuid.optional(),
      engine_session_id: z.string().trim().min(1).max(200),
      title: z.string().max(80).optional(),
      summary: z.string().max(500).default(""),
      last_user_text: z.string().max(500).default(""),
    }),
    handler: async ({ tx, user, llm, body }) => {
      const run = await callerRun(tx, user.user_id, llm!, body.run_id);
      const saved = await saveCliSession(tx, run, body);
      return { id: saved.session_id, engine_session_id: saved.engine_session_id, title: saved.title };
    },
  },
  {method:"POST",path:"/agent/directory",auth:"llm",tag:"agents",summary:"搜索协作者知识目录",internal:true,
    body:z.object({run_id:uuid,query:z.string().max(200).default("")}).strict(),handler:async({tx,user,llm,body})=>{
      const run=await callerRun(tx,user.user_id,llm!,body.run_id);return {agents:await directory(tx,user.user_id,run.bot_id,body.query)};}},
  {method:"POST",path:"/agent/checkpoint",auth:"llm",tag:"agents",summary:"保存当前任务检查点",internal:true,
    body:z.object({run_id:uuid,checkpoint:checkpointSchema,expected_version:z.number().int().min(0)}).strict(),
    handler:async({tx,user,llm,body})=>checkpoint(tx,user.user_id,llm!,body.run_id,body.checkpoint,body.expected_version)},
  { method: "POST", path: "/agent/task-pause", auth: "llm", tag: "agents", summary: "保存任务待答问题", internal: true,
    body: z.object({ run_id: uuid, request_id: z.string().min(1).max(200), question: z.string().min(1).max(1000), progress: z.string().min(1).max(4000), next: z.string().min(1).max(2000) }).strict(),
    handler: async ({ tx, user, llm, body }) => {
      const run = await callerRun(tx, user.user_id, llm!, body.run_id);
      if (run.lane !== "task" || !run.task_id || run.automation_id || run.automation_readonly || run.execution_policy === "device_only" || run.cancel_requested) return fail(422, "当前任务不能等待用户答复");
      const task = await tx.one(`UPDATE agent_tasks SET pause_question=$2,
        checkpoint=coalesce(checkpoint,'{}'::jsonb) || jsonb_build_object(
          'completed', coalesce(checkpoint->'completed','[]'::jsonb) || jsonb_build_array($3::text),
          'blockers', coalesce(checkpoint->'blockers','[]'::jsonb) || jsonb_build_array($2::text),
          'next_steps', jsonb_build_array($4::text), 'run_id', $5::uuid, 'pause_request_id', $6::text),
        checkpoint_version=checkpoint_version+1, updated_at=now()
        WHERE task_id=$1 AND child_run_id=$5 AND pause_question IS NULL RETURNING task_id`,
        [run.task_id, body.question, body.progress, body.next, run.run_id, body.request_id]);
      if (!task) {
        const saved = await tx.get("agent_tasks", run.task_id);
        if (saved?.checkpoint?.pause_request_id !== body.request_id) return fail(409, "任务已保存其他暂停点");
        return { paused: true };
      }
      await tx.notify({ user_id: user.user_id, bot_id: run.bot_id });
      return { paused: true };
    },
  },
  {method:"POST",path:"/agent/tasks/resume",auth:"llm",tag:"agents",summary:"用户要求后续接已结束任务",internal:true,
    body:z.object({run_id:uuid,task_id:uuid,request_id:z.string().min(1).max(200),text:z.string().max(8000).optional()}).strict(),
    handler:async({tx,db,s,hub,user,llm,body,after})=>{const r=await resumeTask(tx,hub,user.user_id,llm!,body,s);if(r.run?.executor==="device") after(()=>dispatchDevice(db,s,hub,r.run!.run_id));return r.task;}},
  {
    method: "POST", path: "/agent/skills", auth: "llm", tag: "skills", summary: "智能体私有能力管理",
    internal: true,
    body: skillRequest,
    handler: async ({ tx, user, llm, body }) => manageSkill(tx, user.user_id, llm!, body),
  },
  {
    method: "POST", path: "/web/search", auth: "llm", tag: "web", summary: "联网搜索：电脑与云端共用（短期智能体令牌）",
    tx: false,
    body: z.object({ query: z.string().trim().min(1).max(2000), language: z.string().regex(/^(auto|all|[a-z]{2,3}(-[A-Za-z]{2,4})?)$/).default("auto") }),
    handler: async ({ webSearch, body, reply, llm }) => {
      const abort = new AbortController();
      const onClose = () => { if (!reply.raw.writableEnded) abort.abort(); };
      reply.raw.once("close", onClose);
      try { return await webSearch.search(body.query, body.language, abort.signal, llm); }
      finally { reply.raw.off("close", onClose); }
    },
  },
  {
    method: "POST", path: "/agent/composio/search", auth: "llm", tag: "connectors", summary: "查找当前用户的第三方应用动作", internal: true,
    body: z.object({ query: z.string().trim().min(1).max(500) }).strict(),
    handler: async ({ tx, s, user, body }) => {
      const gateway = (await composioGateway(tx, s)) ?? fail(409, "连接器未启用");
      return { text: await composioResult(gateway.search(user.user_id, body.query)) };
    },
  },
  {
    method: "POST", path: "/agent/composio/connect", auth: "llm", tag: "connectors", summary: "为当前用户生成第三方应用授权链接", internal: true,
    body: z.object({ toolkit: z.string().trim().regex(/^[a-z0-9_-]{1,64}$/i) }).strict(),
    handler: async ({ tx, s, user, body }) => {
      const gateway = (await composioGateway(tx, s)) ?? fail(409, "连接器未启用");
      const linked = await composioResult(gateway.connect(user.user_id, body.toolkit));
      return { text: JSON.stringify(linked) };
    },
  },
  {
    method: "POST", path: "/agent/composio/execute", auth: "llm", tag: "connectors", summary: "代当前用户执行已搜索到的第三方动作", internal: true,
    body: z.object({ tool_slug: z.string().trim().regex(/^[A-Za-z0-9_]{1,128}$/), arguments: z.record(z.string(), z.unknown()).default({}) }).strict(),
    handler: async ({ tx, s, user, body }) => {
      if (JSON.stringify(body.arguments).length > 100000) fail(422, "动作参数过大");
      const gateway = (await composioGateway(tx, s)) ?? fail(409, "连接器未启用");
      return { text: await composioResult(gateway.execute(user.user_id, body.tool_slug, body.arguments)) };
    },
  },
  {
    method:"POST",path:"/agent/endpoint-experience",auth:"llm",tag:"agents",summary:"查看端能力证据并用更新证据解决冲突",internal:true,
    body:z.object({run_id:uuid,action:z.enum(['list','resolve']),resource_key:z.string().min(1).max(2000).optional(),conflict_id:uuid.optional(),confirmation_id:uuid.optional()}),
    handler:async({tx,user,llm,body})=>{
      const run=await callerRun(tx,user.user_id,llm!,body.run_id);
      if(body.action==='list') return {evidence:await endpointExperience(tx,run.bot_id,body.resource_key)};
      if(run.automation_readonly) fail(403,'本轮只允许读取经验');
      if(!body.conflict_id||!body.confirmation_id) fail(422,'需要冲突及更新成功证据 ID');
      return resolveExperienceConflict(tx,run.bot_id,body.conflict_id,body.confirmation_id);
    },
  },
  {
    method: "POST", path: "/agent/tasks", auth: "llm", tag: "agents", summary: "智能体把任务委托给同一用户的另一个 Bot（短期智能体令牌）",
    body: z.object({
      run_id: uuid,
      ...routingFields,
      ...imageTaskFields,
      browser_test_origin: z.string().trim().max(2048).optional(),
      browser_test_visible: z.boolean().optional(),
      electron_test: z.discriminatedUnion("app", [
        z.object({ app: z.literal("pibot") }).strict(),
        z.object({ app: z.literal("electron"), executable: z.string().trim().min(1).max(2000), entry: z.string().trim().min(1).max(2000).optional() }).strict(),
      ]).optional(),
      coding: z.boolean().optional(),
      agent: z.string().trim().min(1).max(100).optional(),
      kind: z.enum(["background", "delegation"]).default("delegation"),
      title: z.string().trim().min(1).max(80).optional(),
      request_id: z.string().min(1).max(200).optional(),
      task: z.string().trim().min(1).max(8000),
      wait: z.boolean().default(true),
    }),
    handler: async ({ db, tx, s, hub, user, llm, body, after }) => {
      const { task, run } = await createTask(tx, hub, user.user_id, llm!, body, s);
      if (run?.executor === "device") after(() => dispatchDevice(db, s, hub, run.run_id));
      return task;
    },
  },
  {
    method: "GET", path: "/agent/devices", auth: "llm", tag: "agents", summary: "只读查询当前账号电脑实时连接状态", internal: true,
    query: z.object({ run_id: uuid, device_id: uuid.optional() }).strict(),
    handler: async ({ tx, hub, user, llm, query }) => {
      await callerRun(tx, user.user_id, llm!, query.run_id);
      return deviceStatus(tx, hub, user.user_id, query.device_id);
    },
  },
  {
    method: "GET", path: "/agent/tasks", auth: "llm", tag: "agents", summary: "列出当前 Bot 的任务", internal: true,
    query: z.object({ run_id: uuid }),
    handler: async ({ tx, user, llm, query }) => listTasks(tx, user.user_id, llm!, query.run_id),
  },
  {
    method: "POST", path: "/agent/tasks/:id/messages", auth: "llm", tag: "agents", summary: "向后台任务追加要求", internal: true,
    body: z.object({ run_id: uuid, text: z.string().trim().min(1).max(8000), request_id: z.string().min(1).max(200) }),
    handler: async ({ tx, user, llm, params, body }) => messageTask(tx, user.user_id, llm!, params.id, body),
  },
  {
    method: "POST", path: "/agent/tasks/cancel", auth: "llm", tag: "agents", summary: "明确取消指定任务或全部任务", internal: true,
    body: z.object({ run_id: uuid, task_id: uuid.optional(), all: z.boolean().default(false) }),
    handler: async ({ tx, hub, user, llm, body, after }) => {
      await callerRun(tx, user.user_id, llm!, body.run_id);
      if (!body.task_id && !body.all) fail(422, "请指定 task_id 或明确 all=true");
      const tasks = body.all ? await tx.rows("SELECT task_id FROM agent_tasks WHERE user_id=$1 AND (parent_bot_id=$2 OR target_bot_id=$2) AND status IN ('queued','running','waiting_approval') ORDER BY created_at", [user.user_id, llm!.bot]) : [{ task_id: body.task_id }];
      const results = [];
      for (const t of tasks) {
        const { task, notify } = await cancelTask(tx, hub, user.user_id, llm!, t.task_id);
        if (notify) after(() => notify.send({ type: "cancel", run_id: notify.runId }));
        results.push(task);
      }
      return { tasks: results };
    },
  },
  {
    method: "GET", path: "/agent/tasks/:id", auth: "llm", tag: "agents", summary: "查询委托；wait>0 时长轮询直到完成或超时（秒）",
    query: z.object({ wait: z.coerce.number().int().min(0).max(30).default(0), run_id: uuid.optional() }),
    tx: false,
    handler: async ({ db, s, user, llm, params, query, reply }) => {
      const deadline = Date.now() + query.wait * 1000;
      let closed = false;
      const onClose = () => void (closed = true);
      reply.raw.once("close", onClose);
      try {
        for (;;) {
          const task = await db.tx(async tx => {
            if (query.run_id) await callerRun(tx, user.user_id, llm!, query.run_id);
            return readTask(tx, user.user_id, llm!, params.id, s, query.wait > 0);
          });
          if (task.status === "paused" || TERMINAL.includes(task.status) || Date.now() >= deadline || closed) return task;
          await new Promise((r) => setTimeout(r, 500));
        }
      } finally {
        reply.raw.off("close", onClose);
      }
    },
  },
  {
    method: "POST", path: "/agent/tasks/:id/cancel", auth: "llm", tag: "agents", summary: "发起方停止等待并取消委托",
    handler: async ({ tx, hub, user, llm, params, after }) => {
      const { task, notify } = await cancelTask(tx, hub, user.user_id, llm!, params.id);
      if (notify) after(() => notify.send({ type: "cancel", run_id: notify.runId }));
      return task;
    },
  },
  {
    method: "POST", path: "/agent/tasks/:id/report", auth: "llm", tag: "agents", summary: "同步等待超时后改为完成后回报",
    handler: async ({ tx, s, user, llm, params }) => reportLater(tx, user.user_id, llm!, params.id, s),
  },
  {
    method: "GET", path: "/health", auth: "none", tag: "system", summary: "健康检查",
    handler: async () => ({ ok: true, name: "pi-bot" }),
  },
  {
    method: "POST", path: "/auth/login", auth: "none", tag: "auth", summary: "用户名密码登录",
    body: z.object({ username, password: z.string().min(1).max(200) }),
    handler: async ({ tx, s, body }) => {
      const u = await tx.one("SELECT * FROM users WHERE lower(username)=lower($1)", [body.username]);
      if (!u || u.disabled || !(await passwordMatches(u.password_hash, body.password)))
        fail(401, "用户名或密码错误");
      return { access_token: await issueToken(u!, s), expires_in: s.jwtTtl, user: userOut(u!) };
    },
  },
  {
    method: "POST", path: "/auth/password", auth: "user", tag: "auth", summary: "修改自己的密码",
    body: z.object({ old_password: z.string().max(200), new_password: password }),
    handler: async ({ tx, user, body }) => {
      if (!(await passwordMatches(user.password_hash, body.old_password))) fail(400, "原密码错误");
      await tx.update("users", user.user_id, { password_hash: await passwordHash(body.new_password), updated_at: new Date() });
      return { ok: true };
    },
  },
  {
    method: "GET", path: "/me", auth: "actor", tag: "auth", summary: "当前用户与电脑在线状态",
    handler: async ({ tx, hub, s, user }) => ({ user: userOut(user), computer: await computerStatus(tx, hub, user.user_id), devices: await deviceList(tx, hub, user.user_id), cloud_computer: await cloudComputer(tx, s, user.user_id), meeting_asr: await meetingAsrEnabled(tx) }),
  },
  { method: "GET", path: "/me/preferences", auth: "actor", tag: "auth", summary: "读取个人偏好设置",
    handler: async ({ user }) => ({ pstack_enabled: user.pstack_enabled === true, skin: user.skin === "ironman" ? "ironman" : "default" }) },
  { method: "PATCH", path: "/me/preferences", auth: "actor", tag: "auth", summary: "更新个人偏好设置",
    body: z.object({ pstack_enabled: z.boolean().optional(), skin: z.enum(["default", "ironman"]).optional() }).strict()
      .refine(v => v.pstack_enabled !== undefined || v.skin !== undefined, "至少提供一个偏好字段"),
    handler: async ({ tx, user, hub, body, after }) => {
      const nextPstack = body.pstack_enabled !== undefined ? body.pstack_enabled : user.pstack_enabled === true;
      const nextSkin = body.skin !== undefined ? body.skin : (user.skin === "ironman" ? "ironman" : "default");
      const patch: Record<string, unknown> = {};
      if (body.pstack_enabled !== undefined) patch.pstack_enabled = body.pstack_enabled;
      if (body.skin !== undefined) patch.skin = body.skin;
      await tx.update("users", user.user_id, patch);
      after(() => hub.publish(user.user_id, { type: "bots" }));
      return { pstack_enabled: nextPstack, skin: nextSkin };
    } },
  {
    method: "POST", path: "/devices/register", auth: "user", tag: "device", summary: "注册或更新当前用户的一台执行电脑",
    body: z.object({ hardware_fingerprint: z.string().regex(/^v1:[a-f0-9]{64}$/).optional(), public_key: z.string(), label: z.string().trim().min(1).max(80), platform: z.enum(["darwin","linux","win32"]).default("darwin") }),
    handler: async ({ tx, db, hub, user, body, after }) => {
      try {
        decodeBase64(body.public_key, 32);
      } catch {
        fail(422, "公钥必须是 32 字节 Ed25519 的标准 Base64");
      }
      const result = await registerDevice(tx,user.user_id,body);
      after(async () => {
        if (result.rebound) { hub.kick(result.device.device_id); await failDeviceRuns(db,result.device.device_id,'设备密钥已轮换',false); }
        hub.publish(user.user_id, {type:'bots'});
      });
      return { device: deviceOut(result.device, false), user: userOut(user), rebound:result.rebound, notice:result.notice };
    },
  },
  {
    method: 'GET', path: '/devices', auth: 'actor', tag: 'device', summary: '我的执行电脑',
    handler: ({tx,hub,user}) => deviceList(tx,hub,user.user_id),
  },
  {
    method: 'PATCH', path: '/devices/:id/concurrency', auth: 'actor', tag:'device', summary: '设置执行电脑的并行任务上限',
    body: z.object({concurrency_limit:z.number().int().min(1).max(32)}).strict(),
    handler: async ({tx,hub,user,params,body,after}) => {
      await tx.rows("SELECT pg_advisory_xact_lock(hashtext($1))", ['device-capacity:' + params.id]);
      const d = await tx.one("UPDATE devices SET concurrency_limit=$3 WHERE device_id=$1 AND user_id=$2 AND revoked_at IS NULL RETURNING *", [params.id,user.user_id,body.concurrency_limit]);
      if (!d) return fail(404,'设备不存在');
      after(() => { hub.publish(user.user_id,{type:'bots'}); });
      return deviceOut(d,!!hub.device(user.user_id,params.id));
    },
  },
  {
    method: 'POST', path: '/devices/:id/revoke', auth: 'actor', tag: 'device', summary: '解绑自己的执行电脑',
    handler: async ({tx,db,hub,user,params,after}) => {
      const d = await tx.one('SELECT * FROM devices WHERE device_id=$1 AND user_id=$2 FOR UPDATE',[params.id,user.user_id]);
      if (!d) fail(404,'设备不存在');
      const updated = await tx.update('devices',params.id,{revoked_at:new Date()});
      after(async () => { hub.kick(params.id); await failDeviceRuns(db,params.id,'执行电脑已解绑',false); hub.publish(user.user_id,{type:'bots'}); });
      return deviceOut(updated,false);
    },
  },
  {
    method: "POST", path: "/device/llm-token", auth: "device", tag: "device", summary: "电脑换取访问模型代理的短期令牌",
    body: z.object({ bot_id: uuid.optional() }),
    handler: async ({ s, user, device, body }) => ({
      token: await issueLlmToken({ sub: user.user_id, src: "device", did: device!.device_id, kv:device!.key_version, bot: body.bot_id }, s),
      expires_in: s.llmTokenTtl,
      base_path: "/llm/v1",
    }),
  },
  {
    method: "GET", path: "/models", auth: "actor", tag: "bots", summary: "可选模型（管理员配置）",
    handler: async ({ tx }) =>
      (await tx.rows("SELECT * FROM models WHERE enabled ORDER BY is_default DESC, created_at")).map((m) => ({
        id: m.model_id, name: m.name, is_default: m.is_default, context_window: m.context_window,
      })),
  },
  {
    method: "GET", path: "/bots", auth: "actor", tag: "bots", summary: "我的 Bot 列表",
    handler: async ({ tx, hub, s, user }) => {
      await ensureMainBot(tx, user.user_id);
      const rows = await tx.rows("SELECT * FROM bots WHERE user_id=$1 AND archived_at IS NULL ORDER BY is_main DESC,last_message_at DESC,bot_id", [user.user_id]);
      const bots = [];
      for (const b of rows) bots.push(await botOut(tx, b));
      return { bots, computer: await computerStatus(tx, hub, user.user_id), devices: await deviceList(tx, hub, user.user_id), cloud_computer: await cloudComputer(tx, s, user.user_id) };
    },
  },
  {
    method: "POST", path: "/bots", auth: "actor", tag: "bots", summary: "新建 Bot", body: botInput,
    handler: async ({ tx, user, device, body }) => {
      const b = await createBot(tx, user.user_id, body, device?.device_id);
      await tx.notify({ user_id: user.user_id, bot_id: b.bot_id });
      return botOut(tx, b);
    },
  },
  {
    method: "GET", path: "/bots/:id", auth: "actor", tag: "bots", summary: "Bot 详情",
    handler: async ({ tx, user, params }) => botOut(tx, await ownBot(tx, user.user_id, params.id)),
  },
  {
    method: "POST", path: "/bots/:id/read", auth: "actor", tag: "bots", summary: "推进多端共享的已读游标",
    body: z.object({ seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }),
    handler: async ({ tx, user, params, body }) => markBotRead(tx,user.user_id,params.id,body.seq),
  },
  {
    method: "GET", path: "/bots/:id/goals", auth: "actor", tag: "bots", summary: "这个 Bot 自己记下的目标",
    handler: async ({ tx, user, params }) => listGoals(tx, user.user_id, params.id),
  },
  {
    method: "PATCH", path: "/bots/:id", auth: "actor", tag: "bots", summary: "修改 Bot（名称、人设、模型、形象、执行电脑）", body: botPatch,
    handler: async ({ tx, user, params, body }) => {
      const b = await updateBot(tx, user.user_id, params.id, body);
      await tx.notify({ user_id: user.user_id, bot_id: b.bot_id });
      return botOut(tx, b);
    },
  },
  {
    method: "DELETE", path: "/bots/:id", auth: "actor", tag: "bots", summary: "归档 Bot（电脑上的资料库文件保留）",
    handler: async ({ tx, user, params }) => {
      const bot = await ownBot(tx, user.user_id, params.id);
      if (bot.is_main) fail(409, "主智能体不能删除");
      if (await tx.one("SELECT 1 FROM bot_runs WHERE bot_id=$1 AND execution_policy='any' AND status IN ('queued','running','waiting_approval')", [params.id]))
        fail(409, "请先停止正在进行的任务");
      await tx.rows("UPDATE bot_runs r SET cancel_requested=true FROM bot_automations a WHERE r.automation_id=a.automation_id AND (a.bot_id=$1 OR r.bot_id=$1) AND r.status IN ('queued','running','waiting_approval')", [params.id]);
      await tx.rows("UPDATE bot_automations SET status='stopped',version=version+1,next_wake_at=NULL WHERE bot_id=$1", [params.id]);
      await tx.rows("UPDATE bot_goals SET status='stopped',updated_at=now() WHERE bot_id=$1 AND status NOT IN ('done','stopped')", [params.id]);
      await tx.rows("UPDATE automation_reports p SET discarded_at=now() FROM bot_automations a WHERE p.automation_id=a.automation_id AND a.bot_id=$1 AND p.delivered_at IS NULL", [params.id]);
      await tx.update("bots", params.id, { archived_at: new Date() });
      await tx.notify({ user_id: user.user_id, bot_id: params.id });
      return { ok: true };
    },
  },
  {
    method: "POST", path: "/bots/:id/meetings", auth: "actor", tag: "bots", summary: "开始实时翻译或开会，返回采集票据",
    body: z.object({ mode: z.enum(["live", "minutes"]), target: z.string().trim().min(1).max(80), client: z.enum(["desktop", "ios", "android"]).optional() }),
    handler: async ({ tx, user, device, params, body }) => meetings().start(tx, user.user_id, params.id ?? fail(422, "无效的智能体"), body, device?.device_id),
  },
  {
    method: "GET", path: "/bots/:id/messages/:messageId/recording", auth: "actor", tag: "bots", summary: "播放会议录音",
    handler: async ({ tx, user, params, reply }) => {
      await ownBot(tx, user.user_id, params.id);
      const row = await tx.one("SELECT mime, body FROM meeting_recordings WHERE message_id=$1 AND bot_id=$2 AND user_id=$3", [params.messageId, params.id, user.user_id]) ?? fail(404, "没有录音");
      reply.type(String(row.mime)).header("cache-control", "private, max-age=3600").send(row.body);
      return reply;
    },
  },
  {
    method: "POST", path: "/bots/:id/messages/:messageId/recording/ticket", auth: "actor", tag: "bots", summary: "签发会议录音播放票据",
    handler: async ({ tx, s, user, params }) => {
      await ownBot(tx, user.user_id, params.id);
      const row = await tx.one("SELECT 1 FROM meeting_recordings WHERE message_id=$1 AND bot_id=$2 AND user_id=$3", [params.messageId, params.id, user.user_id]);
      if (!row) fail(404, "没有录音");
      return { ticket: await issueRecordingTicket(user.user_id, params.messageId, s) };
    },
  },
  {
    method: "GET", path: "/meeting-recordings", auth: "none", tag: "bots", summary: "用播放票据取回会议录音", tx: false,
    query: z.object({ ticket: z.string().min(20).max(4000) }),
    handler: async ({ db, s, query, reply }) => {
      const claims = await readRecordingTicket(query.ticket, s);
      const row = await db.tx((tx) => tx.one("SELECT mime, body FROM meeting_recordings WHERE message_id=$1 AND user_id=$2", [claims.messageId, claims.userId])) ?? fail(404, "没有录音");
      reply.type(String(row.mime)).header("cache-control", "private, max-age=3600").send(row.body);
      return reply;
    },
  },
  {
    method: "POST", path: "/bots/:id/voice/ticket", auth: "actor", tag: "bots", summary: "签发一分钟语音通话票据，桌面端用它连接 /ws/voice",
    body:z.object({client:z.enum(["desktop","android","ios"]).optional()}),
    handler: async ({ tx, s, user, device, params, body }) => {
      const bot = await ownBot(tx, user.user_id, params.id);
      if (isCliRuntime(bot.runtime)) fail(422, "本机 CLI 智能体不支持语音通话");
      return { ticket: await issueVoiceTicket(user.user_id, bot.bot_id, s,{client:device?"desktop":body.client??"legacy",deviceId:device?.device_id,keyVersion:device?.key_version}), expires_in: 60 };
    },
  },
  {
    method: "GET", path: "/bots/:id/tasks/:taskId/conversation", auth: "actor", tag: "bots", summary: "本次委托的双方传话记录",
    query: z.object({ after: z.coerce.number().int().nonnegative().default(0), limit: z.coerce.number().int().min(1).max(100).default(50) }),
    handler: async ({ tx, user, params, query }) => {
      await ownBot(tx, user.user_id, params.id);
      return conversation(tx, user.user_id, params.id, params.taskId, query.after, query.limit);
    },
  },
  {
    method: "GET", path: "/bots/:id/messages", auth: "actor", tag: "bots", summary: "Bot 时间线（按 seq 倒序分页）",
    query: z.object({ before: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }),
    handler: async ({ tx, user, params, query }) => {
      await ownBot(tx, user.user_id, params.id);
      return messagesPage(tx, params.id, query.before, query.limit);
    },
  },
  {
    method: "POST", path: "/bots/:id/messages", auth: "actor", tag: "bots", summary: "给 Bot 发消息；由云端统一处理对话与任务调度",
    body: z.object({ text: z.string().trim().max(100000).default(''), images: imagesSchema.default([]), request_id: z.string().min(8).max(80), client:z.enum(['android','ios','desktop','web']).optional(), source_device_id:uuid.optional(), document_ids:z.array(uuid).max(MAX_MESSAGE_ATTACHMENTS).default([]) }).refine(body => withinAttachmentLimit(body.images.length, body.document_ids.length), ATTACHMENT_LIMIT_HINT).refine(body => body.text.length > 0 || body.images.length > 0 || body.document_ids.length > 0, '请填写消息或选择图片、文档'),
    handler: async ({ db, tx, s, hub, user, device, params, body, after }) => {
      await ownBot(tx,user.user_id,params.id,true);
      if(device && body.source_device_id && body.source_device_id!==device.device_id) fail(422,"来源电脑必须与签名设备一致");
      const messageBot = await tx.get("bots",params.id);
      if (isCliRuntime(messageBot.runtime) && !hub.device(user.user_id,messageBot.cli_device_id)) fail(409,"指定 CLI 电脑已离线，本次操作未执行；请连接该电脑，或选择其他智能体");
      const { run, created } = await postMessage(tx, user.user_id, params.id, body.text, body.request_id, null, body.images, {client:device?"desktop":body.client??"legacy",deviceId:device?.device_id??body.source_device_id});
      const recordedAttachments: MemoryAttachment[] = [];
      if(created){
        for(const id of body.document_ids){
          const file=await readableDocument(tx,user.user_id,params.id,id);
          await tx.rows('INSERT INTO message_artifacts(message_id,artifact_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[run.user_message_id,file.artifact_id]);
          recordedAttachments.push({
            artifact_id: file.artifact_id,
            name: String(file.name),
            mime_type: String(file.mime ?? "application/octet-stream"),
            type: classifyAttachmentType(String(file.mime ?? ""), String(file.name), "document"),
            size: typeof file.size === "number" ? file.size : undefined,
            status: "available",
            source_message_id: run.user_message_id,
          });
        }
        const savedUserMsg = body.images.length ? await tx.get("bot_messages", run.user_message_id) : null;
        for (const img of (savedUserMsg?.images ?? []) as Array<ChatImage & { id: string }>) {
          recordedAttachments.push({
            message_image_id: img.id,
            name: String(img.name || "用户图片"),
            mime_type: String(img.mime_type || "image/png"),
            type: "image",
            status: "available",
            source_message_id: run.user_message_id,
          });
        }
        if (recordedAttachments.length) {
          const day = new Date().toISOString().slice(0, 10);
          const names = recordedAttachments.map((a) => a.name).join("、");
          const snippet = body.text.trim().replace(/\s+/g, " ").slice(0, 180);
          const summary = snippet
            ? `${day} 用户发送了 ${recordedAttachments.length} 个文件/图片（${names}），并提到：${snippet}`
            : `${day} 用户发送了 ${recordedAttachments.length} 个文件/图片（${names}）`;
          await recordFileMemory(tx, params.id, `msg:${run.user_message_id}`, {
            content: summary,
            attachments: recordedAttachments,
            messageId: run.user_message_id,
            runId: run.run_id,
            certainty: "explicit",
          });
        }
      }
      if (created && run.executor === "device") after(() => dispatchDevice(db, s, hub, run.run_id));
      const messages = await tx.rows("SELECT * FROM bot_messages WHERE message_id = ANY($1) ORDER BY seq", [[run.user_message_id, run.assistant_message_id]]);
        const attachments = await messageAttachments(tx, messages.map(m=>m.message_id));
        return { run: runOut(run), messages: messages.map((m) => messageOut({...m,attachments:attachments.get(m.message_id)??[]})) };
    },
  },
  {
    method: 'GET', path: '/bots/:id/messages/:messageId/images/:imageId', auth: 'actor', tag: 'bots', summary: '读取消息图片',
    handler: async ({ tx, user, params }) => {
      await ownBot(tx, user.user_id, params.id);
      const message = await tx.one("SELECT images FROM bot_messages WHERE message_id=$1 AND bot_id=$2 AND visibility='public'", [params.messageId, params.id]);
      const image = message?.images.find((image: ChatImage & { id: string }) => image.id === params.imageId);
      if (!image) fail(404, '图片不存在');
      return image;
    },
  },
  {
    method:"POST",path:"/bots/:id/messages/:messageId/ui-state",auth:"actor",tag:"bots",summary:"保存交互界面状态（版本冲突返回 409）",
    body:z.object({revision:z.number().int().positive(),states:z.array(z.object({surfaceId:z.string().min(1).max(80),data:z.record(z.string(),z.unknown())})).max(4)}),
    handler:async({tx,user,params,body})=>messageOut(await saveUiState(tx,user.user_id,params.id,params.messageId,body.revision,body.states)),
  },
  {
    method:"POST",path:"/bots/:id/messages/:messageId/ui-actions",auth:"actor",tag:"bots",summary:"提交界面操作并启动下一次 Bot 任务",
    body:z.object({source_device_id:uuid.optional(),client:z.enum(["desktop","android","ios","web"]).optional(),revision:z.number().int().positive(),request_id:z.string().uuid(),states:z.array(z.object({surfaceId:z.string().min(1).max(80),data:z.record(z.string(),z.unknown())})).max(4),action:z.object({name:z.string().min(1).max(80),surfaceId:z.string().min(1).max(80),sourceComponentId:z.string().min(1).max(80),sourceDataPath:z.string().startsWith('/').max(2000).optional(),context:z.record(z.string(),z.unknown())})}),
    handler:async({db,tx,s,hub,user,device,params,body,after})=>{
      await ownBot(tx,user.user_id,params.id,true);
      if(device && body.source_device_id && body.source_device_id!==device.device_id) fail(422,"来源电脑必须与签名设备一致");
      const {run,created}=await submitUiAction(tx,user.user_id,params.id,params.messageId,body,null,{client:device?"desktop":body.client??"legacy",deviceId:device?.device_id??body.source_device_id});
      if(created&&run.executor==='device')after(()=>dispatchDevice(db,s,hub,run.run_id));
      const messages=await tx.rows("SELECT * FROM bot_messages WHERE message_id=ANY($1) ORDER BY seq",[[run.user_message_id,run.assistant_message_id]]);
      return {run:runOut(run),messages:messages.map(m=>messageOut(m))};
    },
  },
  {
    method: "POST", path: "/runs/:id/cancel", auth: "actor", tag: "bots", summary: "停止运行",
    handler: async ({ tx, hub, user, params, after }) => {
      const { run, notify } = await cancelRun(tx, hub, user.user_id, params.id);
      if (notify) after(() => notify.send({ type: "cancel", run_id: run.run_id }));
      return runOut(await tx.get("bot_runs", run.run_id));
    },
  },
  {
    method: "POST", path: "/approvals/:id", auth: "actor", tag: "bots", summary: "批准或拒绝 Bot 访问资料库以外的路径",
    body: z.object({ decision: z.enum(["approve", "approve_always", "reject"]) }).strict(),
    handler: async ({ tx, hub, user, params, body, after }) => {
      const { approval, send } = await decideApproval(tx, hub, user.user_id, params.id, body.decision);
      if (send) after(send);
      return approval;
    },
  },
  {
    method: "GET", path: "/bots/:id/files", auth: "actor", tag: "files", summary: "列出电脑上的 Bot 资料库目录（电脑离线时 503）",
    query: libraryPath, tx: false, handler: (ctx) => deviceFiles(ctx, "list"),
  },
  {
    method: "GET", path: "/bots/:id/files/content", auth: "actor", tag: "files", summary: "读取电脑上的资料库文件（文本或小图片）",
    query: libraryPath, tx: false, handler: (ctx) => deviceFiles(ctx, "read"),
  },
  {
    method: "GET", path: "/llm/v1/models", auth: "llm", tag: "llm", summary: "模型代理：可用模型",
    handler: async ({ tx }) => ({
      object: "list",
      data: (await tx.rows("SELECT model_id, name FROM models WHERE enabled ORDER BY created_at")).map((m) => ({ id: m.model_id, object: "model", owned_by: "pi-bot", name: m.name })),
    }),
  },
  {
    method: "POST", path: "/llm/v1/systemone", auth: "llm", tag: "llm", summary: "决策代理：把 System One 请求转到已配置的 SaaS JEV",
    body: z.object({
      state: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]),
      questions: z.record(z.string(), z.unknown()),
    }).strict(),
    tx: false,
    handler: async ({ db, s, body, reply }) => {
      const config = await db.tx((tx) => jevCredentials(tx, s)) ?? fail(404, "尚未配置 JEV");
      const abort = new AbortController();
      const onClose = () => abort.abort();
      reply.raw.once("close", onClose);
      try { return await proxySystemOne(config, body, abort.signal); }
      finally { reply.raw.off("close", onClose); }
    },
  },
  {
    method: "POST", path: "/llm/v1/responses", auth: "llm", tag: "llm", summary: "模型代理：Responses API，model 填 Pi Bot 模型 ID",
    body: z.object({
      model: z.string().optional(),
      input: z.union([z.string(), z.array(z.unknown())]),
      max_output_tokens: z.number().int().positive().optional(),
      stream: z.boolean().optional(),
    }).passthrough(),
    tx: false,
    handler: async ({ db, s, llm, body, reply,req }) => {
      const model = await db.tx((tx) => findModel(tx, body.model));
      let correlation: {run:Row;generationId?:string;parentTool?:string}|undefined;
      if(req.headers['x-pibot-run-id']){
        const fields=z.object({runId:uuid,generationId:uuid,parentTool:z.string().max(200).optional()}).safeParse({runId:req.headers['x-pibot-run-id'],generationId:req.headers['x-pibot-generation-id'],parentTool:req.headers['x-pibot-parent-tool-id']});
        if(!fields.success)fail(422,'运行关联头无效');
        const {runId,generationId,parentTool}=fields.data!;
        const run=await db.tx(tx=>callerRun(tx,llm!.sub,llm!,runId));
        correlation={run,generationId,parentTool};
      }
      const abort = new AbortController();
      const onClose = () => abort.abort();
      reply.raw.once("close", onClose);
      try { await proxyResponses(db, s, llm!, model, body, reply, abort.signal,correlation); }
      finally { reply.raw.off("close", onClose); }
      return reply;
    },
  },
  {
    method: "GET", path: "/admin/api/overview", auth: "admin", tag: "admin", summary: "概览",
    handler: async ({ tx, hub }) => {
      const users = await tx.rows("SELECT user_id FROM users WHERE NOT disabled");
      const [counts] = await tx.rows(`SELECT
        (SELECT count(*) FROM users) AS users,
        (SELECT count(*) FROM bots WHERE archived_at IS NULL) AS bots,
        (SELECT count(*) FROM models WHERE enabled) AS models,
        (SELECT count(*) FROM bot_runs WHERE created_at > now() - interval '1 day') AS runs_today,
        (SELECT coalesce(sum(input_tokens+output_tokens),0) FROM usage_logs WHERE created_at > now() - interval '1 day') AS tokens_today`);
      return { ...counts, devices_online: hub.count() };
    },
  },
  {
    method: "GET", path: "/admin/api/users", auth: "admin", tag: "admin", summary: "用户列表",
    handler: async ({ tx, hub }) => {
      const rows = await tx.rows(`SELECT u.*, (SELECT count(*) FROM bots b WHERE b.user_id=u.user_id AND b.archived_at IS NULL) AS bot_count FROM users u ORDER BY u.created_at`);
      return Promise.all(rows.map(async u => ({ ...userOut(u), bot_count: u.bot_count, devices: await deviceList(tx,hub,u.user_id), computer: await computerStatus(tx,hub,u.user_id) })));

    },
  },
  {
    method: "POST", path: "/admin/api/users", auth: "admin", tag: "admin", summary: "创建用户",
    body: z.object({ username, password, display_name: z.string().trim().max(80).default(""), role: z.enum(["admin", "user"]).default("user") }),
    handler: async ({ tx, body }) => {
      if (await tx.one("SELECT 1 FROM users WHERE lower(username)=lower($1)", [body.username])) fail(409, "用户名已存在");
      return userOut(await tx.insert("users", { user_id: randomUUID(), username: body.username, display_name: body.display_name, password_hash: await passwordHash(body.password), role: body.role }));
    },
  },
  {
    method: "PATCH", path: "/admin/api/users/:id", auth: "admin", tag: "admin", summary: "修改用户（重置密码、角色、禁用）",
    body: z.object({ password: password.optional(), display_name: z.string().trim().max(80).optional(), role: z.enum(["admin", "user"]).optional(), disabled: z.boolean().optional() }),
    handler: async ({ tx, hub, user, params, body, after }) => {
      const target = await tx.get("users", params.id, true);
      if (target.user_id === user.user_id && (body.disabled || body.role === "user")) fail(400, "不能禁用自己或取消自己的管理员身份");
      const updated = await tx.update("users", params.id, {
        password_hash: body.password ? await passwordHash(body.password) : undefined,
        display_name: body.display_name, role: body.role, disabled: body.disabled, updated_at: new Date(),
      });
      if (body.disabled) {
        const devices = await tx.rows("SELECT device_id FROM devices WHERE user_id=$1 AND revoked_at IS NULL", [params.id]);
        after(() => devices.forEach(d => hub.kick(d.device_id)));
      }
      return userOut(updated);
    },
  },
  {
    method: "DELETE", path: "/admin/api/users/:id", auth: "admin", tag: "admin", summary: "删除用户及其 Bot 记录",
    handler: async ({ tx, hub, user, params, after }) => {
      if (params.id === user.user_id) fail(400, "不能删除自己");
      const devices = await tx.rows("SELECT device_id FROM devices WHERE user_id=$1 AND revoked_at IS NULL", [params.id]);
      await tx.get("users", params.id, true);
      await tx.rows("DELETE FROM users WHERE user_id=$1", [params.id]);
      after(() => devices.forEach(d => hub.kick(d.device_id)));
      return { ok: true };
    },
  },
  {
    method: "GET", path: "/admin/api/models", auth: "admin", tag: "admin", summary: "模型列表",
    handler: async ({ tx }) => (await tx.rows("SELECT * FROM models ORDER BY created_at")).map(modelOut),
  },
  {
    method: "POST", path: "/admin/api/model-catalog", auth: "admin", tag: "admin", summary: "按服务商密钥拉取可选的对话模型和语音模型", tx: false,
    body: z.object({ provider: z.enum(["xai", "bailian"]), api_key: z.string().min(1).max(8192).optional(), model_id: uuid.optional() }).refine((body) => body.api_key || body.model_id, "需要 API Key"),
    handler: async ({ db, s, body }) => {
      let key = body.api_key?.trim();
      if (!key && body.model_id) {
        const saved = await db.tx((tx) => tx.get("models", body.model_id!, true));
        key = new Vault(s.vaultFile).open(saved!.secret, saved!.model_id);
      }
      if (!key) fail(422, "请先填写 API Key");
      return listCatalog(body.provider, key);
    },
  },
  {
    method: "POST", path: "/admin/api/models", auth: "admin", tag: "admin", summary: "添加模型", body: modelFields,
    handler: async ({ tx, s, body }) => {
      if (body.max_tokens >= body.context_window) fail(422, "输出上限必须小于上下文长度");
      const normalized = normalizeModel(body);
      const id = randomUUID();
      const m = await tx.insert("models", {
        model_id: id, capabilities: body.capabilities ? JSON.stringify(body.capabilities) : undefined, name: body.name, provider: normalized.provider, base_url: normalized.base_url, provider_model: body.provider_model,
        voice_model: normalized.voice_model, provider_search: normalized.provider_search,
        context_window: body.context_window, max_tokens: body.max_tokens, secret: new Vault(s.vaultFile).seal(body.api_key, id),
        enabled: body.enabled, is_default: false,
      });
      if (body.is_default) await setDefault(tx, id);
      await ensureDefault(tx);
      return modelOut(await tx.get("models", m.model_id));
    },
  },
  {
    method: "PATCH", path: "/admin/api/models/:id", auth: "admin", tag: "admin", summary: "修改模型（api_key 留空则保持不变）",
    body: modelFields.partial(),
    handler: async ({ tx, s, params, body }) => {
      const m = await tx.get("models", params.id, true);
      const normalized = normalizeModel(body, m);
      if ((body.max_tokens ?? m!.max_tokens) >= (body.context_window ?? m!.context_window)) fail(422, "输出上限必须小于上下文长度");
      const placed = body.provider !== undefined || body.base_url !== undefined || body.voice_model !== undefined;
      await tx.update("models", params.id, {
        capabilities: body.capabilities ? JSON.stringify(body.capabilities) : undefined, name: body.name, provider: placed ? normalized.provider : undefined, base_url: placed ? normalized.base_url : undefined,
        provider_model: body.provider_model, voice_model: body.voice_model === undefined ? undefined : normalized.voice_model,
        provider_search: body.provider_search !== undefined || placed ? normalized.provider_search : undefined,
        context_window: body.context_window,
        max_tokens: body.max_tokens, enabled: body.enabled, updated_at: new Date(),
        secret: body.api_key ? new Vault(s.vaultFile).seal(body.api_key, params.id) : undefined,
        is_default: body.enabled === false ? false : undefined,
      });
      if (body.is_default) await setDefault(tx, params.id);
      await ensureDefault(tx);
      return modelOut(await tx.get("models", params.id));
    },
  },
  {
    method: "DELETE", path: "/admin/api/models/:id", auth: "admin", tag: "admin", summary: "删除模型（使用它的 Bot 改用默认模型）",
    handler: async ({ tx, params }) => {
      await tx.get("models", params.id, true);
      await tx.rows("DELETE FROM models WHERE model_id=$1", [params.id]);
      await ensureDefault(tx);
      return { ok: true };
    },
  },
  {
    method: "POST", path: "/admin/api/models/:id/test", auth: "admin", tag: "admin", summary: "测试模型连通性", tx: false,
    handler: async ({ db, s, user, params }) => {
      const m = await db.tx((tx) => tx.get("models", params.id, true));
      const started = Date.now();
      try {
        // Reasoning models spend the output budget on thinking before replying.
        // Test with the configured budget, rather than truncating them at 16 tokens.
        const r = await complete(m, new Vault(s.vaultFile).open(m.secret, m.model_id), [{ role: "user", content: "Reply with OK." }], m.max_tokens, MODEL_TEST_TIMEOUT_MS);
        await recordUsage(db, { sub: user.user_id, src: "test" }, m.model_id, r.usage);
        return { ok: true, latency_ms: Date.now() - started, reply: r.text.slice(0, 200) };
      } catch (e) {
        return { ok: false, latency_ms: Date.now() - started, error: e instanceof Error ? e.message : "测试失败" };
      }
    },
  },
  {
    method: "GET", path: "/admin/api/devices", auth: "admin", tag: "admin", summary: "全部电脑设备",
    handler: async ({ tx, hub }) => {
      const rows = await tx.rows("SELECT d.*, u.username FROM devices d JOIN users u USING(user_id) ORDER BY d.revoked_at NULLS FIRST, d.created_at DESC LIMIT 500");
      return rows.map((d) => ({ ...deviceOut(d, !d.revoked_at && !!hub.device(d.user_id,d.device_id)), username: d.username }));
    },
  },
  {
    method: "POST", path: "/admin/api/devices/:id/revoke", auth: "admin", tag: "admin", summary: "吊销设备",
    handler: async ({ tx, db, hub, params, after }) => {
      const d = await tx.update("devices", params.id, { revoked_at: new Date() });
      after(async () => { hub.kick(d.device_id); await failDeviceRuns(db,d.device_id,"执行电脑已解绑",false); });
      return deviceOut(d, false);
    },
  },
  {
    method: "GET", path: "/admin/api/jev", auth: "admin", tag: "admin", summary: "SaaS JEV 配置（不含密钥）",
    handler: async ({ tx, s }) => jevPublic(tx, s),
  },
  {
    method: "PUT", path: "/admin/api/jev", auth: "admin", tag: "admin", summary: "保存 SaaS JEV；密钥留空则保持不变",
    body: jevSaveBody,
    handler: async ({ tx, s, body }) => saveJev(tx, s, body),
  },
  {
    method: "POST", path: "/admin/api/jev/test", auth: "admin", tag: "admin", summary: "测试已保存的 JEV 连接", tx: false,
    handler: async ({ db, s }) => {
      const config = await db.tx((tx) => jevCredentials(tx, s, true)) ?? fail(409, "先保存 JEV 地址和密钥");
      return probeJev(config);
    },
  },
  {
    method: "GET", path: "/admin/api/composio", auth: "admin", tag: "admin", summary: "自建 Composio 连接器配置（不含密钥）",
    handler: async ({ tx }) => composioPublic(tx),
  },
  {
    method: "PUT", path: "/admin/api/composio", auth: "admin", tag: "admin", summary: "保存自建 Composio 连接器；密钥留空则保持不变",
    body: composioSaveBody,
    handler: async ({ tx, s, body }) => saveComposio(tx, s, body),
  },
  {
    method: "POST", path: "/admin/api/composio/test", auth: "admin", tag: "admin", summary: "测试已保存的 Composio 连接", tx: false,
    handler: async ({ db, s }) => {
      const gateway = (await db.tx((tx) => composioGateway(tx, s, false))) ?? fail(409, "先保存连接器地址和密钥");
      return composioResult(gateway.probe());
    },
  },
  {
    method: "GET", path: "/admin/api/meeting-asr", auth: "admin", tag: "admin", summary: "会议识别提供商配置（不含密钥）",
    handler: async ({ tx }) => ({ providers: await listMeetingAsr(tx) }),
  },
  {
    method: "PUT", path: "/admin/api/meeting-asr", auth: "admin", tag: "admin", summary: "保存一个会议识别提供商；密钥留空则保持不变",
    body: z.object({ provider: z.string().trim().min(1).max(40), enabled: z.boolean(), app_id: z.string().trim().max(64), secret_id: z.string().trim().max(128), secret_key: z.string().trim().max(256).optional() }),
    handler: async ({ tx, s, body }) => {
      try { return { providers: await saveMeetingAsr(tx, s, body) }; }
      catch (error) { fail(422, error instanceof Error ? error.message : "配置无效"); }
    },
  },
  {
    method: "GET", path: "/admin/api/memory-embedding", auth: "admin", tag: "admin", summary: "记忆语义检索 Embedding 配置（不含密钥）",
    handler: async ({ tx }) => embeddingConfig(tx),
  },
  {
    method: "PUT", path: "/admin/api/memory-embedding", auth: "admin", tag: "admin", summary: "保存记忆语义检索 Embedding 配置；密钥留空则保持不变",
    body: embeddingConfigBody,
    handler: async ({ tx, s, body }) => saveEmbeddingConfig(tx, s, body),
  },
  {
    method: "POST", path: "/admin/api/memory-embedding/test", auth: "admin", tag: "admin", summary: "测试已保存的 Embedding 服务连通性", tx: false,
    handler: async ({ db, s }) => testEmbeddingConfig(db, s),
  },
  {
    method: "GET", path: "/admin/api/search/usage", auth: "admin", tag: "admin", summary: "Tavily 搜索剩余额度",
    tx: false,
    handler: async ({ webSearch }) => webSearch.usage(),
  },
  {
    method: "GET", path: "/admin/api/usage", auth: "admin", tag: "admin", summary: "用量统计",
    query: z.object({ days: z.coerce.number().int().min(1).max(90).default(7) }),
    handler: async ({ tx, query }) => {
      const since = new Date(Date.now() - query.days * 86400_000);
      const [byUser, byModel, byDay] = await Promise.all([
        tx.rows(`SELECT u.username, l.user_id, count(*) AS calls, sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens
          FROM usage_logs l LEFT JOIN users u USING(user_id) WHERE l.created_at>=$1 GROUP BY 1,2 ORDER BY sum(input_tokens+output_tokens) DESC`, [since]),
        tx.rows(`SELECT m.name, l.model_id, count(*) AS calls, sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens
          FROM usage_logs l LEFT JOIN models m USING(model_id) WHERE l.created_at>=$1 GROUP BY 1,2 ORDER BY sum(input_tokens+output_tokens) DESC`, [since]),
        tx.rows(`SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, source, count(*) AS calls, sum(input_tokens+output_tokens) AS tokens
          FROM usage_logs WHERE created_at>=$1 GROUP BY 1,2 ORDER BY 1`, [since]),
      ]);
      const num = (rows: Row[]) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" && /^\d+$/.test(v) && k !== "day" ? Number(v) : v])));
      return { days: query.days, by_user: num(byUser), by_model: num(byModel), by_day: num(byDay) };
    },
  },
];
