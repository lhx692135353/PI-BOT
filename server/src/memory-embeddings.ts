import { createHash } from "node:crypto";
import { z } from "zod";
import { fail, type Database, type Row, type Tx } from "./db.js";
import type { Settings } from "./config.js";
import { Vault } from "./security.js";

export const EMBEDDING_TIMEOUT_MS = 5000;
const MAX_EMBEDDING_RESPONSE_BYTES = 2 * 1024 * 1024;

export const embeddingConfigBody = z
  .object({
    enabled: z.boolean(),
    base_url: z.string().trim().max(500),
    model: z.string().trim().max(200),
    dimensions: z.number().int().min(64).max(4096).nullable().optional(),
    api_key: z.string().trim().max(8192).optional(),
  })
  .strict();

export function normalizeEmbeddingBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail(422, "请填写有效的 Embedding HTTP(S) 地址");
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    fail(422, "Embedding 地址不能携带账号、查询参数或片段，只接受 HTTP(S)");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}`;
}

export async function embeddingConfig(tx: Tx) {
  const row = await tx.one("SELECT * FROM embedding_config WHERE singleton");
  return {
    enabled: row?.enabled === true,
    base_url: String(row?.base_url ?? ""),
    model: String(row?.model ?? ""),
    dimensions: typeof row?.dimensions === "number" ? row.dimensions : null,
    configured: Boolean(row?.secret),
  };
}

export async function saveEmbeddingConfig(tx: Tx, s: Settings, value: unknown) {
  const body = embeddingConfigBody.parse(value);
  const base = body.base_url ? normalizeEmbeddingBaseUrl(body.base_url) : "";
  const current = await tx.one("SELECT secret FROM embedding_config WHERE singleton FOR UPDATE");
  if (body.enabled && (!base || !body.model || (!body.api_key && !current?.secret))) {
    fail(422, "启用记忆语义检索需要地址、模型名称和 API Key");
  }
  const secret = body.api_key
    ? new Vault(s.vaultFile, "memory-embedding").seal(body.api_key, "config")
    : null;
  await tx.rows(
    `UPDATE embedding_config
     SET enabled=$1, base_url=$2, model=$3, dimensions=$4,
         secret=coalesce($5::jsonb, secret), updated_at=now()
     WHERE singleton`,
    [
      body.enabled,
      base,
      body.model,
      body.dimensions ?? null,
      secret ? JSON.stringify(secret) : null,
    ],
  );
  return embeddingConfig(tx);
}

export function embeddingContentHash(content: string, attachmentText: string): string {
  return createHash("sha256")
    .update(`${content}\n${attachmentText}`)
    .digest("hex");
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

async function readBoundedJson(response: Response): Promise<any> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("empty embedding response");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_EMBEDDING_RESPONSE_BYTES) throw new Error("embedding response too large");
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function requestEmbedding(
  cfg: { baseUrl: string; apiKey: string; model: string; dimensions: number | null },
  input: string,
  timeoutMs = EMBEDDING_TIMEOUT_MS,
): Promise<number[]> {
  const body: Record<string, unknown> = {
    model: cfg.model,
    input: input.slice(0, 4000),
  };
  if (cfg.dimensions) body.dimensions = cfg.dimensions;
  const response = await fetch(`${cfg.baseUrl}/v1/embeddings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`embedding HTTP ${response.status}`);
  const payload = await readBoundedJson(response);
  const vector = payload?.data?.[0]?.embedding;
  if (!Array.isArray(vector) || !vector.length || !vector.every((x: unknown) => typeof x === "number" && Number.isFinite(x))) {
    throw new Error("invalid embedding vector");
  }
  if (cfg.dimensions && vector.length !== cfg.dimensions) {
    throw new Error("embedding dimensions mismatch");
  }
  return vector as number[];
}

async function loadActiveEmbeddingConfig(db: Database, s: Settings) {
  const row = await db.tx((tx) => tx.one("SELECT * FROM embedding_config WHERE singleton"));
  if (!row?.enabled || !row.base_url || !row.model || !row.secret) return null;
  const apiKey = new Vault(s.vaultFile, "memory-embedding").open(row.secret, "config");
  return {
    baseUrl: String(row.base_url),
    apiKey,
    model: String(row.model),
    dimensions: typeof row.dimensions === "number" ? row.dimensions : null,
  };
}

