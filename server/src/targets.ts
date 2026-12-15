import { createHash } from "node:crypto";
import { z } from "zod";
import type { Settings } from "./config.js";
import { fail, HttpError, type Row, type Tx } from "./db.js";
import { resourceExperience } from "./endpoint-experience.js";
import type { Hub } from "./hub.js";

export const CAPABILITIES = [
  "files",
  "shell",
  "session-shell-v1",
  "browser",
  "desktop",
  "live-desktop-v1",
  "phone",
  "always-on-v1",
  "preflight-v1",
  "vnc",
  "coding-cli:codex",
  "coding-cli:cursor",
  "coding-cli:claude",
  "browser-test",
  "browser-test-task-v1",
  "browser-test-handoff-v1",
  "electron-test-v1",
  "pibot-electron-test-v1",
] as const;

export const resourceSchema = z
  .object({
    target: z
      .string()
      .regex(/^(device|remote):[0-9a-f-]{36}$/)
      .refine((value) => z.string().uuid().safeParse(value.slice(7)).success, "资源机器 ID 无效"),
    path: z.string().min(1).max(2000).optional(),
  })
  .strict();

export const routingFields = {
  resource_key: z.string().min(1).max(2000).optional(),
  decision_reason: z.string().min(1).max(500).optional(),
  execution: z.enum(["auto", "device", "cloud", "remote"]).optional(),
  device_id: z.string().uuid().optional(),
  requirements: z.array(z.enum(CAPABILITIES)).max(12).optional(),
  resources: z.array(resourceSchema).max(20).optional(),
};

export interface Routing {
  resource_key?: string;
  decision_reason?: string;
  execution: "auto" | "device" | "cloud" | "remote";
  device_id?: string;
  preferred_device_id?: string;
  browser_test_origin?: string;
  browser_test_authorization?: "user" | "prompt";
  browser_test_visible?: boolean;
  electron_test?: { app: "pibot" | "electron"; executable?: string; entry?: string };
  pstack_enabled?: boolean;
  coding?: boolean;
  requirements: string[];
  resources: { target: string; path?: string }[];
}

export class RemotePreparationRequired extends HttpError {
  constructor() {
    super(503, "云端执行环境正在准备");
  }
}

export const targetDevice = (target?: string) => (target?.startsWith("device:") ? target.slice(7) : null);

export function browserTestOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
    )
      return url.origin;
  } catch {
    /* Invalid input. */
  }
}

export function browserTestOriginInMessage(text: string, origin: string): boolean {
  for (const [link] of text.matchAll(/\bhttps?:\/\/[^\s<>"'`）。，、；！？]+/gi)) {
    try {
      const url = new URL(link.replace(/[),;!}]+$/, ""));
      if (!url.username && !url.password && url.origin === origin) return true;
    } catch {
      /* Ignore malformed links. */
    }
  }
  return false;
}

export async function browserTestRouting(
  tx: Tx,
  _s: Settings | undefined,
  _hub: Hub,
  userId: string,
  source: Row,
  input: Partial<Routing> & { browser_test_origin: string },
): Promise<Routing> {
  const normalized = browserTestOrigin(input.browser_test_origin);
  if (!normalized) return fail(422, "测试站点只填 HTTP(S) 协议、主机和端口");
  const origin = new URL(normalized);
  if (input.execution === "cloud") fail(422, "浏览器测试需要指定电脑或云端电脑节点");
  const routing = await taskRouting(tx, userId, source, { ...input, execution: input.execution ?? "auto" });
  routing.browser_test_origin = origin.origin;
  if (input.browser_test_visible) routing.browser_test_visible = true;
  const message = source.origin === "user" && source.user_message_id ? await tx.get("bot_messages", source.user_message_id) : null;
  routing.browser_test_authorization =
    message?.role === "user" &&
    message.visibility === "public" &&
    !message.ui_action &&
    browserTestOriginInMessage(String(message.content ?? ""), normalized)
      ? "user"
      : "prompt";
  const requirements = (input.requirements ?? []).filter(
    (capability) => !["browser-test", "browser-test-task-v1", "browser-test-handoff-v1"].includes(capability),
  );
  routing.requirements = [...new Set([...requirements, "browser"])].sort();
  const knownTargets = [...new Set(routing.resources.map((resource) => resource.target))];
  const projectDevice = knownTargets.length === 1 ? targetDevice(knownTargets[0]) : null;
  const pinned = input.device_id ?? projectDevice;
  if (pinned) return { ...routing, execution: "device", device_id: pinned };
  if (input.execution === "remote" || knownTargets.some((t) => t.startsWith("remote:"))) {
    return { ...routing, execution: "remote" };
  }
  return fail(409, "请确认测试所在的电脑节点，再指定 device_id 或 resources.target");
}

