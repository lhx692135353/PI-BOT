import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Database } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { createBot } from "../src/bots.js";
import { resourceExperience } from "../src/endpoint-experience.js";
import { resetDatabase, TEST_DB } from "./helpers.js";

const version = "0040-unified-cloud-harness";
const migrations = new URL("../migrations/", import.meta.url);

test("0040 upgrades legacy Cursor/Codex bots without losing conversation history or endpoint evidence", { skip: !TEST_DB }, async () => {
  await resetDatabase(TEST_DB!);
  const db = new Database(TEST_DB!);
  try {
    const previous = (await readdir(migrations)).filter(file => /^\d{4}-.+\.sql$/.test(file) && file < `${version}.sql`).sort();
    // Match the historical runner order for migrations sharing an earlier number.
    previous.splice(previous.indexOf("0017-push.sql"), 1);
    previous.splice(previous.indexOf("0019-task-routing.sql") + 1, 0, "0017-push.sql");
    const userId = randomUUID();
    const finishedAt = new Date("2026-10-27T10:00:00Z");
    const fixtures = await db.tx(async tx => {
      await tx.rows("CREATE TABLE schema_migrations(version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
      for (const file of previous) {
        await tx.rows(await readFile(new URL(file, migrations), "utf8"));
        await tx.insert("schema_migrations", { version: file.slice(0, -4) });
      }
      await tx.insert("users", { user_id: userId, username: "legacy-cli-migration", role: "user", password_hash: "unused" });
      const fixtures = [];
      for (const [runtime, platform, directory, profile] of [
        ["cursor", "darwin", "/Users/test/旧项目", "cursor-local"],
        ["codex", "win32", "C:\\Projects\\旧项目", null],
      ] as const) {
        const deviceId = randomUUID(), runId = randomUUID();
        const userMessageId = randomUUID(), assistantMessageId = randomUUID(), evidenceId = randomUUID();
        const target = `device:${deviceId}`;
        const persona = `${runtime} 原有角色说明`;
        await tx.insert("devices", { device_id: deviceId, user_id: userId, label: runtime, platform, public_key: deviceId });
        const bot = await createBot(tx, userId, { name: runtime, persona });
        await tx.update("bots", bot.bot_id, { runtime, cli_device_id: deviceId, cli_directory: directory, cli_profile: profile });
        await tx.insert("cli_sessions", { session_id: randomUUID(), bot_id: bot.bot_id, device_id: deviceId, engine_session_id: `${runtime}-session`, origin: "user" });
        await tx.insert("bot_runs", {
          run_id: runId, bot_id: bot.bot_id, user_id: userId, request_id: randomUUID(), executor: "device", device_id: deviceId,
          operation_target: target, status: "completed", user_message_id: userMessageId, assistant_message_id: assistantMessageId,
          trace_id: runId, finished_at: finishedAt,
        });
        await tx.insert("bot_messages", { message_id: userMessageId, bot_id: bot.bot_id, run_id: runId, seq: 1, role: "user", content: `${runtime} 历史提问`, status: "completed" });
        await tx.insert("bot_messages", { message_id: assistantMessageId, bot_id: bot.bot_id, run_id: runId, seq: 2, role: "assistant", content: `${runtime} 历史回答`, status: "completed", executor: "device" });
        await tx.insert("endpoint_experiences", { evidence_id: evidenceId, bot_id: bot.bot_id, run_id: runId, target, capability: "files", path: "notes.md", outcome: "observed", evidence: { prior: true } });
        fixtures.push({ runtime, botId: bot.bot_id, persona, target, directory, profile, runId, userMessageId, assistantMessageId, evidenceId });
      }
      const pi = await createBot(tx, userId, { name: "已有 Pi", persona: "原生 Pi 角色说明" });
      return { legacy: fixtures, piId: pi.bot_id };
    });

    await migrate(db);
    await migrate(db);
    await db.tx(async tx => {
      assert.equal((await tx.rows("SELECT version FROM schema_migrations WHERE version=$1", [version])).length, 1);
      assert.equal((await tx.one("SELECT to_regclass('cli_sessions') AS name"))?.name, null);
      assert.deepEqual(await tx.rows("SELECT engine_session_id FROM cli_sessions_archive ORDER BY engine_session_id"), [
        { engine_session_id: "codex-session" }, { engine_session_id: "cursor-session" },
      ]);
      assert.equal((await tx.get("bots", fixtures.piId)).persona, "原生 Pi 角色说明");
      assert.deepEqual(await tx.rows("SELECT evidence_id FROM endpoint_experiences WHERE bot_id=$1", [fixtures.piId]), []);
      for (const f of fixtures.legacy) {
        const bot = await tx.get("bots", f.botId);
        assert.equal(bot.runtime, "pi");
        assert.deepEqual([bot.cli_device_id, bot.cli_directory, bot.cli_profile], [null, null, null]);
        assert.ok(bot.persona.startsWith(f.persona));
        assert.ok(bot.persona.includes(f.target));
        assert.ok(bot.persona.includes(f.directory));
        if (f.profile) assert.ok(bot.persona.includes(f.profile));

        const run = await tx.get("bot_runs", f.runId);
        assert.equal(run.bot_id, f.botId);
        assert.equal(run.status, "completed");
        assert.equal(run.executor, "device");
        assert.deepEqual(run.finished_at, finishedAt);
        assert.equal(run.default_target, f.target);
        assert.deepEqual(run.used_targets, [f.target]);
        assert.equal(await resourceExperience(tx, f.botId, f.directory), f.target);
        assert.deepEqual(await tx.rows("SELECT message_id, role, content, status FROM bot_messages WHERE run_id=$1 ORDER BY seq", [f.runId]), [
          { message_id: f.userMessageId, role: "user", content: `${f.runtime} 历史提问`, status: "completed" },
          { message_id: f.assistantMessageId, role: "assistant", content: `${f.runtime} 历史回答`, status: "completed" },
        ]);
        assert.equal((await tx.one("SELECT evidence_id FROM endpoint_experiences WHERE run_id=$1", [f.runId]))?.evidence_id, f.evidenceId);
        assert.deepEqual(await tx.rows("SELECT run_id, target, capability, path, outcome, evidence FROM endpoint_experiences WHERE bot_id=$1 ORDER BY run_id NULLS LAST", [f.botId]), [
          { run_id: f.runId, target: f.target, capability: "files", path: "notes.md", outcome: "observed", evidence: { prior: true } },
          { run_id: null, target: f.target, capability: "files", path: f.directory, outcome: "observed", evidence: { source: "migration_0040_cli_bot", former_runtime: f.runtime, former_profile: f.profile } },
        ]);
      }
    });
  } finally {
    await db.close();
  }
});