export async function testEmbeddingConfig(db: Database, s: Settings) {
  const row = await db.tx((tx) => tx.one("SELECT * FROM embedding_config WHERE singleton"));
  if (!row?.base_url || !row.model || !row.secret) {
    fail(422, "请先保存 Embedding 地址、模型和 API Key");
  }
  const apiKey = new Vault(s.vaultFile, "memory-embedding").open(row!.secret, "config");
  const started = Date.now();
  try {
    const vector = await requestEmbedding(
      {
        baseUrl: String(row!.base_url),
        apiKey,
        model: String(row!.model),
        dimensions: typeof row!.dimensions === "number" ? row!.dimensions : null,
      },
      "ping",
      10000,
    );
    return { ok: true, dimensions: vector.length, latency_ms: Date.now() - started };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Embedding 连通性测试失败";
    fail(502, `Embedding 测试失败：${message.slice(0, 200)}`);
  }
}

export async function queryMemoryEmbedding(db: Database, s: Settings, query: string) {
  const cfg = await loadActiveEmbeddingConfig(db, s);
  if (!cfg) return null;
  const vector = await requestEmbedding(cfg, query);
  return { model: cfg.model, dimensions: vector.length, vector };
}

export async function rankByEmbedding(
  tx: Tx,
  botId: string,
  model: string,
  dimensions: number,
  queryVector: number[],
  limit = 30,
): Promise<Row[]> {
  const rows = await tx.rows(
    `SELECT e.*, me.vector
     FROM memory_embeddings me
     JOIN memory_entries e ON e.memory_id = me.memory_id
     WHERE me.bot_id=$1 AND me.model=$2 AND me.dimensions=$3 AND NOT e.deleted`,
    [botId, model, dimensions],
  );
  return rows
    .map((r) => ({
      row: r,
      score: cosineSimilarity(queryVector, Array.isArray(r.vector) ? (r.vector as number[]) : []),
    }))
    .filter((item) => item.score > 0.15)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((item) => item.row);
}

/**
 * Incrementally indexes memory descriptions & attachment metadata for active memories.
 * Never parses or embeds full file contents; skips silently when embedding is disabled.
 */
export async function indexPendingMemoryEmbeddings(
  db: Database,
  s: Settings,
  batchSize = 10,
): Promise<number> {
  const cfg = await loadActiveEmbeddingConfig(db, s).catch(() => null);
  if (!cfg) return 0;

  const candidates = await db.tx((tx) =>
    tx.rows(
      `SELECT e.memory_id, e.bot_id, e.content, e.attachment_text, me.content_hash, me.model, me.dimensions
       FROM memory_entries e
       LEFT JOIN memory_embeddings me ON me.memory_id = e.memory_id
       WHERE NOT e.deleted
         AND (
           me.memory_id IS NULL
           OR me.model <> $1
           OR ($2::integer IS NOT NULL AND me.dimensions <> $2)
           OR me.updated_at < e.updated_at
         )
       ORDER BY e.updated_at DESC
       LIMIT $3`,
      [cfg.model, cfg.dimensions, batchSize],
    ),
  );

  let indexed = 0;
  for (const row of candidates) {
    const hash = embeddingContentHash(String(row.content), String(row.attachment_text ?? ""));
    if (
      row.content_hash === hash &&
      row.model === cfg.model &&
      (!cfg.dimensions || row.dimensions === cfg.dimensions)
    ) {
      await db.tx((tx) =>
        tx.rows("UPDATE memory_embeddings SET updated_at=now() WHERE memory_id=$1", [row.memory_id]),
      );
      continue;
    }
    const text = [String(row.content), String(row.attachment_text ?? "")].filter(Boolean).join("\n");
    try {
      const vector = await requestEmbedding(cfg, text);
      await db.tx((tx) =>
        tx.rows(
          `INSERT INTO memory_embeddings(memory_id, bot_id, model, dimensions, content_hash, vector, updated_at)
           SELECT memory_id, bot_id, $2, $3, $4, $5::real[], now()
           FROM memory_entries WHERE memory_id=$1 AND NOT deleted
           ON CONFLICT(memory_id) DO UPDATE
           SET model=EXCLUDED.model, dimensions=EXCLUDED.dimensions,
               content_hash=EXCLUDED.content_hash, vector=EXCLUDED.vector, updated_at=now()`,
          [row.memory_id, cfg.model, vector.length, hash, vector],
        ),
      );
      indexed++;
    } catch {
      // Embedding provider error or rate limit: stop this batch and retry on a later cycle.
      break;
    }
  }
  return indexed;
}
