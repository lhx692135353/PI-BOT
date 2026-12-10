import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Database, type Row } from "../src/db.js";
import { createApp } from "../src/app.js";
import { settings } from "../src/config.js";
import { Hub, type DeviceConnection } from "../src/hub.js";
import { createBot, insertRun } from "../src/bots.js";
import { issueToken, issueLlmToken } from "../src/security.js";
import { TEST_DB, resetDatabase, tempDir, vaultFile, eventually } from "./helpers.js";

test("NodeGateway supports multi-computer collaboration, reconnect-resilient session recovery, and desktop takeover epoch fencing", { skip: !TEST_DB }, async t => {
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
  t.after(async () => { await app.close(); dir.cleanup(); });

  const user = randomUUID();
  const devA = randomUUID();
  const devB = randomUUID();
  const otherUser = randomUUID();
  const otherDevice = randomUUID();
  const bot = await db.tx(async tx => {
    await tx.insert("users", { user_id: user, username: "multi-node-owner", role: "user", password_hash: "unused" });
    await tx.insert("users", { user_id: otherUser, username: "another-node-owner", role: "user", password_hash: "unused" });
    await tx.insert("devices", { device_id: otherDevice, user_id: otherUser, label: "Other node", platform: "darwin", public_key: otherDevice });
    await tx.insert("devices", { device_id: devA, user_id: user, label: "Studio Mac", platform: "darwin", public_key: devA });
    await tx.insert("devices", { device_id: devB, user_id: user, label: "Office Win", platform: "win32", public_key: devB });
    await tx.insert("models", { model_id: randomUUID(), name: "test", base_url: "https://example.com/v1", provider_model: "test", context_window: 32000, max_tokens: 1000, secret: {}, is_default: true });
    return createBot(tx, user, { name: "MultiNode Bot", persona: "跨电脑协作" });
  });

  const userBearer = await issueToken({ user_id: user, role: "user" }, s);
  const cloudBearer = await issueLlmToken({ sub: user, src: "cloud", bot: bot.bot_id }, s);

  const filesA = new Map<string, Buffer>([["exports/chart.bin", Buffer.from([1, 2, 3, 4, 255])]]);
  const filesB = new Map<string, Buffer>();
  let holdCommandRpc: { id: string; operationId: string } | null = null;
  let execCount = 0;
  let fileReadCount = 0;
  let otherDeviceRpcCount = 0;
  let desktopInputBCount = 0;

  const makeConnA = (): DeviceConnection => ({
    deviceId: devA,
    userId: user,
    capabilities: ["files", "shell", "browser", "desktop"],
    close() {},
    send(m: any) {
      if (m.type !== "node_rpc") return;
      if (m.action === "read_file") {
        queueMicrotask(() => hub.resolveNodeRpc(devA, { id: m.id, ok: true, result: { content: "from-mac" } }));
      } else if (m.action === "file_read_bytes") {
        fileReadCount++;
        const bytes = filesA.get(m.args.path) ?? Buffer.alloc(0);
        queueMicrotask(() => hub.resolveNodeRpc(devA, { id: m.id, ok: true, result: { base64: bytes.toString("base64") } }));
      } else if (m.action === "command_exec") {
        execCount++;
        // Simulate a WebSocket drop mid-execution before replying!
        holdCommandRpc = { id: m.id, operationId: m.operation_id };
      } else if (m.action === "operation_status") {
        // Reconnected daemon reports the cached outcome of the in-flight operation!
        const matched = holdCommandRpc && m.args.target_operation_id === holdCommandRpc.operationId;
        queueMicrotask(() =>
          hub.resolveNodeRpc(devA, {
            id: m.id,
            ok: true,
            result: matched
              ? {
                  state: "completed",
                  result: {
                    session_id: "sess-1",
                    status: "running",
                    output: "step 1\n",
                    next_offset: 7,
                  },
                }
              : { state: "unknown" },
          }),
        );
      } else if (m.action === "command_poll") {
        queueMicrotask(() =>
          hub.resolveNodeRpc(devA, {
            id: m.id,
            ok: true,
            result: {
              session_id: m.args.session_id,
              status: "exited",
              exit_code: 0,
              timed_out: false,
              output: "step 2 done\n",
              start_offset: m.args.offset ?? 0,
              next_offset: 19,
            },
          }),
        );
      } else if (m.action === "desktop_screenshot") {
        queueMicrotask(() =>
          hub.resolveNodeRpc(devA, {
            id: m.id,
            ok: true,
            result: {
              width: 1440,
              height: 900,
              image: { mime: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC" },
            },
          }),
        );
      } else if (m.action === "desktop_input") {
        queueMicrotask(() => hub.resolveNodeRpc(devA, { id: m.id, ok: true, result: { ok: true, type: m.args.type } }));
      }
    },
  });

  const connB: DeviceConnection = {
    deviceId: devB,
    userId: user,
    capabilities: ["files", "shell", "desktop"],
    close() {},
    send(m: any) {
      if (m.type !== "node_rpc") return;
      if (m.action === "desktop_screenshot" || m.action === "desktop_input") {
        if (m.action === "desktop_input") desktopInputBCount++;
        queueMicrotask(() => hub.resolveNodeRpc(devB, { id: m.id, ok: true, result: { ok: true } }));
      } else if (m.action === "write_file") {
        filesB.set(m.args.path, Buffer.from(m.args.content, "utf8"));
        queueMicrotask(() => hub.resolveNodeRpc(devB, { id: m.id, ok: true, result: { written: m.args.path } }));
      } else if (m.action === "file_write_bytes") {
        filesB.set(m.args.path, Buffer.from(m.args.base64, "base64"));
        queueMicrotask(() => hub.resolveNodeRpc(devB, { id: m.id, ok: true, result: { written: m.args.path } }));
      }
    },
  };

  let connA = makeConnA();
  hub.attach(connA);
  hub.attach(connB);
  hub.attach({
    userId: otherUser, deviceId: otherDevice, capabilities: ["files"], close() {},
    send(m) {
      if (m.type !== "node_rpc") return;
      otherDeviceRpcCount++;
      queueMicrotask(() => hub.resolveNodeRpc(otherDevice, { id: m.id, ok: true, result: { ok: true } }));
    },
  });

  const run = await db.tx(async tx => {
    const r = await insertRun(tx, { userId: user, botId: bot.bot_id, requestId: randomUUID(), text: "跨电脑任务", computer: null, lane: "task" });
    return tx.update("bot_runs", r.run_id, { status: "running" });
  });

  const callAction = (action: string, args: Row, callId = randomUUID()) =>
    app.inject({
      method: "POST",
      url: "/agent/nodes/action",
      headers: { authorization: `Bearer ${cloudBearer}` },
      payload: { run_id: run.run_id, call_id: callId, action, args },
    });

  // 1. Ambiguous target when 2 computers are online and run has no default_target -> 409
  const ambiguous = await callAction("read_file", { path: "notes.md" });
  assert.equal(ambiguous.statusCode, 409, ambiguous.body);
  assert.match(ambiguous.json().detail, /多台在线电脑/);

  // Explicit target addressing across device A and device B within the SAME run, plus node_to_node binary transfer!
  const readMac = await callAction("read_file", { target: `device:${devA}`, path: "notes.md" });
  assert.equal(readMac.statusCode, 200, readMac.body);
  assert.equal(readMac.json().content, "from-mac");

  const transfer = await callAction("file_transfer", {
    target: `device:${devA}`,
    direction: "node_to_node",
    path: "exports/chart.bin",
    dest_target: `device:${devB}`,
    dest_path: "imports/chart.bin",
  });
  assert.equal(transfer.statusCode, 200, transfer.body);
  assert.equal(transfer.json().size, 5);
  assert.deepEqual(filesB.get("imports/chart.bin"), Buffer.from([1, 2, 3, 4, 255]));

  const outsideRead = await callAction("read_file", { target: `device:${otherDevice}`, path: "notes.md" });
  assert.equal(outsideRead.statusCode, 422, outsideRead.body);
  const outsideTransfer = await callAction("file_transfer", {
    target: `device:${devA}`,
    direction: "node_to_node",
    path: "exports/chart.bin",
    dest_target: `device:${otherDevice}`,
    dest_path: "imports/chart.bin",
  });
  assert.equal(outsideTransfer.statusCode, 422, outsideTransfer.body);
  assert.equal(otherDeviceRpcCount, 0, "a foreign node must never receive the RPC");
  assert.equal(fileReadCount, 1, "an unauthorized destination must be rejected before reading the source");

  const updatedRun = await db.tx(tx => tx.get("bot_runs", run.run_id));
  assert.deepEqual(new Set(updatedRun.used_targets), new Set([`device:${devA}`, `device:${devB}`]));

  // 2. Sessionized command reconnect grace recovery across /ws/device blip!
  const execPromise = callAction("command_exec", { target: `device:${devA}`, command: "printf 'mock command output'", yield_ms: 500 });
  await eventually(() => holdCommandRpc !== null);
  hub.detach(connA);
  await new Promise(r => setTimeout(r, 60));
  connA = makeConnA();
  hub.attach(connA);

  const execRes = await execPromise;
  assert.equal(execRes.statusCode, 200, execRes.body);
  assert.equal(execCount, 1, "command_exec is recovered via operation_status, never re-executed");
  assert.equal(execRes.json().session_id, "sess-1");
  assert.equal(execRes.json().next_offset, 7);

  const pollRes = await callAction("command_poll", { target: `device:${devA}`, session_id: "sess-1", offset: 7 });
  assert.equal(pollRes.statusCode, 200, pollRes.body);
  assert.equal(pollRes.json().status, "exited");
  assert.equal(pollRes.json().output, "step 2 done\n");

  // 3. Computer Use approval + user takeover active block + post-takeover epoch fencing!
  const shot1 = await callAction("desktop_screenshot", { target: `device:${devA}` });
  assert.equal(shot1.statusCode, 200, shot1.body);

  const firstClick = callAction("desktop_input", { target: `device:${devA}`, type: "click", x: 200, y: 150 });
  const desktopApproval = await eventually(async () => {
    const row = await db.tx(tx =>
      tx.one("SELECT * FROM approvals WHERE run_id=$1 AND kind='desktop_access' AND status='pending'", [run.run_id]),
    );
    return row ?? false;
  });
  const approveRes = await app.inject({
    method: "POST",
    url: `/approvals/${desktopApproval.approval_id}`,
    headers: { authorization: `Bearer ${userBearer}` },
    payload: { decision: "approve_always" },
  });
  assert.equal(approveRes.statusCode, 200, approveRes.body);
  assert.equal((await firstClick).statusCode, 200);

  const shotB = await callAction("desktop_screenshot", { target: `device:${devB}` });
  assert.equal(shotB.statusCode, 200, shotB.body);
  const clickB = callAction("desktop_input", { target: `device:${devB}`, type: "click", x: 200, y: 150 });
  const approvalB = await eventually(async () => {
    const row = await db.tx(tx => tx.one(
      "SELECT * FROM approvals WHERE run_id=$1 AND kind='desktop_access' AND status='pending' AND detail->>'operation_target'=$2",
      [run.run_id, `device:${devB}`],
    ));
    return row ?? false;
  });
  assert.equal(desktopInputBCount, 0, "the saved approval for node A must not authorize input on B");
  const decideB = (bearer: string) => app.inject({
    method: "POST",
    url: `/approvals/${approvalB.approval_id}`,
    headers: { authorization: `Bearer ${bearer}` },
    payload: { decision: "reject" },
  });
  const otherBearer = await issueToken({ user_id: otherUser, role: "user" }, s);
  const unauthorizedDecision = await decideB(otherBearer);
  assert.equal(unauthorizedDecision.statusCode, 404, unauthorizedDecision.body);
  const rejected = await decideB(userBearer);
  assert.equal(rejected.statusCode, 200, rejected.body);
  const clickBRes = await clickB;
  assert.equal(clickBRes.statusCode, 403, clickBRes.body);
  assert.equal(desktopInputBCount, 0, "a denied desktop action must never reach the node");

  // User hits Cmd+Shift+Esc -> node_takeover active=true!
  hub.onNodeTakeover?.(devA, true, "快捷键暂停");
  const duringTakeover = await callAction("desktop_input", { target: `device:${devA}`, type: "click", x: 210, y: 150 });
  assert.equal(duringTakeover.statusCode, 409, duringTakeover.body);
  assert.match(duringTakeover.json().detail, /人工接管/);

  // User resumes -> node_takeover active=false, but epoch increased so blind desktop_input MUST be rejected until a fresh screenshot!
  hub.onNodeTakeover?.(devA, false);
  const blindClick = await callAction("desktop_input", { target: `device:${devA}`, type: "click", x: 210, y: 150 });
  assert.equal(blindClick.statusCode, 409, blindClick.body);
  assert.match(blindClick.json().detail, /desktop_screenshot/);

  const shot2 = await callAction("desktop_screenshot", { target: `device:${devA}` });
  assert.equal(shot2.statusCode, 200, shot2.body);
  const resumedClick = await callAction("desktop_input", { target: `device:${devA}`, type: "click", x: 210, y: 150 });
  assert.equal(resumedClick.statusCode, 200, resumedClick.body);
});
