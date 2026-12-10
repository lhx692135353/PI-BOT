import { CONVERSATION_TIMEOUT_MS } from "@pi-bot/agent";
import { errorInfo, toolDescriptor, type AppError } from "@pi-bot/runtime-contracts";
import { randomUUID } from "node:crypto";
import {
  buildContext,
  finishRun,
  recordTool,
  setContent,
  setProgress,
  type RunContext,
} from "./bots.js";
import { settings, type Settings } from "./config.js";
import { Database, type Row } from "./db.js";
import type { Hub } from "./hub.js";
import { ObservationExporter } from "./langfuse-exporter.js";
import { indexPendingMemoryEmbeddings } from "./memory-embeddings.js";
import { maintainMemory } from "./memory-maintenance.js";
import { migrate } from "./migrate.js";
import { recordObservation } from "./observations.js";
import { recordReply } from "./replies.js";
import { claimExecution } from "./scheduling.js";
import { issueLlmToken } from "./security.js";
import type { DevicePresenceSnapshot } from "./targets.js";
import { recordUi } from "./ui.js";

const RUN_LIMIT_MS = 30 * 60 * 1000;

/**
 * Executes all conversations, tasks and goal checks through the Cloud Runner
 * and keeps each bot's rolling memory summary up to date.
 */
export class Worker {
  readonly id = randomUUID();
  private stopped = false;
  private exporter: ObservationExporter;
  private controllers = new Set<AbortController>();
  private running = new Set<Promise<void>>();
  private compacting?: Promise<unknown>;
  private lastExport = 0;

  constructor(
    readonly db: Database,
    readonly s: Settings,
    readonly hub?: Hub,
  ) {
    db.pushEnabled = !!s.fcmProjectId;
    this.exporter = new ObservationExporter(db, s);
    if (!s.runnerToken || s.runnerToken.length < 32)
      throw new Error("需要配置 PI_BOT_RUNNER_TOKEN（至少 32 字符）");
  }

  stop() {
    this.stopped = true;
    for (const c of this.controllers) c.abort();
  }

