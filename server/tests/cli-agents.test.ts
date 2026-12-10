import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Database } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { Hub, type DeviceConnection } from "../src/hub.js";
import { settings } from "../src/config.js";
import { createApp } from "../src/app.js";
import { createBot, botInput, insertRun } from "../src/bots.js";
import { issueLlmToken } from "../src/security.js";
import { TEST_DB, resetDatabase, tempDir, vaultFile } from "./helpers.js";

test("botInput only allows unified pi runtime", () => {
  assert.equal(botInput.safeParse({ name: "Pi", runtime: "pi" }).success, true);
  assert.equal(botInput.safeParse({ name: "Codex", runtime: "codex" }).success, false);
  assert.equal(botInput.safeParse({ name: "Cursor", runtime: "cursor" }).success, false);
});

test("0040 migration converts legacy cursor/codex bots to cloud pi bots with endpoint experience and coding_cli works via NodeGateway", { skip: !TEST_DB }, async t => {
  await resetDatabase(TEST_DB!);
  const dir = tempDir();
  const db = new Database(TEST_DB!);
  const folder = new URL("../migrations/", import.meta.url);
  const user = randomUUID();
  const device = randomUUID();
  const codexBot = randomUUID();
  const legacyRun = randomUUID();
  const legacyUserMsg = randomUUID();
  const legacyAsstMsg = randomUUID();

  await db.tx(async tx => {
    await tx.rows("CREATE TABLE schema_migrations(version text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())");
    for (const file of (await readdir(folder)).filter(f => f.endsWith(".sql") && f < "0040").sort()) {
      await tx.rows(await readFile(new URL(file, folder), "utf8"));
      await tx.rows("INSERT INTO schema_migrations(version) VALUES($1)", [file.slice(0, -4)]);
    }
    await tx.insert("users", { user_id: user, username: "cli-migrated", password_hash: "unused", role: "user" });
    await tx.insert("devices", { device_id: device, user_id: user, label: "Dev Workstation", public_key: device, platform: "win32" });
    await tx.insert("models", { model_id: randomUUID(), name: "test", base_url: "https://example.com/v1", provider_model: "test", context_window: 32000, max_tokens: 1000, secret: {}, is_default: true });
    await tx.insert("bots", {
      bot_id: codexBot,
      user_id: user,
      name: "Codex Helper",
      slug: "codex-helper",
      persona: "专注后端重构",
      avatar: {},
      next_seq: 3,
      runtime: "codex",
      cli_device_id: device,
      cli_profile: "work",
      cli_directory: "C:\\src\\app",
    });
    await tx.insert("cli_sessions", {
      session_id: randomUUID(),
      bot_id: codexBot,
      device_id: device,
      engine_session_id: "eng-1",
      title: "历史会话",
      summary: "done",
      last_user_text: "看一下",
      origin: "user",
      status: "open",
    });
    await tx.insert("bot_messages", { message_id: legacyUserMsg, bot_id: codexBot, seq: 1, role: "user", content: "执行中", status: "completed", visibility: "public" });
    await tx.insert("bot_messages", { message_id: legacyAsstMsg, bot_id: codexBot, seq: 2, role: "assistant", content: "", status: "running", visibility: "public" });
    await tx.insert("bot_runs", {
      run_id: legacyRun,
      trace_id: legacyRun,
      user_id: user,
      bot_id: codexBot,
      request_id: "legacy-device-run",
      executor: "device",
      device_id: device,
      status: "running",
      user_message_id: legacyUserMsg,
      assistant_message_id: legacyAsstMsg,
      lane: "task",
      operation_target: `device:${device}`,
    });
  });

  await migrate(db);

  const migratedBot = await db.tx(tx => tx.get("bots", codexBot));
  assert.equal(migratedBot.runtime, "pi");
  assert.match(migratedBot.persona, /默认开发电脑与项目目录/);
  assert.match(migratedBot.persona, /C:\\src\\app/);

  const exp = await db.tx(tx => tx.one("SELECT * FROM endpoint_experiences WHERE bot_id=$1 AND target=$2", [codexBot, `device:${device}`]));
  assert.ok(exp);
  assert.equal(exp.capability, "files");
  assert.equal(exp.path, "C:\\src\\app");
  assert.equal(exp.evidence.former_runtime, "codex");

  const closedRun = await db.tx(tx => tx.get("bot_runs", legacyRun));
  assert.equal(closedRun.status, "failed");
  assert.match(closedRun.error, /系统已升级为云端统一执行架构/);

  const archived = await db.tx(tx => tx.one("SELECT engine_session_id FROM cli_sessions_archive WHERE bot_id=$1", [codexBot]));
  assert.equal(archived?.engine_session_id, "eng-1");

  // Now verify coding_cli tool calls execute on the online device node via NodeGateway.
  const hub = new Hub();
  const s = settings({
    PI_BOT_DATABASE_URL: TEST_DB,
    PI_BOT_JWT_SECRET: "j".repeat(40),
    PI_BOT_ADMIN_PASSWORD: "test-password",
    PI_BOT_RUNNER_TOKEN: "r".repeat(40),
    PI_BOT_VAULT_FILE: vaultFile(dir.path),
    PI_BOT_REMOTE_BACKEND: "none",
  });
  const app = await createApp(s, db, hub);
  t.after(async () => { await app.close(); dir.cleanup(); });

  const conn: DeviceConnection = {
    deviceId: device,
    userId: user,
    capabilities: ["files", "shell", "coding-cli:codex"],
    close() {},
    send(m: any) {
      if (m.type === "node_rpc") {
        if (m.action === "validate_approval") {
          queueMicrotask(() => hub.resolveNodeRpc(device, { id: m.id, ok: true, result: { path: m.args.path, resource_type: "directory" } }));
        } else if (m.action === "coding_cli") {
          queueMicrotask(() => hub.resolveNodeRpc(device, {
            id: m.id,
            ok: true,
            result: {
              engine: m.args.engine,
              session_id: "codex-sess-42",
              summary: `已在 ${m.args.directory} 完成重构`,
              exit_code: 0,
            },
          }));
        }
      }
    },
  };
  hub.attach(conn);

  const taskRun = await db.tx(async tx => {
    const r = await insertRun(tx, { userId: user, botId: codexBot, requestId: randomUUID(), text: "调用本机 Codex", computer: { deviceId: device }, lane: "task" });
    assert.equal(r.executor, "cloud");
    return tx.update("bot_runs", r.run_id, { status: "running" });
  });

  const token = await issueLlmToken({ sub: user, src: "cloud", bot: codexBot }, s);
  const res = await app.inject({
    method: "POST",
    url: "/agent/nodes/action",
    headers: { authorization: `Bearer ${token}` },
    payload: {
      run_id: taskRun.run_id,
      call_id: randomUUID(),
      action: "coding_cli",
      args: {
        target: `device:${device}`,
        engine: "codex",
        directory: "C:\\src\\app",
        prompt: "修复类型错误",
      },
    },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().engine, "codex");
  assert.equal(res.json().session_id, "codex-sess-42");

  const newPi = await db.tx(tx => createBot(tx, user, { name: "Pure Pi", persona: "通用云端智能体" }));
  assert.equal(newPi.runtime, "pi");
});
