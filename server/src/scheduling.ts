import { finishRun } from "./bots.js";
import type { Settings } from "./config.js";
import type { Row, Tx } from "./db.js";
import type { Hub } from "./hub.js";
import { RemotePreparationRequired, resolveTaskTarget } from "./targets.js";

export const TASK_CONCURRENCY = 2;

async function deviceCapacity(tx: Tx, run: Row) {
  if (!run.device_id) return true;
  await tx.rows("SELECT pg_advisory_xact_lock(hashtext($1))", ["device-capacity:" + run.device_id]);
  const device = await tx.one(
    "SELECT concurrency_limit FROM devices WHERE device_id=$1 AND user_id=$2 AND revoked_at IS NULL",
    [run.device_id, run.user_id],
  );
  if (!device) return false;
  const { n } = (await tx.one(
    `SELECT count(*) AS n FROM bot_runs WHERE device_id=$1
     AND status IN ('running','waiting_approval') AND waiting_on_task_id IS NULL`,
    [run.device_id],
  ))!;
  return Number(n) < device.concurrency_limit;
}

async function queued(tx: Tx, run: Row, reason: string) {
  const changed = await tx.one(
    "UPDATE bot_runs SET queue_reason=$2 WHERE run_id=$1 AND status='queued' AND queue_reason IS DISTINCT FROM $2 RETURNING run_id",
    [run.run_id, reason],
  );
  if (changed) await tx.notify({ user_id: run.user_id, bot_id: run.bot_id });
  return null;
}