  private async fetchDevicePresence(userId: string): Promise<DevicePresenceSnapshot | undefined> {
    if (this.hub) {
      const devices = await this.db.tx((tx) =>
        tx.rows("SELECT device_id FROM devices WHERE user_id=$1 AND revoked_at IS NULL", [userId]),
      );
      const snap: DevicePresenceSnapshot = {};
      for (const d of devices) {
        const conn = this.hub.device(userId, d.device_id);
        snap[d.device_id] = { online: !!conn && !conn.legacyProtocol, capabilities: conn?.capabilities ?? [] };
      }
      return snap;
    }
    if (!this.s.internalUrl) return undefined;
    try {
      const response = await fetch(`${this.s.internalUrl}/internal/users/${userId}/devices/presence`, {
        headers: { Authorization: `Bearer ${this.s.runnerToken}` },
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) return undefined;
      const body = (await response.json()) as { presence?: DevicePresenceSnapshot };
      return body.presence;
    } catch {
      return undefined;
    }
  }

  async claim(): Promise<RunContext | undefined> {
    const claimedRun = await this.db.tx(async (tx) => {
      const stale = await tx.rows(
        "SELECT run_id, origin, assistant_message_id FROM bot_runs WHERE executor='cloud' AND status IN ('running','waiting_approval') AND lease_until < now() FOR UPDATE SKIP LOCKED",
      );
      for (const r of stale) {
        if (r.origin === "voice") {
          await finishRun(tx, r.run_id, "failed", "语音通话已中断", "语音通话已中断");
          await tx.rows("UPDATE bot_messages SET visibility='public' WHERE message_id=$1", [
            r.assistant_message_id,
          ]);
        } else await finishRun(tx, r.run_id, "failed", "云端执行中断，请重新发送");
      }
      const candidates = await tx.rows(
        "SELECT run_id FROM bot_runs WHERE executor='cloud' AND (routing IS NULL OR lane='conversation') AND status='queued' AND NOT cancel_requested ORDER BY (execution_policy='device_only'), (lane='task'), (origin='report'), created_at LIMIT 100",
      );
      let run: Row | null = null;
      for (const candidate of candidates) {
        run = await claimExecution(tx, candidate.run_id, this.s, this.id, this.hub);
        if (run) break;
      }
      if (!run) return;
      await tx.notify({ user_id: run.user_id, bot_id: run.bot_id });
      return run;
    });

    if (claimedRun) {
      const presence = await this.fetchDevicePresence(claimedRun.user_id);
      const direct = await this.db.tx(async (tx) => {
        try {
          return await buildContext(tx, this.s, claimedRun, { hub: this.hub, presence });
        } catch {
          await finishRun(tx, claimedRun.run_id, "failed", "管理员尚未配置可用模型");
          return undefined;
        }
      });
      if (direct) return direct;
    }

    const routed = await this.db.tx((tx) =>
      tx.rows(
        "SELECT run_id, user_id FROM bot_runs WHERE executor='cloud' AND lane='task' AND routing IS NOT NULL AND status='queued' AND NOT cancel_requested ORDER BY (execution_policy='device_only'), created_at LIMIT 100",
      ),
    );
    for (const candidate of routed) {
      if (this.hub || !this.s.internalUrl) {
        const presence = await this.fetchDevicePresence(candidate.user_id);
        const claimed = await this.db.tx(async (tx) => {
          const run = await claimExecution(tx, candidate.run_id, this.s, this.id, this.hub);
          if (!run) return undefined;
          await tx.notify({ user_id: run.user_id, bot_id: run.bot_id });
          try {
            return await buildContext(tx, this.s, run, { hub: this.hub, presence });
          } catch {
            await finishRun(tx, run.run_id, "failed", "管理员尚未配置可用模型");
            return undefined;
          }
        });
        if (claimed) return claimed;
        continue;
      }
      let response: Response;
      try {
        response = await fetch(`${this.s.internalUrl}/internal/runs/${candidate.run_id}/claim`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.s.runnerToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ worker_id: this.id }),
          signal: AbortSignal.timeout(120000),
        });
      } catch {
        break;
      }
      if (!response.ok) {
        console.error(`cloud task claim rejected: HTTP ${response.status}`);
        continue;
      }
      const result = (await response.json()) as { run?: RunContext };
      if (result.run) return result.run;
    }
    return undefined;
  }

  async runOnce() {
    const job = await this.claim();
    if (!job) return false;
    await this.execute(job);
    return true;
  }

  private notifyActivity(tx: import("./db.js").Tx, userId: string, botId: string, runId: string, tool: string | null, mood: string | null, target?: string | null) {
    return tx.rows("SELECT pg_notify('pibot_changes', $1)", [
      JSON.stringify({ activity: true, user_id: userId, bot_id: botId, run_id: runId, tool, mood, target: target ?? null }),
    ]);
  }

  private async execute(job: RunContext) {
    const controller = new AbortController();
    this.controllers.add(controller);
    const owner = await this.db.tx(async (tx) => {
      const r = await tx.get("bot_runs", job.run_id);
      if (r && !job.automation) {
        await this.notifyActivity(tx, r.user_id, r.bot_id, job.run_id, null, "thinking", job.operation_target);
      }
      return r;
    });
    let errorDetails: AppError | undefined;
    let content = "",
      state: "completed" | "failed" | "cancelled" = "failed",
      error: string | null = "模型请求失败，请稍后重试",
      lost = false,
      cancelled = false,
      written = 0,
      beating = false;
    const headers = { Authorization: `Bearer ${this.s.runnerToken}`, "Content-Type": "application/json" };
    const cancelRunner = () =>
      fetch(`${this.s.runnerUrl}/runs/${job.run_id}/cancel`, {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    const ours = (r: Row | undefined) =>
      !!r && ["running", "waiting_approval"].includes(r.status) && r.worker_id === this.id;
    const beat = async () => {
      if (beating) return;
      beating = true;
      try {
        await this.db.tx(async (tx) => {
          const r = await tx.get("bot_runs", job.run_id);
          if (!ours(r)) {
            lost = true;
            return;
          }
          cancelled = r.cancel_requested;
          await tx.rows("UPDATE bot_runs SET lease_until=$2 WHERE run_id=$1", [
            job.run_id,
            new Date(Date.now() + this.s.leaseSeconds * 1000),
          ]);
        });
      } catch {
        lost = true;
      } finally {
        beating = false;
      }
      if (cancelled || lost || this.stopped) {
        await cancelRunner();
        controller.abort();
      }
    };
    const timer = setInterval(() => void beat(), Math.max(1000, Math.min(15000, this.s.leaseSeconds * 250)));
    const deadline = setTimeout(
      () => {
        error =
          job.lane === "conversation"
            ? "对话响应超时，请重新发送"
            : job.automation
              ? "自动轮次超过执行时限"
              : "运行超过 30 分钟，已停止";
        void cancelRunner();
        controller.abort();
      },
      job.deadline_at
        ? Math.max(1, Date.parse(job.deadline_at) - Date.now())
        : job.lane === "conversation"
          ? CONVERSATION_TIMEOUT_MS
          : RUN_LIMIT_MS,
    );
    let sawDone = false;
    try {
      const token = await issueLlmToken(
        { sub: owner.user_id, src: "cloud", bot: job.bot.id },
        this.s,
        Math.ceil(RUN_LIMIT_MS / 1000) + 300,
      );
      const response = await fetch(`${this.s.runnerUrl}/runs`, {
        method: "POST",
        headers,
        body: JSON.stringify({ run: job, base_url: `${this.s.internalUrl}/llm/v1`, token }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) throw new Error("Runner unavailable");
      let buffer = "";
      const decoder = new TextDecoder();
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const e = JSON.parse(buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
          if (e.type === "text") {
            content = e.text;
            if (!content || Date.now() - written >= 40) {
              written = Date.now();
              await this.db.tx(async (tx) => {
                const r = await tx.get("bot_runs", job.run_id);
                if (!ours(r)) return void (lost = true);
                await setContent(tx, r, content);
                if (r.lane === "task") await tx.notify({ user_id: r.user_id, bot_id: r.bot_id });
              });
            }
          } else if (e.type === "observation") {
            const { type, ...observation } = e;
            await this.db
              .tx(async (tx) => {
                const r = await tx.get("bot_runs", job.run_id);
                if (ours(r)) await recordObservation(tx, r, observation, this.s.tracingEnabled);
              })
              .catch(() => {});
          } else if (e.type === "manifest") {
            await this.db.tx(async (tx) => {
              const r = await tx.get("bot_runs", job.run_id);
              if (ours(r))
                await tx.rows("UPDATE bot_runs SET tool_manifest=$2 WHERE run_id=$1", [
                  r.run_id,
                  JSON.stringify(e.tools),
                ]);
            });
          } else if (e.type === "reply") {
            await this.db.tx(async (tx) => {
              const r = await tx.get("bot_runs", job.run_id);
              if (ours(r)) await recordReply(tx, r, e);
            });
          } else if (e.type === "instruction_ack") {
            await this.db.tx((tx) =>
              tx.rows("UPDATE agent_task_instructions SET delivered_at=now() WHERE task_id=$1 AND instruction_id=$2", [
                owner.task_id,
                e.id,
              ]),
            );
          } else if (e.type === "ui") {
            await this.db.tx(async (tx) => {
              const r = await tx.get("bot_runs", job.run_id);
              if (ours(r)) await recordUi(tx, r, e.messages);
            });
          } else if (e.type === "progress") {
            content = "";
            written = 0;
            await this.db.tx(async (tx) => {
              const r = await tx.get("bot_runs", job.run_id);
              if (!ours(r)) return;
              await setProgress(tx, r, e.lines);
              await tx.notify({ user_id: r.user_id, bot_id: r.bot_id });
            });
          } else if (e.type === "tool") {
            await this.db.tx(async (tx) => {
              const r = await tx.get("bot_runs", job.run_id);
              if (!ours(r)) return;
              await recordTool(tx, r, e);
              if (!job.automation) {
                const mood = e.state === "running" ? (toolDescriptor(e.name)?.activity ?? "working") : "thinking";
                await this.notifyActivity(
                  tx,
                  r.user_id,
                  r.bot_id,
                  job.run_id,
                  e.state === "running" ? e.name : null,
                  mood,
                  e.target_id ?? r.operation_target,
                );
              }
              await tx.notify({ user_id: r.user_id, bot_id: r.bot_id });
            });
          } else if (e.type === "done") {
            sawDone = true;
            state = e.state;
            error = e.error ?? null;
            errorDetails = errorInfo(e);
            if (typeof e.text === "string") content = e.text;
          }
        }
      }
      if (!sawDone) throw new Error("Runner stream interrupted");
    } catch {
      if (cancelled) {
        state = "cancelled";
        error = null;
      } else if (this.stopped) error = "云端执行中断，请重新发送";
      state = cancelled ? "cancelled" : "failed";
      await cancelRunner();
    } finally {
      clearInterval(timer);
      clearTimeout(deadline);
      this.controllers.delete(controller);
    }
    if (!lost)
      await this.db.tx(async (tx) => {
        const r = await tx.get("bot_runs", job.run_id);
        if (!ours(r)) return;
        await finishRun(tx, job.run_id, state, error, content, new Date(), errorDetails);
        if (!job.automation) {
          const endMood = state === "completed" ? "celebrate" : state === "failed" ? "error" : null;
          await this.notifyActivity(tx, r.user_id, r.bot_id, job.run_id, null, endMood, r.operation_target);
        }
      });
  }

  async compactOnce(): Promise<boolean> {
    return maintainMemory(this.db, this.s, this.id);
  }

  async runForever() {
    while (!this.stopped) {
      try {
        if (Date.now() - this.lastExport >= 1000) {
          this.lastExport = Date.now();
          void this.exporter.flush();
        }
        {
          const job = await this.claim();
          if (job) {
            const p: Promise<void> = this.execute(job)
              .catch(() => console.error("cloud run failed"))
              .finally(() => this.running.delete(p));
            this.running.add(p);
            continue;
          }
        }
        if (!this.compacting)
          this.compacting = this.compactOnce()
            .then((did) => did || maintainMemory(this.db, this.s, this.id, true))
            .then((did) => did || indexPendingMemoryEmbeddings(this.db, this.s).then((n) => n > 0))
            .catch(() => {})
            .finally(() => {
              this.compacting = undefined;
            });
      } catch {
        console.error("cloud worker cycle failed");
      }
      await new Promise((resolve) => setTimeout(resolve, this.s.pollSeconds * 1000));
    }
    await Promise.all([...this.running, this.compacting]);
    await this.exporter.shutdown();
  }
}

if (process.argv[1]?.endsWith("/worker.ts") || process.argv[1]?.endsWith("/worker.mjs")) {
  const s = settings(),
    db = new Database(s.databaseUrl);
  await migrate(db);
  const worker = new Worker(db, s);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => worker.stop());
  try {
    await worker.runForever();
  } finally {
    await db.close();
  }
}
