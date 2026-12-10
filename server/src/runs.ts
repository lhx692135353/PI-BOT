import { authorizationLog, approvalScope, rememberAuthorization } from "./authorizations.js";
import { ACTIVE, approvalOut, finishRun, markRunning } from "./bots.js";
import { fail, type Row, type Tx } from "./db.js";
import type { DeviceConnection, Hub } from "./hub.js";

/**
 * Cancel an active cloud run. Queued runs finish immediately; running runs set
 * `cancel_requested = true` so the owning Worker / AgentDispatcher aborts the Cloud Runner.
 */
export async function cancelRun(
  tx: Tx,
  _hub: Hub,
  userId: string,
  runId: string,
): Promise<{ run: Row; notify: DeviceConnection | null }> {
  const run = await tx.one("SELECT * FROM bot_runs WHERE run_id=$1 AND user_id=$2 FOR UPDATE", [runId, userId]);
  if (!run) fail(404, "运行不存在");
  if (!ACTIVE.includes(run!.status)) return { run: run!, notify: null };
  await tx.rows("UPDATE bot_runs SET cancel_requested=true WHERE run_id=$1", [runId]);
  if (run!.status === "queued") {
    await finishRun(tx, runId, "cancelled", null);
    return { run: { ...run!, status: "cancelled" }, notify: null };
  }
  return { run: run!, notify: null };
}

/**
 * Record the user's decision on a pending approval and immediately wake any
 * waiting Cloud NodeGateway call via `hub.resolveApproval`.
 */
export async function decideApproval(
  tx: Tx,
  hub: Hub,
  userId: string,
  approvalId: string,
  decision: "approve" | "approve_always" | "reject",
) {
  const snapshot = await tx.one("SELECT run_id FROM approvals WHERE approval_id=$1 AND user_id=$2", [
    approvalId,
    userId,
  ]);
  if (!snapshot) fail(404, "审批不存在");
  const run = await tx.one("SELECT * FROM bot_runs WHERE run_id=$1 FOR NO KEY UPDATE", [snapshot!.run_id]);
  const a = await tx.one("SELECT * FROM approvals WHERE approval_id=$1 AND user_id=$2 FOR UPDATE", [
    approvalId,
    userId,
  ]);
  if (!a) fail(404, "审批不存在");
  if (a!.status !== "pending" || new Date(a!.expires_at) < new Date()) fail(409, "审批已失效");
  if (!run || run.cancel_requested || !["running", "waiting_approval"].includes(run.status)) {
    return fail(409, "任务已结束，审批已失效");
  }
  if (a!.detail.single_use && decision === "approve_always") fail(422, "单次权限仅适用于本次任务");

  if (a!.kind === "browser_access") {
    if (decision === "approve_always") fail(422, "浏览器访问与登录交接仅适用于本次任务");
    const target = String(a!.detail.operation_target ?? (run.device_id ? `device:${run.device_id}` : run.operation_target));
    for (const origin of a!.detail.handoff ? [] : a!.detail.origins ?? []) {
      await tx.insert("authorization_logs", {
        user_id: userId,
        target,
        operation: "browser",
        resource: origin,
        action: decision === "reject" ? "reject" : "allow_once",
        approval_id: approvalId,
        run_id: run.run_id,
      });
    }
  } else if (decision === "approve_always") {
    await rememberAuthorization(tx, a!);
  } else {
    const scope =
      a!.detail.authorization_scope ??
      (await approvalScope(
        tx,
        run!,
        a!.kind === "desktop_access" ? "screen" : a!.detail.path,
        a!.kind === "desktop_access" ? "desktop" : "legacy",
        a!.kind === "desktop_access" ? "desktop" : "unknown",
        a!.detail.operation_target,
      ));
    await authorizationLog(tx, userId, scope, decision === "reject" ? "reject" : "allow_once", {
      approval_id: approvalId,
      run_id: a!.run_id,
    });
  }

  const status: "approved" | "rejected" = decision !== "reject" ? "approved" : "rejected";
  const updated = await tx.update("approvals", approvalId, {
    status,
    detail: decision === "approve_always" ? { ...a!.detail, remembered: true } : a!.detail,
    decided_at: new Date(),
  });
  const pending = await tx.one("SELECT 1 FROM approvals WHERE run_id=$1 AND status='pending'", [a!.run_id]);
  if (!pending) {
    await markRunning(tx, a!.run_id);
    await tx.rows(
      "UPDATE agent_tasks SET status='running', updated_at=now() WHERE child_run_id=$1 AND status='waiting_approval'",
      [a!.run_id],
    );
  }
  await tx.notify({ user_id: userId, bot_id: a!.bot_id });
  return {
    approval: approvalOut(updated),
    send: () => hub.resolveApproval(approvalId, status),
  };
}