export async function electronTestRouting(
  tx: Tx,
  _hub: Hub,
  userId: string,
  source: Row,
  input: Partial<Routing> & { electron_test: NonNullable<Routing["electron_test"]> },
): Promise<Routing> {
  if (input.execution === "cloud" || input.execution === "remote") fail(422, "端侧应用测试需要使用用户电脑");
  const routing = await taskRouting(tx, userId, source, { ...input, execution: "auto" });
  const targets = [...new Set(routing.resources.map((resource) => resource.target))];
  const project = targets.length === 1 ? targetDevice(targets[0]) : null;
  const pinned = input.device_id ?? project;
  if (pinned) {
    return {
      ...routing,
      execution: "device" as const,
      device_id: pinned,
      requirements: [...new Set([...(input.requirements ?? []), "shell"])].sort(),
      electron_test: input.electron_test,
    };
  }
  return fail(409, "请确认应用所在的电脑，再指定 device_id 或 resources.target");
}

export async function taskRouting(tx: Tx, userId: string, source: Row, input: Partial<Routing> = {}): Promise<Routing> {
  let execution = input.execution ?? (input.device_id ? "device" : "auto");
  if (input.device_id && !["auto", "device"].includes(execution)) fail(422, "电脑与云端目标不能同时指定");
  const resources = [...(input.resources ?? [])];
  if (!input.device_id && execution === "auto" && input.resource_key && !resources.length) {
    const target = await resourceExperience(tx, source.bot_id, input.resource_key);
    if (!target) fail(409, "经验资源归属不明确或存在冲突，请询问用户并核查证据");
    if (target === "cloud") execution = "cloud";
    else resources.push({ target: target! });
  }
  const routing: Routing = {
    execution: input.device_id ? "device" : execution,
    decision_reason: input.decision_reason,
    resource_key: input.resource_key,
    device_id: input.device_id,
    requirements: [...new Set(input.requirements ?? [])].sort(),
    resources: resources.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  };
  if (routing.execution === "device" && !routing.device_id) fail(422, "请指定要使用的电脑；来源设备不等于执行目标");
  if (
    routing.device_id &&
    !(await tx.one("SELECT 1 FROM devices WHERE device_id=$1 AND user_id=$2 AND revoked_at IS NULL", [
      routing.device_id,
      userId,
    ]))
  )
    fail(422, "指定电脑不属于当前账号或已解绑");
  for (const resource of routing.resources) {
    const id = resource.target.slice(7),
      device = resource.target.startsWith("device:");
    if (
      !(await tx.one(
        device
          ? "SELECT 1 FROM devices WHERE device_id=$1 AND user_id=$2 AND revoked_at IS NULL"
          : "SELECT 1 FROM remote_environments WHERE environment_id=$1 AND user_id=$2 AND status<>'retired'",
        [id, userId],
      ))
    )
      fail(422, "资源不属于当前账号或已不可用");
  }
  return routing;
}

export const routingKey = (routing: Routing) =>
  "policy:" + createHash("sha256").update(JSON.stringify(routing)).digest("hex");

