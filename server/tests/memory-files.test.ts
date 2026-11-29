import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createApp } from "../src/app.js";
import { Database } from "../src/db.js";
import { settings } from "../src/config.js";
import { issueLlmToken } from "../src/security.js";
import { searchTerms, exactLookupTerms, memoryAttachmentSchema, recordFileMemory } from "../src/memory.js";
import { indexPendingMemoryEmbeddings } from "../src/memory-embeddings.js";
import { MEMORY_TOOLS } from "../../packages/agent/src/hermes-memory/extension.js";
import { documentTools } from "../../packages/agent/src/documents/tools.js";
import { TEST_DB, resetDatabase, tempDir, vaultFile, mockProvider } from "./helpers.js";

const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("searchTerms handles Chinese natural queries, filenames and excludes knowledge_search", () => {
  const cn = searchTerms("上次开会那两张照片呢");
  assert.ok(cn.includes("开会"), `expected 开会 in ${JSON.stringify(cn)}`);
  assert.ok(cn.includes("照片"), `expected 照片 in ${JSON.stringify(cn)}`);

  const mixed = searchTerms("帮我找下 Q3_2026.xlsx 预算表");
  assert.ok(mixed.includes("Q3_2026.xlsx"));
  assert.ok(mixed.includes("Q3_2026"));
  assert.ok(mixed.includes("预算"));
  const exact = exactLookupTerms("帮我找下 Q3_2026.xlsx 预算表");
  assert.ok(exact.includes("q3_2026.xlsx"));
  assert.ok(exact.includes("预算表"));

  assert.ok(!MEMORY_TOOLS.includes("knowledge_search"));
  assert.ok(MEMORY_TOOLS.includes("memory_manage"));

  // Conversation lane exposes restricted document_publish (republish existing only) without write/edit/fetch.
  const convTools = documentTools("http://localhost:8000", () => "tok", randomUUID(), false, undefined, true);
  const names = convTools.map((t) => t.name);
  assert.ok(names.includes("document_read"));
  assert.ok(names.includes("file_bytes"));
  assert.ok(names.includes("document_publish"));
  assert.ok(!names.includes("document_write"));
  assert.ok(!names.includes("document_edit"));
  assert.ok(!names.includes("file_fetch"));

  // Attachment schema requires target whenever path is provided.
  assert.throws(() =>
    memoryAttachmentSchema.parse({
      path: "reports/q3.xlsx",
      name: "q3.xlsx",
    }),
  );
  const okPath = memoryAttachmentSchema.parse({
    path: "reports/q3.xlsx",
    target: "remote:env-1",
    name: "q3.xlsx",
  });
  assert.equal(okPath.status, "available");
});

