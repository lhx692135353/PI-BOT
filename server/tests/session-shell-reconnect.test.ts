import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NODE_PROTOCOL_VERSION } from "@pi-bot/runtime-contracts";
import { NodeDaemon } from "../../desktop/packages/service/src/node-daemon.js";
import { Database, type Row } from "../src/db.js";
import { createApp } from "../src/app.js";
import { createBot, insertRun } from "../src/bots.js";
import { settings } from "../src/config.js";
import { Hub } from "../src/hub.js";
import { issueLlmToken } from "../src/security.js";
import { deviceKeys, eventually, resetDatabase, socket, tempDir, TEST_DB, vaultFile } from "./helpers.js";

test("same-node WebSocket reconnect resumes an in-flight command poll without losing offline stdout/stderr", {
  skip: !TEST_DB ? "需要 PI_BOT_TEST_DATABASE_URL" : process.platform === "win32" ? "使用固定 POSIX 测试命令" : false,
  timeout: 30_000,
}, async t => {
  await resetDatabase(TEST_DB!);
  const dir = tempDir();
  const db = new Database(TEST_DB!);
  const hub = new Hub();
  const s = settings({
    PI_BOT_DATABASE_URL: TEST_DB,
    PI_BOT_JWT_SECRET: "j".repeat(40),
    PI_BOT_ADMIN_PASSWORD: "test-password",
    PI_BOT_VAULT_FILE: vaultFile(dir.path),
    PI_BOT_REMOTE_BACKEND: "none",
  });
  const app = await createApp(s, db, hub);
  const libraryRoot = join(dir.path, "libraries");
  let connection: ReturnType<typeof socket> | undefined;
  const daemon = new NodeDaemon({
    dataDir: dir.path,
    libraryRoot,
    send(message) {
      if (connection && connection.ws.readyState === connection.ws.OPEN) connection.send(message);
    },
  });
  t.after(async () => {
    connection?.ws.terminate();
    try { await daemon.shutdown(); }
    finally {
      try { await app.close(); }
      finally { dir.cleanup(); }
    }
  });

  const keys = deviceKeys();
  const deviceId = randomUUID(), userId = randomUUID();
  keys.setId(deviceId);
  const { bot, run } = await db.tx(async tx => {
    await tx.insert("users", { user_id: userId, username: "session-reconnect-owner", role: "user", password_hash: "unused" });
    await tx.insert("devices", { device_id: deviceId, user_id: userId, label: "Test node", platform: "darwin", public_key: keys.publicKey });
    const bot = await createBot(tx, userId, { name: "Session Bot", persona: "" });
    const run = await insertRun(tx, { userId, botId: bot.bot_id, requestId: randomUUID(), text: "固定命令回归", computer: null, lane: "task" });
    return { bot, run: await tx.update("bot_runs", run.run_id, { status: "running" }) };
  });
  const library = join(libraryRoot, bot.slug);
  await mkdir(library, { recursive: true });
  const bearer = await issueLlmToken({ sub: userId, src: "cloud", bot: bot.bot_id }, s);
  const http = await app.listen({ host: "127.0.0.1", port: 0 });
  const connect = async () => {
    const ws = socket(`${http.replace(/^http/, "ws")}/ws/device`, keys.headers("GET", "/ws/device"));
    connection = ws;
    const hello = await ws.next(m => m.type === "hello");
    assert.equal(hello.device_id, deviceId);
    ws.send({ type: "node_hello", protocol: NODE_PROTOCOL_VERSION, platform: "darwin", features: ["shell"] });
    await eventually(() => hub.device(userId, deviceId)?.capabilities?.includes("shell"));
    return ws;
  };
  const action = (name: string, args: Row) => app.inject({
    method: "POST",
    url: "/agent/nodes/action",
    headers: { authorization: `Bearer ${bearer}` },
    payload: { run_id: run.run_id, call_id: randomUUID(), action: name, args: { target: `device:${deviceId}`, ...args } },
  });
  const rpc = (ws: ReturnType<typeof socket>, name: string) => ws.next(m => m.type === "node_rpc" && m.action === name);
  const first = await connect();
  const before = "启动\n";
  const stdout = "断线 stdout\n";
  const stderr = "断线 stderr\n";
  const exec = action("command_exec", {
    command: "printf '启动\\n'; while [ ! -f continue-test ]; do sleep 0.05; done; printf '断线 stdout\\n'; printf '断线 stderr\\n' >&2",
    yield_ms: 100, timeout_seconds: 10,
  });
  await daemon.handleNodeRpc(await rpc(first, "command_exec"));
  const execRes = await exec;
  assert.equal(execRes.statusCode, 200, execRes.body);
  const started = execRes.json();
  assert.equal(started.status, "running");
  // If process startup outlasted yield_ms, obtain the prefix with the real daemon before disconnecting.
  if (started.output !== before) {
    const prefix = action("command_poll", { session_id: started.session_id, offset: started.next_offset, wait_ms: 2000 });
    await daemon.handleNodeRpc(await rpc(first, "command_poll"));
    const prefixRes = await prefix;
    assert.equal(prefixRes.statusCode, 200, prefixRes.body);
    assert.equal(started.output + prefixRes.json().output, before);
    started.next_offset = prefixRes.json().next_offset;
  }
  const offset = Buffer.byteLength(before);
  assert.equal(started.next_offset, offset);

  const pending = action("command_poll", { session_id: started.session_id, offset });
  const interrupted = await rpc(first, "command_poll");
  assert.equal(interrupted.args.offset, offset);
  const offlineReply = daemon.handleNodeRpc(interrupted);
  first.ws.terminate();
  await first.closed;
  await eventually(() => !hub.device(userId, deviceId));
  await writeFile(join(library, "continue-test"), "");
  await offlineReply;
  await eventually(() => daemon.shell.activeCount === 0);

  const replacement = await connect();
  const retry = await rpc(replacement, "command_poll");
  assert.equal(retry.args.session_id, started.session_id);
  assert.equal(retry.args.offset, offset);
  await daemon.handleNodeRpc(retry);
  const pollRes = await pending;
  assert.equal(pollRes.statusCode, 200, pollRes.body);
  const result = pollRes.json();
  assert.equal(result.session_id, started.session_id);
  assert.equal(result.status, "exited");
  assert.equal(result.exit_code, 0);
  assert.equal(result.timed_out, false);
  // The streams use separate pipes; their relative delivery order is not guaranteed.
  assert.deepEqual(result.output.split("\n").filter(Boolean).sort(), [stdout.trimEnd(), stderr.trimEnd()].sort());
  assert.equal(result.next_offset, Buffer.byteLength(before + stdout + stderr));

  const eof = action("command_poll", { session_id: started.session_id, offset: result.next_offset, wait_ms: 0 });
  await daemon.handleNodeRpc(await rpc(replacement, "command_poll"));
  const eofRes = await eof;
  assert.equal(eofRes.statusCode, 200, eofRes.body);
  assert.equal(eofRes.json().output, "");
  assert.equal(eofRes.json().next_offset, result.next_offset);
});