async function checkSingleDeviceNode(
  tx: Tx,
  s: Settings | undefined,
  hub: Hub,
  userId: string,
  slug: string,
  deviceId: string,
  required: string[],
  paths: string[],
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const conn = hub.device(userId, deviceId);
  if (!conn) {
    return {
      ok: false,
      reason: "电脑已离线，本次操作未执行；请连接该电脑，或由用户选择其他电脑/云端并确认资源可用",
    };
  }
  if (conn.legacyProtocol) {
    return {
      ok: false,
      reason: "电脑已连接，但客户端版本过旧（不支持云端统一节点协议），请升级客户端",
    };
  }
  const missing = required.filter((c) => c !== "always-on-v1" && !conn.capabilities?.includes(c));
  if (missing.length) {
    return {
      ok: false,
      reason: `电脑已连接，但未提供任务所需能力：${missing.join(", ")}；本次操作未执行`,
    };
  }
  if (paths.length) {
    if (!conn.capabilities?.includes("preflight-v1")) {
      return { ok: false, reason: "电脑已连接，但客户端不支持资源检查，请更新该电脑客户端" };
    }
    try {
      const result = (await hub.rpc(userId, "tasks.preflight", { slug, paths }, s?.rpcTimeoutMs ?? 5000, deviceId)) as {
        available?: boolean;
        reason?: string;
      };
      if (result.available !== true) {
        const detail =
          result.reason === "outside_library"
            ? "资源路径在此智能体资料库以外。请保留 resources.target、去掉 resources.path 启动任务，在任务中调用 request_outside_access 申请具体路径权限；获批前不要读取项目"
            : result.reason === "missing"
              ? "资料库或资源路径不存在，请核实路径；不要省略资源检查或换用其他电脑上的同名文件"
              : "路径检查未通过，可能是路径不存在、资料库外访问或文件权限不足；请核实路径和访问权限";
        return { ok: false, reason: "电脑已连接，但任务资源检查未通过：" + detail };
      }
    } catch {
      return {
        ok: false,
        reason:
          hub.device(userId, deviceId) === conn
            ? "电脑资源检查未响应或返回错误，本次操作未执行；请稍后重试"
            : "电脑已离线，本次操作未执行",
      };
    }
  }
  if (!(await tx.one("SELECT 1 FROM devices WHERE device_id=$1 AND user_id=$2 AND revoked_at IS NULL FOR SHARE", [deviceId, userId]))) {
    return { ok: false, reason: "指定电脑已解绑" };
  }
  if (hub.device(userId, deviceId) !== conn) {
    return { ok: false, reason: "指定电脑连接已变化，本次操作未执行，请重试" };
  }
  return { ok: true };
}

/**
 * Resolve target node(s) at task creation / claim time.
 * Under the Unified Cloud Harness, tasks always execute in the Cloud Runner (`executor='cloud'`),
 * and can address one primary node (`default_target` / `operation_target`) or span multiple equipped nodes!
 */
