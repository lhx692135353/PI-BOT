import { errorInfo, RuntimeError } from "@pi-bot/runtime-contracts";
import { randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import { approvalScope, matchAuthorization, type Access } from "../authorizations.js";
import { recordAutomationEffect } from "../automations.js";
import { approvalOut, markRunning, recordTool } from "../bots.js";
import type { Settings } from "../config.js";
import { fail, HttpError, type Database, type Row, type Tx } from "../db.js";
import { libraryFileId } from "../devices.js";
import { DEFAULT_RECONNECT_GRACE_MS, type Hub } from "../hub.js";
import { enqueueApproval } from "../push.js";
import { ensureEnvironment, ownEnvironment } from "../remote/environments.js";
import type { RemoteService } from "../remote/service.js";
import { receiveFile } from "../remote/web.js";
import { artifactOut } from "../reports.js";

export type NodeTarget = `device:${string}` | `remote:${string}`;

const targetField = z
  .string()
  .regex(/^(device|remote):[0-9a-f-]{36}$/i)
  .optional();
const pathField = z.string().min(1).max(2000);
const uuidField = z.string().uuid();

export const nodeActionArgs: Record<string, z.ZodType> = {
  list_files: z.object({ target: targetField, path: pathField.optional() }),
  search_files: z.object({
    target: targetField,
    pattern: z.string().min(1).max(500),
    path: pathField.optional(),
    glob: z.string().max(200).optional(),
  }),
  read_file: z.object({
    target: targetField,
    path: pathField,
    offset: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(5000).optional(),
  }),
  write_file: z.object({
    target: targetField,
    path: pathField,
    content: z.string().max(2_000_000),
  }),
  edit_file: z.object({
    target: targetField,
    path: pathField,
    old_text: z.string().min(1),
    new_text: z.string(),
    replace_all: z.boolean().optional(),
  }),
  file_transfer: z.object({
    target: targetField,
    direction: z.enum(["node_to_artifact", "artifact_to_node", "node_to_node"]),
    path: pathField,
    artifact_id: uuidField.optional(),
    dest_target: targetField,
    dest_path: pathField.optional(),
  }),
  run_command: z.object({
    target: targetField,
    command: z.string().min(1).max(20000),
    cwd: pathField.optional(),
    yield_ms: z.number().int().min(100).max(120000).optional(),
    timeout_seconds: z.number().int().min(1).max(600).optional(),
  }),
  command_exec: z.object({
    target: targetField,
    command: z.string().min(1).max(20000),
    cwd: pathField.optional(),
    yield_ms: z.number().int().min(100).max(120000).optional(),
    timeout_seconds: z.number().int().min(1).max(600).optional(),
  }),
  command_poll: z.object({
    target: targetField,
    session_id: z.string().min(1).max(120),
    offset: z.number().int().min(0).optional(),
    wait_ms: z.number().int().min(0).max(60000).optional(),
    stdin: z.string().max(20000).optional(),
    kill: z.boolean().optional(),
  }),
  desktop_screenshot: z.object({
    target: targetField,
    display: z.number().int().min(0).max(16).optional(),
  }),
  desktop_input: z.object({
    target: targetField,
    type: z.enum([
      "click",
      "double_click",
      "right_click",
      "move",
      "drag",
      "key",
      "text",
      "scroll",
    ]),
    x: z.number().int().min(0).max(20000).optional(),
    y: z.number().int().min(0).max(20000).optional(),
    x2: z.number().int().min(0).max(20000).optional(),
    y2: z.number().int().min(0).max(20000).optional(),
    button: z.number().int().min(1).max(3).optional(),
    key: z.string().min(1).max(100).optional(),
    text: z.string().max(20000).optional(),
    steps: z.number().int().min(1).max(50).optional(),
    direction: z.enum(["up", "down", "left", "right"]).optional(),
  }),
  desktop_observe: z.object({
    target: targetField,
    display: z.number().int().min(0).max(16).optional(),
    app: z.string().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    force: z.boolean().optional(),
    max_long_side: z.number().int().min(320).max(2560).optional(),
  }),
  desktop_find: z.object({
    target: targetField,
    query: z.string().min(1).max(200),
    role: z.string().min(1).max(80).optional(),
    app: z.string().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(30).optional(),
  }),
  desktop_act: z.object({
    target: targetField,
    action: z
      .enum([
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
      ])
      .optional(),
    utterance: z.string().min(1).max(200).optional(),
    mode: z.enum(["companion", "guide", "background", "drive"]).optional(),
    ref: z.string().min(1).max(32).optional(),
    app: z.string().min(1).max(200).optional(),
    x: z.number().int().min(0).max(20000).optional(),
    y: z.number().int().min(0).max(20000).optional(),
    x2: z.number().int().min(0).max(20000).optional(),
    y2: z.number().int().min(0).max(20000).optional(),
    button: z.number().int().min(1).max(3).optional(),
    key: z.string().min(1).max(100).optional(),
    text: z.string().max(20000).optional(),
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    steps: z.number().int().min(1).max(50).optional(),
    confirmed: z.boolean().optional(),
    target_title: z.string().max(200).optional(),
  }),
  desktop_guide: z.object({
    target: targetField,
    annotations: z
      .array(
        z.object({
          kind: z.enum(["point", "circle", "arrow", "highlight", "clear"]),
          x: z.number().optional(),
          y: z.number().optional(),
          x2: z.number().optional(),
          y2: z.number().optional(),
          width: z.number().optional(),
          height: z.number().optional(),
          radius: z.number().optional(),
          label: z.string().max(120).optional(),
          ttl_ms: z.number().int().min(0).max(30000).optional(),
        }),
      )
      .max(20),
  }),
  desktop_session: z.object({
    target: targetField,
    action: z.enum(["start", "pause", "resume", "stop", "set_mode", "status"]),
    mode: z.enum(["companion", "guide", "background", "drive"]).optional(),
    app: z.string().min(1).max(200).optional(),
    private_mode: z.boolean().optional(),
    reason: z.string().max(200).optional(),
  }),
  browser: z.object({
    target: targetField,
    op: z.enum([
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
    ]),
    url: z.string().url().optional(),
    selector: z.string().max(2000).optional(),
    role: z.string().max(100).optional(),
    name: z.string().max(500).optional(),
    text: z.string().max(20000).optional(),
    key: z.string().max(100).optional(),
    path: pathField.optional(),
    tab: z.number().int().min(0).max(30).optional(),
  }),
  coding_cli: z.object({
    target: targetField,
    engine: z.enum(["codex", "cursor", "claude"]),
    directory: pathField,
    prompt: z.string().min(1).max(32000),
    profile: z.string().max(500).optional(),
    resume_session_id: z.string().max(200).optional(),
    yield_ms: z.number().int().min(500).max(120000).optional(),
    timeout_seconds: z.number().int().min(10).max(1800).optional(),
  }),
  phone_adb: z.object({
    target: targetField,
    command: z.string().min(1).max(4000),
    timeout_seconds: z.number().int().min(1).max(300).optional(),
  }),
  artifact: z.object({ target: targetField, path: pathField }),
  request_outside_access: z.object({
    target: targetField,
    path: pathField,
    reason: z.string().min(1).max(1000),
    access: z.enum(["read", "write", "execute"]).default("read"),
  }),
};

const READONLY_ACTIONS = new Set([
  "list_files",
  "read_file",
  "search_files",
  "desktop_screenshot",
  "desktop_observe",
  "desktop_find",
  "desktop_guide",
  "artifact",
  "validate_approval",
  "preflight",
  "file_read_bytes",
]);

function isReadonlyCall(action: string, args: Record<string, any>) {
  if (READONLY_ACTIONS.has(action)) return true;
  if (action === "desktop_session" && args.action === "status") return true;
  if (action === "command_poll" && !args.stdin && !args.kill) return true;
  if (action === "browser" && ["read", "tabs", "screenshot"].includes(args.op)) return true;
  return false;
}

function isMutatingCall(action: string, args: Record<string, any>) {
  if (action === "request_outside_access") return false;
  return !isReadonlyCall(action, args);
}

const DEVICE_GUI_ACTIONS = new Set([
  "desktop_input",
  "desktop_screenshot",
  "desktop_observe",
  "desktop_find",
  "desktop_act",
  "desktop_guide",
  "desktop_session",
  "browser",
]);

interface DeviceGuiState {
  guiRun?: string;
  takeoverActive: boolean;
  takeoverReason?: string;
  epoch: number;
  seen: Map<string, number>;
  activeGui: Map<string, AbortController>;
}

const FILE_LIMIT_BYTES = 10 * 1024 * 1024;
const GUEST_INLINE_BYTES = 4_000_000;

export class NodeGateway {
  private deviceGui = new Map<string, DeviceGuiState>();
  private runSessions = new Map<string, Set<string>>();

  constructor(
    readonly db: Database,
    readonly s: Settings,
    readonly hub: Hub,
    readonly remote: RemoteService,
    private graceMs = DEFAULT_RECONNECT_GRACE_MS,
  ) {
    hub.onNodeTakeover = (deviceId, active, reason) => {
      this.setDeviceTakeover(deviceId, active, reason);
    };
  }

  private guiState(deviceId: string): DeviceGuiState {
    let state = this.deviceGui.get(deviceId);
    if (!state) {
      state = { takeoverActive: false, epoch: 0, seen: new Map(), activeGui: new Map() };
      this.deviceGui.set(deviceId, state);
    }
    return state;
  }

  setDeviceTakeover(deviceId: string, active: boolean, reason?: string) {
    const state = this.guiState(deviceId);
    state.takeoverActive = active;
    state.takeoverReason = reason;
    state.epoch++;
    if (active) {
      for (const controller of state.activeGui.values()) controller.abort();
      state.activeGui.clear();
    }
  }

  async releaseRun(userId: string, runId: string) {
    await this.remote.releaseRun(runId);
    for (const state of this.deviceGui.values()) {
      if (state.guiRun === runId) {
        state.guiRun = undefined;
        state.seen.delete(runId);
      }
    }
    const targets = this.runSessions.get(runId);
    if (targets) {
      this.runSessions.delete(runId);
      for (const target of targets) {
        if (target.startsWith("device:")) {
          const deviceId = target.slice(7);
          const conn = this.hub.device(userId, deviceId);
          if (conn && !conn.legacyProtocol) {
            void this.hub
              .nodeRpc(
                userId,
                deviceId,
                { action: "release_run", args: { run_id: runId } },
                { timeoutMs: 5000 },
              )
              .catch(() => {});
          }
        }
      }
    }
  }

  /** Resolve a target node (`device:<uuid>` or `remote:<uuid>`) for a run. */
  async resolveTarget(
    tx: Tx,
    userId: string,
    run: Row,
    explicitTarget?: string,
  ): Promise<{ target: NodeTarget; kind: "device" | "remote"; id: string; platform: string; label: string; env?: Row }> {
    const candidate =
      explicitTarget?.toLowerCase() ??
      (typeof run.default_target === "string" && /^(device|remote):[0-9a-f-]{36}$/i.test(run.default_target)
        ? run.default_target.toLowerCase()
        : typeof run.operation_target === "string" && /^(device|remote):[0-9a-f-]{36}$/i.test(run.operation_target)
          ? run.operation_target.toLowerCase()
          : undefined);

    if (candidate) {
      if (candidate.startsWith("device:")) {
        const deviceId = candidate.slice(7);
        const d = await tx.one(
          "SELECT * FROM devices WHERE device_id=$1 AND user_id=$2 AND revoked_at IS NULL",
          [deviceId, userId],
        );
        if (!d) return fail(422, "指定的电脑不属于当前账号或已解绑");
        return {
          target: `device:${d.device_id}`,
          kind: "device",
          id: d.device_id,
          platform: d.platform ?? "darwin",
          label: d.label ?? "用户电脑",
        };
      }
      const envId = candidate.slice(7);
      const env = await ownEnvironment(tx, this.s, userId, envId);
      return {
        target: `remote:${env.environment_id}`,
        kind: "remote",
        id: env.environment_id,
        platform: "linux",
        label: "云端电脑",
        env,
      };
    }

    // Auto-pick when unambiguous: single online device, else configured cloud computer.
    const devices = await tx.rows(
      "SELECT * FROM devices WHERE user_id=$1 AND revoked_at IS NULL ORDER BY created_at, device_id",
      [userId],
    );
    const online = devices.filter((d) => {
      const conn = this.hub.device(userId, d.device_id);
      return (conn && !conn.legacyProtocol) || this.hub.recentlyDisconnected(d.device_id, this.graceMs);
    });
    if (online.length === 1) {
      const d = online[0];
      return {
        target: `device:${d.device_id}`,
        kind: "device",
        id: d.device_id,
        platform: d.platform ?? "darwin",
        label: d.label ?? "用户电脑",
      };
    }
    if (online.length > 1) {
      const choices = online.map((d) => `device:${d.device_id}（${d.label}，${d.platform}）`).join("、");
      fail(409, `当前有多台在线电脑：${choices}。请在工具参数 target 中明确指定要操作的电脑`);
    }
    if (this.s.remoteBackend !== "none") {
      const env = await ensureEnvironment(tx, this.s, userId);
      return {
        target: `remote:${env.environment_id}`,
        kind: "remote",
        id: env.environment_id,
        platform: "linux",
        label: "云端电脑",
        env,
      };
    }
    if (devices.length) {
      const list = devices.map((d) => `device:${d.device_id}（${d.label}，当前离线）`).join("、");
      return fail(503, `当前没有在线的电脑节点（已绑定：${list}），且未启用云端电脑`);
    }
    return fail(422, "当前账号尚未连接任何客户端电脑，也未开启云端电脑");
  }

  private async recordUsedTarget(tx: Tx, run: Row, target: NodeTarget) {
    await tx.rows(
      `UPDATE bot_runs
       SET used_targets = CASE
         WHEN used_targets @> jsonb_build_array($2::text) THEN used_targets
         ELSE used_targets || jsonb_build_array($2::text)
       END
       WHERE run_id = $1`,
      [run.run_id, target],
    );
    if (run.task_id) {
      await tx.rows(
        `UPDATE agent_tasks
         SET used_targets = CASE
           WHEN used_targets @> jsonb_build_array($2::text) THEN used_targets
           ELSE used_targets || jsonb_build_array($2::text)
         END
         WHERE task_id = $1`,
        [run.task_id, target],
      );
    }
  }

  /** Wait for an approval decision via Hub in-memory event with a light DB fallback. */
  private async awaitApproval(runId: string, approval: Row, signal?: AbortSignal): Promise<"approved" | "rejected" | "expired"> {
    const expiresAt = new Date(approval.expires_at);
    const waitAbort = new AbortController();
    const onParentAbort = () => waitAbort.abort();
    if (signal?.aborted) waitAbort.abort();
    else signal?.addEventListener("abort", onParentAbort, { once: true });

    const decision = this.hub.waitApproval(approval.approval_id, expiresAt, waitAbort.signal);
    decision.catch(() => {});
    try {
      // Subscribe before reading the committed row so an early decision cannot be missed.
      const row = await this.db.tx(async (tx) => {
        const current = await tx.get("bot_runs", runId);
        if (!current || current.cancel_requested || !["running", "waiting_approval"].includes(current.status)) {
          throw new Error("任务已取消");
        }
        return tx.get("approvals", approval.approval_id);
      });
      if (waitAbort.signal.aborted) throw new Error("操作已取消");
      const outcome = !row || row.status === "expired" ? "expired"
        : row.status === "approved" || row.status === "rejected" ? row.status
        : await decision;
      await this.db.tx(async (tx) => {
        if (outcome === "expired") {
          await tx.rows("UPDATE approvals SET status='expired' WHERE approval_id=$1 AND status='pending'", [
            approval.approval_id,
          ]);
        }
        const pending = await tx.one("SELECT 1 FROM approvals WHERE run_id=$1 AND status='pending'", [runId]);
        if (!pending) {
          await markRunning(tx, runId);
          await tx.rows(
            "UPDATE agent_tasks SET status='running', updated_at=now() WHERE child_run_id=$1 AND status='waiting_approval'",
            [runId],
          );
        }
      });
      return outcome;
    } finally {
      signal?.removeEventListener("abort", onParentAbort);
      waitAbort.abort();
    }
  }

  /** Dispatch an RPC to a physical device with 15s reconnect grace and operation-idempotency recovery. */
  private async callDevice(
    userId: string,
    deviceId: string,
    operationId: string,
    action: string,
    slug: string,
    args: Row,
    approvedGrants: { path: string; access: "read" | "write" | "execute" }[],
    signal?: AbortSignal,
    timeoutMs = 660_000,
    onProgress?: (event: Row) => void,
  ): Promise<any> {
    if (!this.hub.device(userId, deviceId) && this.hub.recentlyDisconnected(deviceId, this.graceMs)) {
      await this.hub.waitForDevice(userId, deviceId, this.graceMs, signal);
    }
    try {
      return await this.hub.nodeRpc(
        userId,
        deviceId,
        { operation_id: operationId, action, slug, args, approved_grants: approvedGrants },
        { timeoutMs, signal, onProgress },
      );
    } catch (error) {
      const info = errorInfo(error);
      if (signal?.aborted || info?.code !== "transport_closed") throw error;
      const reconnected = await this.hub.waitForDevice(userId, deviceId, this.graceMs, signal);
      if (!reconnected) {
        throw new RuntimeError({
          code: "node_offline",
          scope: "device",
          retryable: true,
          outcome: isReadonlyCall(action, args) ? "not_started" : "unknown",
          message: isReadonlyCall(action, args)
            ? "电脑已离线，读取操作未完成"
            : "电脑连接中断且未在宽限期内恢复，操作结果需要上线后核实，请勿盲目重放",
        });
      }
      if (isReadonlyCall(action, args)) {
        return this.hub.nodeRpc(
          userId,
          deviceId,
          { operation_id: operationId + ":retry", action, slug, args, approved_grants: approvedGrants },
          { timeoutMs, signal, onProgress },
        );
      }
      // Mutating call interrupted by socket blip: query client daemon's in-memory operation table.
      const status = await this.hub
        .nodeRpc(
          userId,
          deviceId,
          {
            operation_id: operationId + ":check",
            action: "operation_status",
            slug,
            args: { target_operation_id: operationId },
          },
          { timeoutMs: 10_000, signal },
        )
        .catch(() => ({ state: "unknown" }));
      if (status?.state === "completed") return status.result;
      if (status?.state === "running") {
        return this.hub.nodeRpc(
          userId,
          deviceId,
          {
            operation_id: operationId + ":wait",
            action: "operation_wait",
            slug,
            args: { target_operation_id: operationId },
          },
          { timeoutMs, signal, onProgress },
        );
      }
      if (status?.state === "failed") {
        throw new RuntimeError({
          code: "internal",
          scope: "device",
          retryable: false,
          outcome: "failed",
          message: typeof status.error === "string" ? status.error : "电脑操作执行失败",
        });
      }
      throw new RuntimeError({
        code: "result_unknown",
        scope: "device",
        retryable: false,
        outcome: "unknown",
        message: "电脑重连后无法确认断线前操作是否已完成（进程可能已重启），请先通过只读工具核实结果",
      });
    }
  }

  /** Dispatch a node operation to either `device:<id>` or `remote:<id>`. */
  private async dispatchRaw(
    resolved: Awaited<ReturnType<NodeGateway["resolveTarget"]>>,
    run: Row,
    slug: string,
    callId: string,
    action: string,
    args: Row,
    approvedGrants: { path: string; access: "read" | "write" | "execute" }[],
    signal?: AbortSignal,
    onProgress?: (event: Row) => void,
  ): Promise<any> {
    const operationKey = `${run.run_id}:${callId}`;
    if (resolved.kind === "remote") {
      const remoteAction = action === "command_exec" ? "run_command" : action;
      if (["command_poll", "coding_cli", "phone_adb"].includes(remoteAction)) {
        fail(422, `云端虚机暂不支持 ${remoteAction} 工具，请在客户端电脑节点执行或使用 command_exec`);
      }
      if (remoteAction === "browser" && args.op === "handoff") {
        fail(422, "云端虚机请通过“打开云端桌面（noVNC）”进行人工接管登录");
      }
      const res = await this.remote.action(
        resolved.env!,
        run,
        slug,
        callId,
        remoteAction,
        args,
        signal,
        approvedGrants.map((g) => g.path),
      );
      if (action === "command_exec") {
        return {
          session_id: callId,
          status: "exited",
          exit_code: res.exit_code ?? 0,
          timed_out: !!res.timed_out,
          output: res.output ?? "",
          next_offset: Buffer.byteLength(String(res.output ?? ""), "utf8"),
        };
      }
      return res;
    }

    // Physical device (`device:<id>`): enforce GUI / takeover lock if GUI action.
    const gui = DEVICE_GUI_ACTIONS.has(action);
    const guiState = gui ? this.guiState(resolved.id) : undefined;
    const localAbort = new AbortController();
    const onParentAbort = () => localAbort.abort();
    if (signal?.aborted) localAbort.abort();
    else signal?.addEventListener("abort", onParentAbort, { once: true });

    if (gui && guiState) {
      if (
        guiState.takeoverActive &&
        (action === "desktop_input" ||
          action === "desktop_act" ||
          (action === "browser" && !isReadonlyCall(action, args)))
      ) {
        throw new RuntimeError({
          code: "desktop_takeover_active",
          scope: "device",
          retryable: true,
          outcome: "not_started",
          message: `用户正在人工接管「${resolved.label}」桌面${guiState.takeoverReason ? `（${guiState.takeoverReason}）` : ""}，界面输入已暂停；请等待用户恢复后再先截图查看`,
        });
      }
      if (guiState.guiRun && guiState.guiRun !== run.run_id) {
        const previous = await this.db.tx((tx) => tx.get("bot_runs", guiState.guiRun!));
        if (previous && ["queued", "running", "waiting_approval"].includes(previous.status)) {
          fail(409, `另一任务正在操作「${resolved.label}」的桌面或浏览器，请稍后重试`);
        }
        guiState.guiRun = undefined;
      }
      const seen = guiState.seen.get(run.run_id);
      if (
        seen !== undefined &&
        seen !== guiState.epoch &&
        !isReadonlyCall(action, args)
      ) {
        fail(409, `人工接管期间「${resolved.label}」界面可能已变化，请先调用 desktop_screenshot 或 browser(op="read"|"screenshot") 查看最新状态后再操作`);
      }
      guiState.guiRun = run.run_id;
      if (!guiState.seen.has(run.run_id)) guiState.seen.set(run.run_id, guiState.epoch);
      guiState.activeGui.set(operationKey, localAbort);
    }

    if (["command_exec", "run_command", "coding_cli"].includes(action)) {
      let set = this.runSessions.get(run.run_id);
      if (!set) this.runSessions.set(run.run_id, (set = new Set()));
      set.add(resolved.target);
    }

    try {
      const result = await this.callDevice(
        run.user_id,
        resolved.id,
        operationKey,
        action,
        slug,
        { ...args, run_id: run.run_id },
        approvedGrants,
        localAbort.signal,
        action === "coding_cli" ? 1_860_000 : 660_000,
        onProgress,
      );
      if (gui && guiState) guiState.seen.set(run.run_id, guiState.epoch);
      return result;
    } finally {
      signal?.removeEventListener("abort", onParentAbort);
      guiState?.activeGui.delete(operationKey);
    }
  }

  /** Ensure desktop Computer Use (`desktop_input`) is approved by the user on physical client devices. */
  private async ensureDesktopApproval(
    run: Row,
    resolved: Awaited<ReturnType<NodeGateway["resolveTarget"]>>,
    signal?: AbortSignal,
  ) {
    if (resolved.kind !== "device") return;
    const saved = await this.db.tx((tx) =>
      matchAuthorization(tx, run, "screen", "desktop", resolved.target),
    );
    if (saved) return;
    const once = await this.db.tx((tx) =>
      tx.one(
        "SELECT 1 FROM approvals WHERE run_id=$1 AND kind='desktop_access' AND status='approved' AND detail->>'operation_target'=$2",
        [run.run_id, resolved.target],
      ),
    );
    if (once) return;
    const approval = await this.db.tx(async (tx) => {
      const scope = await approvalScope(tx, run, "screen", "desktop", "desktop", resolved.target);
      const created = await tx.insert("approvals", {
        approval_id: randomUUID(),
        run_id: run.run_id,
        bot_id: run.bot_id,
        user_id: run.user_id,
        kind: "desktop_access",
        detail: {
          path: `${resolved.label} 桌面键鼠操控`,
          reason: `允许智能体模拟鼠标点击与键盘输入操作「${resolved.label}」桌面（操作期间可随时通过桌面悬浮栏或快捷键 Cmd/Ctrl+Shift+Esc 暂停）`,
          operation_target: resolved.target,
          target_label: resolved.label,
          access: "desktop",
          authorization_scope: scope,
        },
        status: "pending",
        expires_at: new Date(Date.now() + this.s.approvalTtl * 1000),
      });
      await enqueueApproval(tx, created);
      await tx.rows("UPDATE bot_runs SET status='waiting_approval' WHERE run_id=$1 AND status='running'", [run.run_id]);
      if (run.task_id) {
        await tx.rows("UPDATE agent_tasks SET status='waiting_approval', updated_at=now() WHERE task_id=$1", [
          run.task_id,
        ]);
      }
      await tx.notify({ user_id: run.user_id, bot_id: run.bot_id });
      return created;
    });
    const decision = await this.awaitApproval(run.run_id, approval, signal);
    if (decision !== "approved") {
      fail(403, `用户未批准操控「${resolved.label}」的桌面键鼠`);
    }
  }

  /** Collect approved outside-library path grants for a single node call. */
  private async collectApprovedGrants(
    run: Row,
    resolved: Awaited<ReturnType<NodeGateway["resolveTarget"]>>,
    botSlug: string,
    callId: string,
    action: string,
    args: Row,
    signal?: AbortSignal,
  ): Promise<{ path: string; access: "read" | "write" | "execute" }[]> {
    const operation: "read" | "write" | "execute" = [
      "read_file",
      "list_files",
      "search_files",
      "artifact",
      "file_read_bytes",
    ].includes(action)
      ? "read"
      : ["write_file", "edit_file", "file_write_bytes"].includes(action)
        ? "write"
        : "execute";

    const grants = await this.db.tx(async (tx) => {
      const once = await tx.rows(
        `SELECT detail FROM approvals
         WHERE run_id=$1 AND kind='outside_access' AND status='approved'
           AND COALESCE(detail->>'remembered','false') <> 'true'
           AND (detail->>'operation_target' IS NULL OR detail->>'operation_target' = $2)`,
        [run.run_id, resolved.target],
      );
      const list: { path: string; access: "read" | "write" | "execute" }[] = [];
      for (const x of once) {
        const acc = x.detail.access;
        if (!acc || acc === "legacy") {
          list.push({ path: x.detail.path, access: "read" }, { path: x.detail.path, access: "write" }, { path: x.detail.path, access: "execute" });
        } else if (["read", "write", "execute"].includes(acc)) {
          list.push({ path: x.detail.path, access: acc });
        }
      }
      return list;
    });

    const candidatePath =
      action === "coding_cli"
        ? args.directory
        : ["run_command", "command_exec"].includes(action)
          ? args.cwd
          : args.path;
    const isAbs =
      typeof candidatePath === "string" &&
      (resolved.platform === "win32"
        ? win32.isAbsolute(candidatePath) || candidatePath.startsWith("~/") || candidatePath.startsWith("~\\")
        : posix.isAbsolute(candidatePath) || candidatePath.startsWith("~/"));

    if (isAbs) {
      const validated = await this.dispatchRaw(
        resolved,
        run,
        botSlug,
        `${callId}-scope`,
        "validate_approval",
        { path: candidatePath, access: operation },
        [],
        signal,
      ).catch(() => null);
      if (validated?.path) {
        const matched = await this.db.tx((tx) =>
          matchAuthorization(tx, run, validated.path, operation, resolved.target),
        );
        if (matched) {
          grants.push({ path: matched.resource, access: operation });
        }
        if (action === "coding_cli") {
          for (const extra of ["read", "write"] as const) {
            const m = await this.db.tx((tx) =>
              matchAuthorization(tx, run, validated.path, extra, resolved.target),
            );
            if (m) grants.push({ path: m.resource, access: extra });
          }
        }
      }
    }
    return grants;
  }

  /** Read raw bytes of a library-relative file on either `device:<id>` or `remote:<id>` (up to 10 MiB). */
  async readLibraryBytes(
    userId: string,
    botId: string,
    slug: string,
    target: NodeTarget,
    relPath: string,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const clean = posix.normalize(relPath.replace(/\\/g, "/"));
    if (posix.isAbsolute(clean) || clean === "." || clean === ".." || clean.startsWith("../")) {
      fail(422, "仅允许访问 Bot 资料库内的相对路径");
    }
    if (target.startsWith("remote:")) {
      const file = await this.remote.file(userId, botId, target.slice(7), clean, false);
      try {
        const stream = file.sftp.createReadStream(file.path);
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of stream) {
          size += chunk.length;
          if (size > FILE_LIMIT_BYTES) {
            stream.destroy();
            fail(413, "文件超过 10 MiB");
          }
          chunks.push(Buffer.from(chunk));
        }
        return Buffer.concat(chunks);
      } finally {
        file.sftp.end();
      }
    }
    const deviceId = target.slice(7);
    const res = await this.callDevice(
      userId,
      deviceId,
      randomUUID(),
      "file_read_bytes",
      slug,
      { path: clean },
      [],
      signal,
      120_000,
    );
    const bytes = Buffer.from(String(res.base64 ?? ""), "base64");
    if (bytes.length > FILE_LIMIT_BYTES) fail(413, "文件超过 10 MiB");
    return bytes;
  }

  /** Write raw bytes to a library-relative file on either `device:<id>` or `remote:<id>` (up to 10 MiB). */
  async writeLibraryBytes(
    userId: string,
    botId: string,
    slug: string,
    target: NodeTarget,
    relPath: string,
    bytes: Buffer,
    run?: Row,
    signal?: AbortSignal,
  ): Promise<void> {
    if (bytes.length > FILE_LIMIT_BYTES) fail(413, "文件超过 10 MiB");
    const clean = posix.normalize(relPath.replace(/\\/g, "/"));
    if (posix.isAbsolute(clean) || clean === "." || clean === ".." || clean.startsWith("../")) {
      fail(422, "仅允许写入 Bot 资料库内的相对路径");
    }
    if (target.startsWith("remote:")) {
      const envId = target.slice(7);
      const env = await this.db.tx(async (tx) => {
        if (this.s.remoteBackend !== "none") return ownEnvironment(tx, this.s, userId, envId);
        const row = await tx.one(
          "SELECT * FROM remote_environments WHERE environment_id=$1 AND user_id=$2 AND status<>'retired'",
          [envId, userId],
        );
        if (!row) return fail(404, "云端环境不存在");
        return row;
      });
      const small = bytes.length <= GUEST_INLINE_BYTES;
      if (run) {
        await this.remote.action(
          env,
          run,
          slug,
          randomUUID(),
          "upload",
          { path: clean, base64: small ? bytes.toString("base64") : "" },
          signal,
        );
      } else {
        const conn = await this.remote.connect(env);
        await conn.call(
          {
            operation_id: randomUUID(),
            slug,
            action: "upload",
            args: { path: clean, base64: small ? bytes.toString("base64") : "" },
          },
          signal,
        );
      }
      if (!small) {
        const info = await this.remote.file(userId, botId, envId, clean, true);
        try {
          await receiveFile(Readable.from([bytes]), info.sftp, info.path);
        } finally {
          info.sftp.end();
        }
      }
      return;
    }
    const deviceId = target.slice(7);
    await this.callDevice(
      userId,
      deviceId,
      randomUUID(),
      "file_write_bytes",
      slug,
      { path: clean, base64: bytes.toString("base64"), run_id: run?.run_id },
      [],
      signal,
      120_000,
    );
  }

  /** Execute a unified node tool call from the Cloud Agent Harness. */
  async executeAction(
    run: Row,
    callId: string,
    action: string,
    rawArgs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<any> {
    const schema = nodeActionArgs[action];
    if (!schema) fail(422, `未知电脑节点操作：${action}`);
    const parsed = schema.safeParse(rawArgs);
    if (!parsed.success) fail(422, "操作参数无效");
    const fullArgs = parsed.data as Record<string, any>;
    const { target: requestedTarget, ...args } = fullArgs;

    if (run.lane !== "task" || run.cancel_requested) {
      fail(403, "电脑节点操作只能在活动中的后台任务通道执行");
    }
    if (run.automation_readonly && isMutatingCall(action, args)) {
      fail(403, "当前检查轮次只允许只读操作");
    }

    const { resolved, bot } = await this.db.tx(async (tx) => {
      const r = await this.resolveTarget(tx, run.user_id, run, requestedTarget);
      const b = await tx.get("bots", run.bot_id, true);
      await this.recordUsedTarget(tx, run, r.target);
      return { resolved: r, bot: b };
    });

    const old = await this.db.tx((tx) =>
      tx.one("SELECT * FROM node_operations WHERE run_id=$1 AND call_id=$2", [run.run_id, callId]),
    );
    if (old) {
      if (old.status === "completed") return old.result;
      fail(409, "此节点操作已发起但中断，结果未确认，请先用只读工具核实状态，不要直接重放");
    }
    const inserted = await this.db.tx((tx) =>
      tx.one(
        "INSERT INTO node_operations(run_id,call_id,target,action) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING call_id",
        [run.run_id, callId, resolved.target, action],
      ),
    );
    if (!inserted) fail(409, "操作正在执行中");

    try {
      let result: any;

      if (action === "request_outside_access") {
        const validated = await this.dispatchRaw(
          resolved,
          run,
          bot.slug,
          `${callId}-validate`,
          "validate_approval",
          args,
          [],
          signal,
        );
        const canonicalPath = String(validated.path);
        const resourceType = validated.resource_type === "directory" ? "directory" : "file";
        const matched = await this.db.tx((tx) =>
          matchAuthorization(tx, run, canonicalPath, args.access, resolved.target),
        );
        if (matched) {
          result = { approved: true, target: resolved.target, path: canonicalPath, access: args.access, remembered: true };
        } else {
          const approval = await this.db.tx(async (tx) => {
            const scope = await approvalScope(tx, run, canonicalPath, args.access, resourceType, resolved.target);
            const created = await tx.insert("approvals", {
              approval_id: randomUUID(),
              run_id: run.run_id,
              bot_id: run.bot_id,
              user_id: run.user_id,
              kind: "outside_access",
              detail: {
                path: canonicalPath,
                reason: args.reason,
                operation_target: resolved.target,
                target_label: resolved.label,
                access: args.access,
                authorization_scope: scope,
              },
              status: "pending",
              expires_at: new Date(Date.now() + this.s.approvalTtl * 1000),
            });
            await enqueueApproval(tx, created);
            await tx.rows("UPDATE bot_runs SET status='waiting_approval' WHERE run_id=$1", [run.run_id]);
            if (run.task_id) {
              await tx.rows("UPDATE agent_tasks SET status='waiting_approval', updated_at=now() WHERE task_id=$1", [
                run.task_id,
              ]);
            }
            await tx.notify({ user_id: run.user_id, bot_id: run.bot_id });
            return created;
          });
          const outcome = await this.awaitApproval(run.run_id, approval, signal);
          result = {
            approved: outcome === "approved",
            target: resolved.target,
            path: canonicalPath,
            access: args.access,
          };
        }
      } else if (action === "browser" && args.op === "handoff" && resolved.kind === "device") {
        // Open or focus visible browser window on user's desktop, then wait for user login confirmation.
        const prepared = await this.dispatchRaw(
          resolved,
          run,
          bot.slug,
          `${callId}-handoff-open`,
          "browser",
          { ...args, op: "handoff" },
          [],
          signal,
        );
        const origin = typeof prepared?.origin === "string" ? prepared.origin : args.url ?? "浏览器窗口";
        const approval = await this.db.tx(async (tx) => {
          const created = await tx.insert("approvals", {
            approval_id: randomUUID(),
            run_id: run.run_id,
            bot_id: run.bot_id,
            user_id: run.user_id,
            kind: "browser_access",
            detail: {
              path: origin,
              origins: typeof prepared?.origin === "string" ? [prepared.origin] : [],
              access: "browser",
              operation_target: resolved.target,
              target_label: resolved.label,
              handoff: true,
              reason: `请在「${resolved.label}」弹出的浏览器窗口中完成登录或验证，完成后点击批准以继续任务。`,
            },
            status: "pending",
            expires_at: new Date(Date.now() + this.s.approvalTtl * 1000),
          });
          await enqueueApproval(tx, created);
          await tx.rows("UPDATE bot_runs SET status='waiting_approval' WHERE run_id=$1", [run.run_id]);
          if (run.task_id) {
            await tx.rows("UPDATE agent_tasks SET status='waiting_approval', updated_at=now() WHERE task_id=$1", [
              run.task_id,
            ]);
          }
          await tx.notify({ user_id: run.user_id, bot_id: run.bot_id });
          return created;
        });
        const outcome = await this.awaitApproval(run.run_id, approval, signal);
        result = { completed: outcome === "approved", target: resolved.target, origin };
      } else if (action === "file_transfer") {
        result = await this.executeFileTransfer(run, bot, resolved, callId, args, signal);
      } else {
        if (action === "desktop_input" || action === "desktop_act") {
          await this.ensureDesktopApproval(run, resolved, signal);
        }
        const recordEffect =
          (run.execution_policy === "device_only" || run.origin === "automation") && isMutatingCall(action, args);
        if (recordEffect) {
          await this.db.tx((tx) =>
            recordAutomationEffect(tx, run.user_id, { sub: run.user_id, src: "cloud", bot: run.bot_id }, {
              run_id: run.run_id,
              tool_call_id: callId,
              phase: "start",
              tool_name: action,
              summary: JSON.stringify({ target: resolved.target, ...args }).slice(0, 2000),
            }),
          );
        }

        const approvedGrants = await this.collectApprovedGrants(
          run,
          resolved,
          bot.slug,
          callId,
          action,
          args,
          signal,
        );

        const onProgress = (event: Row) => {
          if (typeof event.summary === "string" && event.name) {
            void this.db
              .tx(async (tx) => {
                const current = await tx.get("bot_runs", run.run_id);
                if (!current || !["running", "waiting_approval"].includes(current.status)) return;
                await recordTool(tx, current, {
                  id: String(event.id ?? `${callId}:sub`),
                  name: String(event.name),
                  state: ["running", "completed", "failed"].includes(event.state) ? event.state : "running",
                  summary: String(event.summary).slice(0, 500),
                  target_id: resolved.target,
                });
                await tx.notify({ user_id: current.user_id, bot_id: current.bot_id });
              })
              .catch(() => {});
          }
        };

        result = await this.dispatchRaw(
          resolved,
          run,
          bot.slug,
          callId,
          action,
          args,
          approvedGrants,
          signal,
          onProgress,
        );

        if (recordEffect) {
          const confirmed =
            !["run_command", "command_exec"].includes(action) ||
            (result.status === "exited" && result.exit_code === 0 && !result.timed_out) ||
            (result.exit_code === 0 && !result.timed_out && !result.cancelled);
          await this.db.tx((tx) =>
            recordAutomationEffect(tx, run.user_id, { sub: run.user_id, src: "cloud", bot: run.bot_id }, {
              run_id: run.run_id,
              tool_call_id: callId,
              phase: "end",
              confirmed,
              result: JSON.stringify(result).slice(0, 4000),
            }),
          );
        }

        if (result && typeof result === "object" && result.path && ["artifact", "desktop_screenshot", "browser"].includes(action)) {
          const id = randomUUID();
          await this.db.tx((tx) =>
            tx.insert("remote_artifacts", {
              artifact_id: id,
              user_id: run.user_id,
              bot_id: bot.bot_id,
              environment_id: resolved.kind === "remote" ? resolved.id : null,
              target: resolved.target,
              path: result.path,
              name: posix.basename(String(result.path).replace(/\\/g, "/")),
              mime: result.image?.mime ?? "application/octet-stream",
            }),
          );
          result.artifact = {
            id,
            name: posix.basename(String(result.path).replace(/\\/g, "/")),
            url: `/remote/artifacts/${id}`,
            operation_target: resolved.target,
          };
        }
      }

      const enriched =
        result && typeof result === "object" && !Array.isArray(result)
          ? { target: resolved.target, target_label: resolved.label, ...result }
          : { target: resolved.target, target_label: resolved.label, value: result };

      await this.db.tx((tx) =>
        tx.rows("UPDATE node_operations SET status='completed', result=$3 WHERE run_id=$1 AND call_id=$2", [
          run.run_id,
          callId,
          JSON.stringify(enriched),
        ]),
      );
      return enriched;
    } catch (e) {
      const info = errorInfo(e);
      const outcome = info?.outcome ?? "unknown";
      await this.db
        .tx((tx) =>
          tx.rows("UPDATE node_operations SET status=$3 WHERE run_id=$1 AND call_id=$2 AND status='started'", [
            run.run_id,
            callId,
            outcome === "not_started" ? "failed" : "uncertain",
          ]),
        )
        .catch(() => {});
      if (e instanceof HttpError) throw e;
      if (e instanceof RuntimeError) {
        const status =
          e.info.code === "node_offline"
            ? 503
            : e.info.code === "timeout"
              ? 504
              : e.info.code === "desktop_takeover_active" || e.info.code === "result_unknown"
                ? 409
                : e.info.code === "unsupported"
                  ? 422
                  : 502;
        throw Object.assign(new HttpError(status, e.info.message), { info: e.info });
      }
      fail(502, e instanceof Error ? e.message.slice(0, 400) : "电脑节点操作失败");
    }
  }

  private async executeFileTransfer(
    run: Row,
    bot: Row,
    sourceNode: Awaited<ReturnType<NodeGateway["resolveTarget"]>>,
    callId: string,
    args: Row,
    signal?: AbortSignal,
  ) {
    if (args.direction === "node_to_artifact") {
      const bytes = await this.readLibraryBytes(run.user_id, bot.bot_id, bot.slug, sourceNode.target, args.path, signal);
      const name = posix.basename(String(args.path).replace(/\\/g, "/"));
      const row = await this.db.tx((tx) =>
        tx.insert("report_artifacts", {
          artifact_id: randomUUID(),
          user_id: run.user_id,
          bot_id: bot.bot_id,
          run_id: run.run_id,
          call_id: callId,
          title: name,
          name,
          mime: "application/octet-stream",
          size: bytes.length,
          body: bytes,
          summary: `来自 ${sourceNode.label} 的文件 ${name}`,
        }),
      );
      return { direction: args.direction, size: bytes.length, artifact: artifactOut(row) };
    }

    if (args.direction === "artifact_to_node") {
      if (!args.artifact_id) fail(422, "artifact_to_node 需要提供 artifact_id");
      const file = await this.db.tx((tx) =>
        tx.one(
          `SELECT a.* FROM report_artifacts a WHERE a.artifact_id=$1 AND a.user_id=$2 AND
           (a.bot_id=$3 OR EXISTS(SELECT 1 FROM message_artifacts ma JOIN bot_messages m USING(message_id) WHERE ma.artifact_id=a.artifact_id AND m.bot_id=$3))`,
          [args.artifact_id, run.user_id, bot.bot_id],
        ),
      );
      if (!file) return fail(404, "云端附件不存在或未授权给当前智能体");
      const bytes = Buffer.from(file.body);
      await this.writeLibraryBytes(run.user_id, bot.bot_id, bot.slug, sourceNode.target, args.path, bytes, run, signal);
      return {
        direction: args.direction,
        path: args.path,
        size: bytes.length,
        id: libraryFileId(bot.bot_id, args.path),
      };
    }

    // node_to_node: copy directly from sourceNode to dest_target!
    if (!args.dest_target) fail(422, "node_to_node 需要提供目标电脑 dest_target");
    const destNode = await this.db.tx(async (tx) => {
      const d = await this.resolveTarget(tx, run.user_id, run, args.dest_target);
      await this.recordUsedTarget(tx, run, d.target);
      return d;
    });
    const destPath = args.dest_path ?? args.path;
    const bytes = await this.readLibraryBytes(run.user_id, bot.bot_id, bot.slug, sourceNode.target, args.path, signal);
    await this.writeLibraryBytes(run.user_id, bot.bot_id, bot.slug, destNode.target, destPath, bytes, run, signal);
    return {
      direction: args.direction,
      source_target: sourceNode.target,
      source_path: args.path,
      dest_target: destNode.target,
      dest_label: destNode.label,
      dest_path: destPath,
      size: bytes.length,
    };
  }
}