/** Lock the bot before the run: all cloud workers share the same capacity checks. */
export async function claimExecution(
  tx: Tx,
  id: string,
  s: Settings,
  workerId?: string,
  hub?: Hub,
): Promise<Row | null> {
  const candidate = await tx.get("bot_runs", id);
  if (!candidate || candidate.status !== "queued") return null;
  const bot = await tx.one("SELECT * FROM bots WHERE bot_id=$1 FOR NO KEY UPDATE SKIP LOCKED", [candidate.bot_id]);
  if (!bot || bot.archived_at) return null;
  if (
    candidate.execution_policy === "device_only" &&
    (await tx.one(
      "SELECT 1 FROM bot_runs WHERE bot_id=$1 AND lane='task' AND execution_policy='any' AND status='queued' AND NOT cancel_requested",
      [candidate.bot_id],
    ))
  )
    return queued(tx, candidate, "task_priority");

  const run = await tx.one("SELECT * FROM bot_runs WHERE run_id=$1 AND status='queued' FOR NO KEY UPDATE SKIP LOCKED", [
    id,
  ]);
  if (!run || run.cancel_requested || run.executor !== "cloud") return null;

  const { n } = (await tx.one(
    `SELECT count(*) AS n FROM bot_runs
     WHERE bot_id=$1 AND lane=$2 AND status IN ('running','waiting_approval') AND waiting_on_task_id IS NULL`,
    [run.bot_id, run.lane],
  ))!;
  if (n >= (run.lane === "conversation" ? 1 : TASK_CONCURRENCY)) return queued(tx, run, "bot_capacity");

  if (run.lane === "conversation") {
    const first = await tx.one(
      `SELECT run_id FROM bot_runs WHERE bot_id=$1 AND lane='conversation' AND status='queued'
       ORDER BY (origin='report'), created_at, run_id LIMIT 1`,
      [run.bot_id],
    );
    if (first?.run_id !== id) return queued(tx, run, "conversation_order");
  }

  if (workerId) {
    await tx.rows("SELECT pg_advisory_xact_lock(hashtext($1))", [workerId]);
    const { n: used } = (await tx.one(
      `SELECT count(*) AS n FROM bot_runs WHERE worker_id=$1 AND lane=$2
       AND status IN ('running','waiting_approval') AND waiting_on_task_id IS NULL`,
      [workerId, run.lane],
    ))!;
    if (used >= (run.lane === "conversation" ? s.conversationConcurrency : s.workerConcurrency))
      return queued(tx, run, "worker_capacity");
  }

  if (hub && run.lane === "task" && run.routing) {
    try {
      const location = await resolveTaskTarget(tx, s, hub, run.user_id, bot.slug, run.routing);
      const defaultTarget = location.default_target ?? location.operation_target;
      await tx.update("bot_runs", id, {
        executor: "cloud",
        device_id: location.device_id,
        operation_target: location.operation_target,
        default_target: defaultTarget,
      });
      if (run.task_id) {
        await tx.update("agent_tasks", run.task_id, {
          execution: location.execution,
          device_id: location.device_id,
          operation_target: location.operation_target,
          default_target: defaultTarget,
        });
      }
      Object.assign(run, {
        executor: "cloud",
        device_id: location.device_id,
        operation_target: location.operation_target,
        default_target: defaultTarget,
      });
    } catch (error) {
      if (error instanceof RemotePreparationRequired) throw error;
      if (run.execution_policy === "device_only" && run.automation_id) {
        await tx.rows("UPDATE bot_automations SET status='waiting_device' WHERE automation_id=$1 AND status='enabled'", [
          run.automation_id,
        ]);
      }
      await finishRun(
        tx,
        id,
        "failed",
        run.execution_policy === "device_only"
          ? "AUTOMATION_DEVICE_OFFLINE"
          : error instanceof Error
            ? error.message
            : "没有可用执行资源",
      );
      return null;
    }
  } else if (hub && run.execution_policy === "device_only" && run.device_id && !hub.device(run.user_id, run.device_id)) {
    if (run.automation_id) {
      await tx.rows("UPDATE bot_automations SET status='waiting_device' WHERE automation_id=$1 AND status='enabled'", [
        run.automation_id,
      ]);
    }
    await finishRun(tx, id, "failed", "AUTOMATION_DEVICE_OFFLINE");
    return null;
  }

  if (!(await deviceCapacity(tx, run))) return queued(tx, run, "device_capacity");
  if (run.execution_policy === "device_only" && run.automation_id) {
    await tx.rows("UPDATE bot_automations SET status='enabled' WHERE automation_id=$1 AND status='waiting_device'", [
      run.automation_id,
    ]);
  }
  if (run.lane === "task" && run.task_id) {
    await tx.rows("UPDATE agent_tasks SET status='running', updated_at=now() WHERE task_id=$1", [run.task_id]);
  }
  return (await tx.one(
    `UPDATE bot_runs SET status='running', queue_reason=NULL, started_at=coalesce(started_at,now()),
     dispatched_at=coalesce(dispatched_at,clock_timestamp()),
     worker_id=$2, lease_until=$3 WHERE run_id=$1 RETURNING *`,
    [id, workerId ?? null, workerId ? new Date(Date.now() + s.leaseSeconds * 1000) : null],
  ))!;
}

/** A waiting parent resumes only after obtaining a slot, just like a new run. */
export async function resumeExecution(tx: Tx, run: Row, s: Settings): Promise<boolean> {
  if (!run.waiting_on_task_id) return true;
  if (!(await tx.one("SELECT bot_id FROM bots WHERE bot_id=$1 FOR NO KEY UPDATE SKIP LOCKED", [run.bot_id])))
    return false;
  const { n } = (await tx.one(
    `SELECT count(*) AS n FROM bot_runs WHERE bot_id=$1 AND lane='task'
     AND status IN ('running','waiting_approval') AND waiting_on_task_id IS NULL`,
    [run.bot_id],
  ))!;
  if (n >= TASK_CONCURRENCY) return false;
  if (run.worker_id) {
    await tx.rows("SELECT pg_advisory_xact_lock(hashtext($1))", [run.worker_id]);
    const { n: used } = (await tx.one(
      `SELECT count(*) AS n FROM bot_runs WHERE worker_id=$1 AND lane='task'
       AND status IN ('running','waiting_approval') AND waiting_on_task_id IS NULL`,
      [run.worker_id],
    ))!;
    if (used >= s.workerConcurrency) return false;
  }
  if (!(await deviceCapacity(tx, run))) return false;
  await tx.rows("UPDATE bot_runs SET waiting_on_task_id=NULL WHERE run_id=$1", [run.run_id]);
  return true;
}