export async function resolveTaskTarget(
  tx: Tx,
  s: Settings | undefined,
  hub: Hub,
  userId: string,
  slug: string,
  routing: Routing,
) {
  const resources = routing.resources ?? [],
    required = routing.requirements ?? [];
  const targets = [...new Set(resources.map((r) => r.target))];

  if (routing.execution === "cloud") {
    if (resources.length || required.length) fail(422, "纯云端处理不能直接绑定机器文件或机器外设要求");
    return { execution: "cloud" as const, device_id: null, operation_target: "cloud", default_target: "cloud" };
  }

  // Multi-node collaboration: validate all referenced targets upfront!
  if (targets.length > 1) {
    for (const t of targets) {
      const tPaths = resources.filter((r) => r.target === t && r.path).map((r) => r.path!);
      if (t.startsWith("device:")) {
        const check = await checkSingleDeviceNode(tx, s, hub, userId, slug, t.slice(7), [], tPaths);
        if (!check.ok) fail(409, `跨机任务中的电脑 (${t}) 不可用：${check.reason}`);
      } else {
        const env = await tx.one("SELECT * FROM remote_environments WHERE environment_id=$1 AND user_id=$2 AND status<>'retired'", [
          t.slice(7),
          userId,
        ]);
        if (!env || env.status !== "ready") throw new RemotePreparationRequired();
        if (tPaths.length && (!env.capabilities?.includes("preflight-v1") || !hub.remotePreflight || !(await hub.remotePreflight(env, slug, tPaths)))) {
          fail(409, `跨机任务中的云端电脑 (${t}) 资源不存在或无法访问`);
        }
      }
    }
    const primary = routing.device_id ? `device:${routing.device_id}` : targets[0];
    return {
      execution: primary.startsWith("remote:") ? ("remote" as const) : ("device" as const),
      device_id: targetDevice(primary),
      operation_target: primary,
      default_target: primary,
    };
  }

  const paths = resources.filter((r) => r.path).map((r) => r.path!);
  if (routing.execution === "auto" && !targets.length) {
    if (!required.length) {
      return { execution: "cloud" as const, device_id: null, operation_target: "cloud", default_target: null };
    }
    fail(409, "执行目标不明确，请询问用户选择电脑或云端环境；不会自动换机");
  }

  const permits = (target: string) => !targets.length || targets.includes(target);
  const rows = await tx.rows(
    "SELECT d.device_id, d.platform FROM devices d WHERE d.user_id=$1 AND d.revoked_at IS NULL ORDER BY d.device_id",
    [userId],
  );
  if (routing.execution === "device" && !rows.some((d) => d.device_id === routing.device_id)) {
    fail(422, "指定电脑不属于当前账号或已解绑");
  }

  const rejected = new Map<string, string>();
  if (routing.execution !== "remote") {
    for (const d of rows) {
      if (routing.execution === "device" && d.device_id !== routing.device_id) continue;
      const target = "device:" + d.device_id;
      if (!permits(target)) continue;
      const check = await checkSingleDeviceNode(tx, s, hub, userId, slug, d.device_id, required, paths);
      if (!check.ok) {
        rejected.set(d.device_id, check.reason);
        continue;
      }
      return { execution: "device" as const, device_id: d.device_id, operation_target: target, default_target: target };
    }
  }

  if (routing.execution === "device") {
    fail(409, rejected.get(routing.device_id!) ?? "指定电脑连接已变化，本次操作未执行，请重试");
  }
  if (targets.some((t) => t.startsWith("device:"))) {
    fail(
      409,
      "文件所在电脑不可用：" +
        (rejected.get(targetDevice(targets[0])!) ?? "电脑连接已变化") +
        "；文件未复制到其他机器",
    );
  }
  if (!s || s.remoteBackend === "none") return fail(422, "没有可用的电脑，云端执行环境未开启");
  const env = await tx.one("SELECT * FROM remote_environments WHERE user_id=$1 AND status<>'retired'", [userId]);
  if (env && !permits("remote:" + env.environment_id)) fail(409, "原文件所在云端环境不可用");
  if (env && env.backend !== s.remoteBackend) fail(409, "原云端执行后端已变化");
  if (!env || env.status !== "ready") throw new RemotePreparationRequired();
  if (!required.filter((c) => c !== "always-on-v1").every((c) => env.capabilities?.includes(c))) {
    fail(422, "云端环境缺少任务所需能力");
  }
  if (
    paths.length &&
    (!env.capabilities?.includes("preflight-v1") || !hub.remotePreflight || !(await hub.remotePreflight(env, slug, paths)))
  ) {
    fail(409, "云端任务资源不存在或无法访问");
  }
  const remoteTarget = "remote:" + env.environment_id;
  return { execution: "remote" as const, device_id: null, operation_target: remoteTarget, default_target: remoteTarget };
}