test(
  "memory-linked files: auto record, Chinese/filename search, conversation republish, bot isolation, status feedback, and optional RRF hybrid search",
  { skip: !TEST_DB && "需要独立 PI_BOT_TEST_DATABASE_URL" },
  async (t) => {
    await resetDatabase(TEST_DB!);
    const dir = tempDir();
    const provider = await mockProvider();
    const s = settings({
      PI_BOT_DATABASE_URL: TEST_DB!,
      PI_BOT_ADMIN_PASSWORD: "admin-password",
      PI_BOT_JWT_SECRET: "j".repeat(40),
      PI_BOT_VAULT_FILE: vaultFile(dir.path),
      PI_BOT_HISTORY_LIMIT: "4",
      PI_BOT_MEMORY_THRESHOLD: "10",
    });
    const db = new Database(TEST_DB!);
    const app = await createApp(s, db);
    t.after(async () => {
      await app.close();
      await provider.close();
      dir.cleanup();
    });

    const api = async (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object, bearer = token) => {
      const r = await app.inject({
        method,
        url,
        headers: bearer ? { authorization: `Bearer ${bearer}` } : undefined,
        payload,
      });
      return { status: r.statusCode, data: r.json() };
    };

    let token = "";
    const login = await api("POST", "/auth/login", { username: "admin", password: "admin-password" }, "");
    token = login.data.access_token;
    const userId = login.data.user.id as string;

    await api("POST", "/admin/api/models", {
      name: "test",
      base_url: provider.url,
      provider_model: "test",
      api_key: "sk-test",
      context_window: 32000,
      max_tokens: 2000,
    });

    const botA = (await api("POST", "/bots", { name: "财务助手" })).data.id as string;
    const botB = (await api("POST", "/bots", { name: "其他助手" })).data.id as string;
    const bearerA = await issueLlmToken({ sub: userId, src: "cloud", bot: botA }, s);
    const bearerB = await issueLlmToken({ sub: userId, src: "cloud", bot: botB }, s);

    // 1. Upload a document for Bot A, then send a message with BOTH document + image.
    const docBytes = Buffer.from("Q3 budget summary: total 128000 RMB", "utf8");
    const uploadId = randomUUID();
    const initRes = await api("POST", `/bots/${botA}/documents/uploads`, {
      request_id: uploadId,
      name: "Q3_2026.txt",
      size: docBytes.length,
    });
    assert.equal(initRes.status, 200, JSON.stringify(initRes.data));
    const chunkRes = await api("POST", `/documents/uploads/${uploadId}/chunks`, {
      part: 0,
      data: docBytes.toString("base64"),
    });
    assert.equal(chunkRes.status, 200, JSON.stringify(chunkRes.data));
    const completed = await api("POST", `/documents/uploads/${uploadId}/complete`, {
      sha256: createHash("sha256").update(docBytes).digest("hex"),
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.data));
    const artifactId = completed.data.artifact.id as string;

    const msgRes = await api("POST", `/bots/${botA}/messages`, {
      text: "这是今天项目开会的预算表和白板照片",
      request_id: randomUUID(),
      document_ids: [artifactId],
      images: [{ name: "whiteboard.png", mime_type: "image/png", data: TINY_PNG }],
    });
    assert.equal(msgRes.status, 200);
    const runA = msgRes.data.run.id as string;
    const userMsg = msgRes.data.messages.find((m: any) => m.role === "user");
    const userImgId = userMsg.images[0].id as string;

    // 2. Without any embedding config, search by Chinese query & filename hits the merged file memory.
    const cnSearch = await api(
      "POST",
      "/agent/memory",
      { run_id: runA, action: "search", query: "上次开会那张照片" },
      bearerA,
    );
    assert.equal(cnSearch.status, 200);
    assert.equal(cnSearch.data.memories.length, 1);
    const mem = cnSearch.data.memories[0];
    assert.equal(mem.attachments.length, 2);
    assert.ok(mem.attachments.some((a: any) => a.artifact_id === artifactId));
    assert.ok(mem.attachments.some((a: any) => a.message_image_id === userImgId));

    const fileSearch = await api(
      "POST",
      "/agent/memory",
      { run_id: runA, action: "search", query: "Q3_2026.txt" },
      bearerA,
    );
    assert.equal(fileSearch.data.memories.length, 1);
    assert.equal(fileSearch.data.memories[0].id, mem.id);

    // 3. Event idempotency + tombstone protection: retrying recordFileMemory with same eventKey does not duplicate.
    await db.tx(async (tx) => {
      await recordFileMemory(tx, botA, `msg:${userMsg.id}`, {
        content: "重复事件",
        attachments: [{ artifact_id: artifactId, name: "Q3_2026.txt", mime_type: "text/plain", type: "document", status: "available" }],
        messageId: userMsg.id,
      });
    });
    const listAfterRetry = await api("POST", "/agent/memory", { run_id: runA, action: "list" }, bearerA);
    assert.equal(listAfterRetry.data.memories.length, 1);

    // 4. Bot B isolation: Bot B cannot search, read, or republish Bot A's file or image.
    const runB = (await api("POST", `/bots/${botB}/messages`, { text: "找 Q3_2026.txt", request_id: randomUUID() })).data.run.id as string;
    const searchB = await api("POST", "/agent/memory", { run_id: runB, action: "search", query: "Q3_2026.txt" }, bearerB);
    assert.equal(searchB.data.memories.length, 0);
    const republishCross = await api(
      "POST",
      "/agent/documents/publish",
      { run_id: runB, artifact_id: artifactId },
      bearerB,
    );
    assert.equal(republishCross.status, 404);

    // 5. Conversation lane can republish existing artifact_id AND user historical image, but cannot publish arbitrary path.
    const convRun2 = (await api("POST", `/bots/${botA}/messages`, { text: "把刚才那个文件和白板照片再发我一下", request_id: randomUUID() })).data.run.id as string;
    const repubDoc = await api(
      "POST",
      "/agent/documents/publish",
      { run_id: convRun2, artifact_id: artifactId },
      bearerA,
    );
    assert.equal(repubDoc.status, 200);
    assert.equal(repubDoc.data.artifact.id, artifactId);

    const repubImg = await api(
      "POST",
      "/agent/documents/publish",
      { run_id: convRun2, source_message_id: userMsg.id, image_id: userImgId },
      bearerA,
    );
    assert.equal(repubImg.status, 200);
    assert.equal(repubImg.data.artifact.mime, "image/png");

    const blockedPath = await api(
      "POST",
      "/agent/documents/publish",
      { run_id: convRun2, path: "secret.txt" },
      bearerA,
    );
    assert.equal(blockedPath.status, 403);

    // 6. Status feedback: deleting underlying artifact marks memory attachment as missing while preserving the memory.
    await db.tx((tx) => tx.rows("DELETE FROM report_artifacts WHERE artifact_id=$1", [artifactId]));
    const readDeleted = await api(
      "POST",
      "/agent/documents/content",
      { run_id: convRun2, artifact_id: artifactId },
      bearerA,
    );
    assert.equal(readDeleted.status, 404);
    assert.match(String(readDeleted.data.detail), /status=missing/);

    const afterMissing = await api("POST", "/agent/memory", { run_id: convRun2, action: "search", query: "Q3_2026.txt" }, bearerA);
    assert.equal(afterMissing.data.memories.length, 1);
    const missingAtt = afterMissing.data.memories[0].attachments.find((a: any) => a.artifact_id === artifactId);
    assert.equal(missingAtt.status, "missing");
    assert.ok(missingAtt.checked_at);

    // 7. Optional embedding hybrid search + fallback when provider fails.
    let failEmbed = false;
    const embedInputs: string[] = [];
    const embedServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (failEmbed) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "temporarily unavailable" }));
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const text = String(body.input ?? "");
        embedInputs.push(text);
        // Semantic mock: "差旅报销" and "机票发票" map to the same vector direction.
        const travel = /差旅|报销|机票|发票|invoice/i.test(text) ? 1 : 0;
        const meeting = /开会|白板|预算|Q3/i.test(text) ? 1 : 0;
        const vec = new Array(64).fill(0.01);
        vec[0] = travel ? 0.99 : 0.05;
        vec[1] = meeting ? 0.99 : 0.05;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ embedding: vec }] }));
      });
    });
    await new Promise<void>((resolve) => embedServer.listen(0, "127.0.0.1", resolve));
    t.after(() => embedServer.close());
    const embedPort = (embedServer.address() as { port: number }).port;

    // Save another memory about "机票发票" (synonym of "差旅报销").
    await api(
      "POST",
      "/agent/memory",
      {
        run_id: convRun2,
        action: "save",
        content: "2026-11-20 整理了飞往上海的机票发票",
        certainty: "explicit",
      },
      bearerA,
    );

    const cfgSave = await api("PUT", "/admin/api/memory-embedding", {
      enabled: true,
      base_url: `http://127.0.0.1:${embedPort}/v1`,
      model: "mock-embed-v1",
      dimensions: 64,
      api_key: "sk-embed-secret",
    });
    assert.equal(cfgSave.status, 200);
    assert.equal(cfgSave.data.configured, true);
    assert.equal(cfgSave.data.api_key, undefined);

    const testRes = await api("POST", "/admin/api/memory-embedding/test");
    assert.equal(testRes.status, 200);
    assert.equal(testRes.data.ok, true);
    assert.equal(testRes.data.dimensions, 64);

    const indexed = await indexPendingMemoryEmbeddings(db, s, 20);
    assert.ok(indexed >= 2);
    // Ensure full document bytes were never sent to embedding provider.
    assert.ok(embedInputs.every((inp) => !inp.includes("128000 RMB")));

    // Synonym query ("差旅报销") recalls "机票发票" via RRF hybrid search.
    const hybrid = await api(
      "POST",
      "/agent/memory",
      { run_id: convRun2, action: "search", query: "差旅报销" },
      bearerA,
    );
    assert.equal(hybrid.status, 200);
    assert.ok(hybrid.data.memories.some((m: any) => String(m.content).includes("机票发票")));

    // When embedding provider fails, search seamlessly degrades to keyword search.
    failEmbed = true;
    const degraded = await api(
      "POST",
      "/agent/memory",
      { run_id: convRun2, action: "search", query: "Q3_2026.txt" },
      bearerA,
    );
    assert.equal(degraded.status, 200);
    assert.ok(degraded.data.memories.some((m: any) => String(m.content).includes("预算表")));

    // 8. Deleting a memory creates a permanent tombstone: retry with same event_key cannot resurrect it.
    const targetMem = degraded.data.memories.find((m: any) => m.id === mem.id);
    const delRes = await api(
      "POST",
      "/agent/memory",
      { run_id: convRun2, action: "delete", memory_id: targetMem.id, expected_revision: targetMem.revision },
      bearerA,
    );
    assert.equal(delRes.status, 200);
    await db.tx(async (tx) => {
      const revived = await recordFileMemory(tx, botA, `msg:${userMsg.id}`, {
        content: "尝试复活已遗忘文件记忆",
        attachments: [{ artifact_id: randomUUID(), name: "revive.txt", mime_type: "text/plain", type: "document", status: "available" }],
      });
      assert.equal(revived, null);
    });
  },
);