export async function taskTarget(
  tx: Tx,
  s: Settings | undefined,
  hub: Hub,
  userId: string,
  parent: Row,
  bot: Row,
  choice?: string,
  deviceId?: string,
) {
  return resolveTaskTarget(
    tx,
    s,
    hub,
    userId,
    bot.slug,
    await taskRouting(tx, userId, parent, { execution: choice as Routing["execution"], device_id: deviceId }),
  );
}

export type DevicePresenceSnapshot = Record<string, { online: boolean; capabilities: string[] }>;

export async function targetPrompt(
  tx: Tx,
  s: Settings,
  hub: Hub | undefined,
  userId: string,
  target: string,
  source: string,
  presence?: DevicePresenceSnapshot,
) {
  const devices = await tx.rows(
    "SELECT device_id, label, platform FROM devices WHERE user_id=$1 AND revoked_at IS NULL",
    [userId],
  );
  const list = devices.map((d) => {
    const live = hub ? hub.device(userId, d.device_id) : undefined;
    const snap = presence?.[d.device_id];
    const online = hub ? !!live && !live.legacyProtocol : snap?.online;
    const capabilities = hub ? live?.capabilities : snap?.capabilities;
    return {
      target: `device:${d.device_id}`,
      device_id: d.device_id,
      label: d.label,
      platform: d.platform,
      online: !!online,
      capabilities: capabilities ?? [],
    };
  });
  const remoteEnv =
    s.remoteBackend !== "none"
      ? await tx.one("SELECT environment_id, backend, status, capabilities FROM remote_environments WHERE user_id=$1 AND status<>'retired'", [userId])
      : null;
  const cloudNode =
    s.remoteBackend !== "none"
      ? {
          target: remoteEnv ? `remote:${remoteEnv.environment_id}` : "remote:pending",
          label: "云端电脑",
          platform: "linux",
          backend: s.remoteBackend,
          online: s.remoteBackend === "local" || remoteEnv?.status === "ready",
          capabilities: remoteEnv?.capabilities ?? ["files", "shell"],
        }
      : null;

  return `你运行在云端统一 Agent Harness 中，用户的客户端电脑和云端虚机都是为你配备的外设电脑节点（Computer Nodes）。请求来源 ${source}；本轮默认节点 ${target}。
已配备的用户电脑节点：${JSON.stringify(list)}；云端电脑节点：${JSON.stringify(cloudNode)}。
节点选择与跨机协同规则：
1. 优先级：本轮用户明确指定 > 已知项目/资源归属（经验账本、记忆或对话上下文能唯一确定所在电脑） > 仅有一台在线电脑且任务需要电脑操作 > 纯文字/联网搜索/生图用 cloud > 真正有歧义时再询问。
2. 当项目或资源所在电脑唯一确定时，直接用 execution=device 和 device_id（或 resources: [{ target: "device:<id>" }]）调用 start_task，不要反问“要不要在这台电脑上做”，在开场回复中顺带一句话告知所用电脑即可。
3. 后台任务支持单任务跨多台电脑协同：所有电脑节点工具（list_files / read_file / write_file / edit_file / search_files / file_transfer / command_exec / command_poll / browser / desktop_screenshot / desktop_input / coding_cli / phone_adb / request_outside_access）均支持可选 target 参数（如 "device:<uuid>" 或 "remote:<uuid>"），并可用 file_transfer(direction="node_to_node") 直接在两台电脑间搬运文件。
4. 资料库外目录先用 request_outside_access 申请对应节点的路径权限（read/write/execute），获批后再操作。复杂代码开发若目标电脑具备 coding-cli:codex / cursor / claude 能力，可调用 coding_cli 工具执行。
5. 用户询问电脑是否在线时调用 device_status 实时查询，不从历史失败推断。长耗时命令若返回 status="running" 和 session_id，使用 command_poll 按 offset 续读输出（即使电脑网络短暂闪断重连也可无损恢复）；中断或未知结果先只读核实，禁止盲目重放外部副作用。`;
}
