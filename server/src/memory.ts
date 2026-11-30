import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { scanContent } from "../../packages/agent/src/hermes-memory/content-scanner.js";
import { normalizeMemoryLookupText } from "../../packages/agent/src/hermes-memory/memory-lookup.js";
import { fail, type Database, type Row, type Tx } from "./db.js";
import type { Settings } from "./config.js";
import { checkpointAutomation } from "./automations.js";
import { callerRun, createTask } from "./agents.js";
import { messageAttachments } from "./reports.js";
import type { LlmClaims } from "./security.js";
import type { Hub } from "./hub.js";
import { queryMemoryEmbedding, rankByEmbedding } from "./memory-embeddings.js";

export const memoryAttachmentSchema = z
  .object({
    artifact_id: z.string().uuid().optional(),
    message_image_id: z.string().uuid().optional(),
    path: z.string().trim().min(1).max(2000).optional(),
    target: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(255),
    mime_type: z.string().trim().min(1).max(160).default("application/octet-stream"),
    type: z.enum(["document", "image", "report", "file"]).default("file"),
    description: z.string().trim().max(500).optional(),
    size: z.number().int().nonnegative().optional(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    status: z.enum(["available", "missing", "unavailable"]).default("available"),
    status_reason: z.string().trim().max(300).optional(),
    checked_at: z.string().datetime().optional(),
    source_message_id: z.string().uuid().optional(),
    source_task_id: z.string().uuid().optional(),
    recorded_at: z.string().datetime().optional(),
  })
  .strict()
  .refine(
    (a) => Boolean(a.artifact_id || a.message_image_id || (a.path && a.target)),
    "附件需要 artifact_id、message_image_id，或同时提供 path 和 target",
  )
  .refine(
    (a) => !a.path || Boolean(a.target),
    "使用 path 引用附件时必须提供真实来源 target",
  );

export type MemoryAttachment = z.infer<typeof memoryAttachmentSchema>;

export const memoryKey = (text: string) =>
  createHash("sha256")
    .update(
      normalizeMemoryLookupText(text)
        .normalize("NFKC")
        .replace(/\s+/g, " ")
        .toLowerCase(),
    )
    .digest("hex");

export const memoryRequest = z
  .object({
    run_id: z.string().uuid(),
    action: z.enum(["list", "search", "save", "correct", "delete"]),
    query: z.string().max(200).optional(),
    memory_id: z.string().uuid().optional(),
    content: z.string().trim().min(1).max(2000).optional(),
    kind: z.enum(["fact", "conclusion"]).default("fact"),
    certainty: z.enum(["explicit", "inference"]).default("inference"),
    expected_revision: z.number().int().positive().optional(),
    attachments: z.array(memoryAttachmentSchema).max(20).optional(),
  })
  .strict();

function normalizeAttachments(raw: unknown): MemoryAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: MemoryAttachment[] = [];
  for (const item of raw) {
    const parsed = memoryAttachmentSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function attachmentIdentity(a: MemoryAttachment): string {
  if (a.artifact_id) return `artifact:${a.artifact_id}`;
  if (a.message_image_id) return `img:${a.source_message_id ?? ""}:${a.message_image_id}`;
  return `path:${a.target ?? ""}:${a.path ?? ""}`;
}

export function mergeAttachments(
  existing: MemoryAttachment[],
  incoming: MemoryAttachment[],
): MemoryAttachment[] {
  const byId = new Map<string, MemoryAttachment>();
  for (const item of existing) byId.set(attachmentIdentity(item), item);
  for (const item of incoming) {
    const key = attachmentIdentity(item);
    const prev = byId.get(key);
    byId.set(key, prev ? { ...prev, ...item, recorded_at: prev.recorded_at ?? item.recorded_at } : item);
  }
  return [...byId.values()].slice(0, 20);
}

export function buildAttachmentText(attachments: MemoryAttachment[]): string {
  if (!attachments.length) return "";
  return attachments
    .map((a) =>
      [a.name, a.description ?? "", a.path ?? "", a.type, a.mime_type]
        .filter(Boolean)
        .join(" "),
    )
    .join(" ")
    .slice(0, 4000);
}

export function attachmentHasUnsafeContent(attachments: MemoryAttachment[]): boolean {
  for (const a of attachments) {
    if (scanContent(a.name)) return true;
    if (a.description && scanContent(a.description)) return true;
    if (a.path && scanContent(a.path)) return true;
    if (a.status_reason && scanContent(a.status_reason)) return true;
  }
  return false;
}

export function classifyAttachmentType(mime: string, name: string, fallback: MemoryAttachment["type"] = "file"): MemoryAttachment["type"] {
  const lowerMime = mime.toLowerCase();
  const ext = name.split(".").at(-1)?.toLowerCase() ?? "";
  if (lowerMime.startsWith("image/") || ["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) return "image";
  if (lowerMime === "text/markdown" && fallback === "report") return "report";
  if (
    lowerMime === "application/pdf" ||
    lowerMime.includes("wordprocessingml") ||
    lowerMime.includes("spreadsheetml") ||
    ["pdf", "docx", "xlsx", "csv", "txt", "md"].includes(ext)
  ) {
    return "document";
  }
  return fallback;
}

const view = (r: Row) => ({
  id: r.memory_id,
  kind: r.kind,
  content: r.content,
  certainty: r.certainty,
  revision: r.revision,
  source_message_id: r.source_message_id,
  source_task_id: r.source_task_id,
  attachments: normalizeAttachments(r.attachments),
  updated_at: r.updated_at,
});

const CJK_STOPWORDS = new Set([
  "上次", "那次", "那个", "这个", "那两", "两张", "一张", "几张", "一份", "几个",
  "一下", "帮我", "请问", "给我", "发给", "出来", "哪里", "在哪", "什么", "怎么",
  "有没有", "还有", "之前", "以前", "刚才", "最近", "相关", "关于", "看看", "找找",
  "找到", "发来", "发送", "打开", "查看", "可以", "能否", "是否",
]);

/**
 * Extracts search terms for both exact filenames/identifiers and Chinese phrases.
 * Keeps original tokens/filenames first, then adds clean CJK substrings/2-grams
 * so natural Chinese queries like "上次开会那两张照片呢" match "项目会议...照片".
 */
export function searchTerms(q: string): string[] {
  const normalized = q.normalize("NFKC").trim();
  if (!normalized) return [];
  const rawTokens = normalized
    .split(/[\s,，。？！?!、；;：:（）()【】\[\]《》“”"'`]+/u)
    .map((x) => x.trim())
    .filter(Boolean);

  const out: string[] = [];
  const seen = new Set<string>();
  const push = (t: string) => {
    const clean = t.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };

  for (const token of rawTokens) {
    if (out.length >= 16) break;
    // Split mixed CJK and ASCII/file-id segments inside one token (e.g., "看下Q3_2026.xlsx报告").
    const segments = token.match(/[A-Za-z0-9][A-Za-z0-9._:/-]*|[\p{Script=Han}]+/gu) ?? [token];
    for (const seg of segments) {
      if (out.length >= 16) break;
      if (/^[\p{Script=Han}]+$/u.test(seg)) {
        const cleaned = seg.replace(/[的呢吗呀啊吧了嘛嘛哪这那]/gu, " ").trim();
        for (const chunk of cleaned.split(/\s+/u).filter(Boolean)) {
          if (chunk.length <= 1) continue;
          if (chunk.length <= 4 && !CJK_STOPWORDS.has(chunk)) push(chunk);
          if (chunk.length >= 2) {
            for (let i = 0; i <= chunk.length - 2 && out.length < 16; i++) {
              const gram = chunk.slice(i, i + 2);
              if (!CJK_STOPWORDS.has(gram)) push(gram);
            }
          }
        }
      } else {
        push(seg);
        // Also extract filename stem without extension when searching by filename.
        const dot = seg.lastIndexOf(".");
        if (dot > 1 && dot < seg.length - 1) push(seg.slice(0, dot));
      }
    }
  }

  if (!out.length) {
    for (const t of rawTokens.slice(0, 8)) push(t);
  }
  return out.slice(0, 16);
}

/** Exact identifier/filename terms that deserve a ranking boost in keyword & hybrid search. */
export function exactLookupTerms(q: string): string[] {
  const normalized = q.normalize("NFKC").trim();
  if (!normalized) return [];
  const ascii = normalized.match(/[A-Za-z0-9][A-Za-z0-9._-]{2,}/g) ?? [];
  const cjk = normalized.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  return [...new Set([...ascii.map((m) => m.toLowerCase()), ...cjk])].slice(0, 8);
}

export const escapeLike = (s: string) => s.replace(/[\\%_]/g, "\\$&");

/** Tombstones are deliberately permanent: background learning cannot re-add forgotten facts. */
export async function saveMemory(
  tx: Tx,
  botId: string,
  data: {
    content: string;
    kind: "fact" | "conclusion";
    certainty: "explicit" | "inference";
    messageId?: string;
    taskId?: string;
    runId?: string;
    background?: boolean;
    attachments?: MemoryAttachment[];
    eventKey?: string;
  },
) {
  const content = data.content.trim();
  if (!content || content.length > 2000 || scanContent(content)) return null;
  const now = new Date().toISOString();
  const attachments = (data.attachments ?? []).map((a) => ({
    ...a,
    status: a.status ?? ("available" as const),
    recorded_at: a.recorded_at ?? now,
    source_message_id: a.source_message_id ?? data.messageId,
    source_task_id: a.source_task_id ?? data.taskId,
  }));
  if (attachmentHasUnsafeContent(attachments)) return null;
  const attachmentText = buildAttachmentText(attachments);
  const key = memoryKey(content);

  if (data.eventKey) {
    const byEvent = await tx.one(
      "SELECT * FROM memory_entries WHERE bot_id=$1 AND event_key=$2 FOR UPDATE",
      [botId, data.eventKey],
    );
    if (byEvent) {
      if (byEvent.deleted) return null;
      const merged = mergeAttachments(normalizeAttachments(byEvent.attachments), attachments);
      const mergedText = buildAttachmentText(merged);
      if (JSON.stringify(merged) === JSON.stringify(normalizeAttachments(byEvent.attachments))) {
        return view(byEvent);
      }
      const updated = await tx.one(
        `UPDATE memory_entries SET attachments=$2::jsonb, attachment_text=$3, revision=revision+1, updated_at=now()
         WHERE memory_id=$1 RETURNING *`,
        [byEvent.memory_id, JSON.stringify(merged), mergedText],
      );
      return updated ? view(updated) : view(byEvent);
    }
  }

  const existing = await tx.one(
    "SELECT * FROM memory_entries WHERE bot_id=$1 AND memory_key=$2 FOR UPDATE",
    [botId, key],
  );
  if (existing) {
    if (existing.deleted) return null;
    if (!attachments.length) return view(existing);
    const merged = mergeAttachments(normalizeAttachments(existing.attachments), attachments);
    const mergedText = buildAttachmentText(merged);
    if (JSON.stringify(merged) === JSON.stringify(normalizeAttachments(existing.attachments))) {
      return view(existing);
    }
    const updated = await tx.one(
      `UPDATE memory_entries SET attachments=$2::jsonb, attachment_text=$3, revision=revision+1, updated_at=now()
       WHERE memory_id=$1 RETURNING *`,
      [existing.memory_id, JSON.stringify(merged), mergedText],
    );
    return updated ? view(updated) : view(existing);
  }

  const r = await tx.one(
    `INSERT INTO memory_entries(memory_id,bot_id,memory_key,kind,content,certainty,source_message_id,source_task_id,source_run_id,attachments,event_key,attachment_text)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)
    ON CONFLICT(bot_id,memory_key) DO NOTHING RETURNING *`,
    [
      randomUUID(),
      botId,
      key,
      data.kind,
      content,
      data.certainty,
      data.messageId ?? null,
      data.taskId ?? null,
      data.runId ?? null,
      JSON.stringify(attachments),
      data.eventKey ?? null,
      attachmentText,
    ],
  );
  if (r && !data.background)
    await tx.rows(
      "UPDATE bots SET knowledge_dirty=true,knowledge_revision=knowledge_revision+1 WHERE bot_id=$1",
      [botId],
    );
  return r ? view(r) : null;
}

/**
 * Reliable, idempotent lightweight file memory writer triggered by server file events.
 * Respects tombstones: forgotten records are never resurrected by retries.
 */
export async function recordFileMemory(
  tx: Tx,
  botId: string,
  eventKey: string,
  data: {
    content: string;
    attachments: MemoryAttachment[];
    messageId?: string;
    taskId?: string;
    runId?: string;
    certainty?: "explicit" | "inference";
  },
) {
  if (!data.attachments.length) return null;
  const now = new Date().toISOString();
  const normalized = data.attachments.map((a) =>
    memoryAttachmentSchema.parse({
      ...a,
      status: a.status ?? "available",
      recorded_at: a.recorded_at ?? now,
      source_message_id: a.source_message_id ?? data.messageId,
      source_task_id: a.source_task_id ?? data.taskId,
    }),
  );
  if (attachmentHasUnsafeContent(normalized)) return null;
  let content = data.content.trim().slice(0, 2000);
  if (!content || scanContent(content)) {
    const names = normalized.map((a) => a.name).join("、");
    content = `${now.slice(0, 10)} 关联文件：${names}`.slice(0, 2000);
    if (scanContent(content)) return null;
  }

  await tx.one("SELECT bot_id FROM bots WHERE bot_id=$1 FOR NO KEY UPDATE", [botId]);
  const existing = await tx.one(
    "SELECT * FROM memory_entries WHERE bot_id=$1 AND event_key=$2 FOR UPDATE",
    [botId, eventKey],
  );
  if (existing) {
    if (existing.deleted) return null;
    const merged = mergeAttachments(normalizeAttachments(existing.attachments), normalized);
    const mergedText = buildAttachmentText(merged);
    if (JSON.stringify(merged) === JSON.stringify(normalizeAttachments(existing.attachments))) {
      return view(existing);
    }
    const updated = await tx.one(
      `UPDATE memory_entries SET attachments=$2::jsonb, attachment_text=$3, revision=revision+1, updated_at=now()
       WHERE memory_id=$1 RETURNING *`,
      [existing.memory_id, JSON.stringify(merged), mergedText],
    );
    return updated ? view(updated) : view(existing);
  }

  return saveMemory(tx, botId, {
    content,
    kind: "fact",
    certainty: data.certainty ?? "explicit",
    messageId: data.messageId,
    taskId: data.taskId,
    runId: data.runId,
    background: true,
    attachments: normalized,
    eventKey,
  });
}

/**
 * Updates attachment status (available / missing / unavailable) across active memories of a bot
 * without deleting or rewriting historical memory content.
 */
export async function updateAttachmentStatus(
  tx: Tx,
  botId: string,
  matcher: { artifactId?: string; messageImageId?: string; target?: string; path?: string },
  status: "available" | "missing" | "unavailable",
  reason?: string,
) {
  if (!matcher.artifactId && !matcher.messageImageId && !(matcher.target && matcher.path)) return 0;
  const rows = await tx.rows(
    `SELECT memory_id, attachments FROM memory_entries
     WHERE bot_id=$1 AND NOT deleted AND jsonb_array_length(attachments) > 0`,
    [botId],
  );
  const checkedAt = new Date().toISOString();
  const safeReason = reason && !scanContent(reason) ? reason.slice(0, 300) : undefined;
  let updatedCount = 0;
  for (const row of rows) {
    const items = normalizeAttachments(row.attachments);
    let changed = false;
    const next = items.map((item) => {
      const matched =
        (matcher.artifactId && item.artifact_id === matcher.artifactId) ||
        (matcher.messageImageId && item.message_image_id === matcher.messageImageId) ||
        (matcher.target && matcher.path && item.target === matcher.target && item.path === matcher.path);
      if (!matched) return item;
      if (item.status === status && item.status_reason === (status === "available" ? undefined : safeReason)) {
        return item;
      }
      changed = true;
      return {
        ...item,
        status,
        status_reason: status === "available" ? undefined : safeReason,
        checked_at: checkedAt,
      };
    });
    if (!changed) continue;
    await tx.rows(
      `UPDATE memory_entries SET attachments=$2::jsonb, revision=revision+1, updated_at=now() WHERE memory_id=$1`,
      [row.memory_id, JSON.stringify(next)],
    );
    updatedCount++;
  }
  return updatedCount;
}

/**
 * Updates a file memory's description/attachments using optimistic locking (expected_revision).
 * Used by background maintenance enrichment; never resurrects deleted rows.
 */
export async function enrichFileMemory(
  tx: Tx,
  botId: string,
  memoryId: string,
  expectedRevision: number,
  content: string,
  attachmentDescriptions?: Record<string, string>,
) {
  const clean = content.trim();
  if (!clean || clean.length > 2000 || scanContent(clean)) return false;
  const old = await tx.one(
    "SELECT * FROM memory_entries WHERE bot_id=$1 AND memory_id=$2 FOR UPDATE",
    [botId, memoryId],
  );
  if (!old || old.deleted || old.revision !== expectedRevision) return false;
  const newKey = memoryKey(clean);
  if (newKey !== old.memory_key) {
    const conflict = await tx.one(
      "SELECT memory_id FROM memory_entries WHERE bot_id=$1 AND memory_key=$2 AND memory_id<>$3",
      [botId, newKey, memoryId],
    );
    if (conflict) return false;
  }
  let attachments = normalizeAttachments(old.attachments);
  if (attachmentDescriptions) {
    attachments = attachments.map((a) => {
      const desc = attachmentDescriptions[a.name] ?? (a.artifact_id ? attachmentDescriptions[a.artifact_id] : undefined);
      if (!desc || typeof desc !== "string") return a;
      const trimmed = desc.trim().slice(0, 500);
      if (!trimmed || scanContent(trimmed)) return a;
      return { ...a, description: trimmed };
    });
  }
  const attachmentText = buildAttachmentText(attachments);
  const updated = await tx.one(
    `UPDATE memory_entries
     SET content=$2, memory_key=$3, attachments=$4::jsonb, attachment_text=$5, revision=revision+1, updated_at=now()
     WHERE memory_id=$1 AND revision=$6 AND NOT deleted RETURNING memory_id`,
    [memoryId, clean, newKey, JSON.stringify(attachments), attachmentText, expectedRevision],
  );
  return Boolean(updated);
}

async function keywordSearchRows(tx: Tx, botId: string, query: string, limit = 30): Promise<Row[]> {
  const terms = searchTerms(query);
  if (!terms.length) {
    return tx.rows(
      `SELECT * FROM memory_entries WHERE bot_id=$1 AND NOT deleted
       ORDER BY (certainty='explicit') DESC, updated_at DESC LIMIT $2`,
      [botId, limit],
    );
  }
  const patterns = terms.map((x) => `%${escapeLike(x)}%`);
  const exactPatterns = exactLookupTerms(query).map((x) => `%${escapeLike(x)}%`);
  return tx.rows(
    `SELECT e.*,
      (
        (SELECT count(*) FROM unnest($2::text[]) term WHERE e.attachment_text ILIKE term) * 3 +
        (SELECT count(*) FROM unnest($2::text[]) term WHERE e.content ILIKE term) * 2 +
        (SELECT count(*) FROM unnest($3::text[]) ex WHERE e.attachment_text ILIKE ex) * 6 +
        (SELECT count(*) FROM unnest($3::text[]) ex WHERE e.content ILIKE ex) * 3
      ) AS kw_score
     FROM memory_entries e
     WHERE e.bot_id=$1 AND NOT e.deleted
       AND (e.content ILIKE ANY($2) OR e.attachment_text ILIKE ANY($2))
     ORDER BY kw_score DESC, (e.certainty='explicit') DESC, e.updated_at DESC
     LIMIT $4`,
    [botId, patterns, exactPatterns, limit],
  );
}

export async function searchMemoriesHybrid(
  db: Database,
  s: Settings | undefined,
  userId: string,
  claims: LlmClaims,
  body: z.infer<typeof memoryRequest>,
) {
  const { botId, keywordRows } = await db.tx(async (tx) => {
    const run = await callerRun(tx, userId, claims, body.run_id);
    const rows = await keywordSearchRows(tx, run.bot_id, body.query ?? "", 30);
    return { botId: run.bot_id as string, keywordRows: rows };
  });

  const query = (body.query ?? "").trim();
  if (!query || !s) return { memories: keywordRows.map(view) };

  // Optional semantic recall: silently falls back to keyword results on any error or missing config.
  const embedded = await queryMemoryEmbedding(db, s, query).catch(() => null);
  if (!embedded) return { memories: keywordRows.map(view) };

  const semanticRows = await db
    .tx((tx) => rankByEmbedding(tx, botId, embedded.model, embedded.dimensions, embedded.vector, 30))
    .catch(() => []);
  if (!semanticRows.length) return { memories: keywordRows.map(view) };

  const K = 60;
  const scores = new Map<string, number>();
  const rowsById = new Map<string, Row>();
  const exact = exactLookupTerms(query);

  keywordRows.forEach((row, idx) => {
    rowsById.set(row.memory_id, row);
    let bonus = 0;
    if (exact.length) {
      const hay = `${String(row.attachment_text ?? "")} ${String(row.content ?? "")}`.toLowerCase();
      if (exact.some((term) => hay.includes(term))) bonus = 0.02;
    }
    scores.set(row.memory_id, (scores.get(row.memory_id) ?? 0) + 1 / (K + idx + 1) + bonus);
  });

  semanticRows.forEach((row, idx) => {
    if (!rowsById.has(row.memory_id)) rowsById.set(row.memory_id, row);
    scores.set(row.memory_id, (scores.get(row.memory_id) ?? 0) + 1 / (K + idx + 1));
  });

  const merged = [...rowsById.values()]
    .sort((a, b) => {
      const diff = (scores.get(b.memory_id) ?? 0) - (scores.get(a.memory_id) ?? 0);
      if (Math.abs(diff) > 1e-9) return diff;
      return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
    })
    .slice(0, 30);

  return { memories: merged.map(view) };
}

export async function manageMemory(
  tx: Tx,
  userId: string,
  claims: LlmClaims,
  body: z.infer<typeof memoryRequest>,
) {
  const run = await callerRun(tx, userId, claims, body.run_id);
  if (run.automation_readonly && !["list", "search"].includes(body.action))
    fail(403, "当前轮次只能读取记忆");
  await tx.one("SELECT bot_id FROM bots WHERE bot_id=$1 FOR NO KEY UPDATE", [
    run.bot_id,
  ]);
  if (body.action === "list" || body.action === "search") {
    const rows = await keywordSearchRows(tx, run.bot_id, body.query ?? "", 30);
    return { memories: rows.map(view) };
  }
  if (body.attachments && attachmentHasUnsafeContent(body.attachments)) {
    fail(422, "记忆附件包含凭据或不安全内容");
  }
  if (body.action === "correct" || body.action === "delete") {
    if (!body.memory_id || !body.expected_revision)
      fail(422, "请提供 memory_id 和 expected_revision");
    const old = await tx.one(
      "SELECT * FROM memory_entries WHERE bot_id=$1 AND memory_id=$2 FOR UPDATE",
      [run.bot_id, body.memory_id],
    );
    if (!old || old.deleted) fail(404, "记忆不存在");
    if (old!.revision !== body.expected_revision)
      fail(409, "记忆已变化，请重新读取");
    if (body.action === "correct" && !body.content && !body.attachments)
      fail(422, "请提供纠正后的内容或附件");
    if (body.content && scanContent(body.content))
      fail(422, "记忆包含凭据或不安全内容");

    if (body.action === "correct") {
      const nextContent = body.content ?? String(old!.content);
      const nextAttachments =
        body.attachments !== undefined
          ? body.attachments.map((a) => ({
              ...a,
              recorded_at: a.recorded_at ?? new Date().toISOString(),
              source_message_id: a.source_message_id ?? old!.source_message_id ?? run.user_message_id,
              source_task_id: a.source_task_id ?? old!.source_task_id ?? run.task_id ?? undefined,
            }))
          : normalizeAttachments(old!.attachments);
      const nextAttachmentText = buildAttachmentText(nextAttachments);
      const sameContent = memoryKey(nextContent) === old!.memory_key;
      const sameAttachments =
        JSON.stringify(nextAttachments) === JSON.stringify(normalizeAttachments(old!.attachments));
      if (sameContent && sameAttachments) return view(old!);

      if (sameContent) {
        const updated = await tx.one(
          `UPDATE memory_entries SET attachments=$2::jsonb, attachment_text=$3, revision=revision+1, updated_at=now()
           WHERE memory_id=$1 RETURNING *`,
          [old!.memory_id, JSON.stringify(nextAttachments), nextAttachmentText],
        );
        await tx.rows("DELETE FROM memory_embeddings WHERE memory_id=$1", [old!.memory_id]);
        return view(updated!);
      }

      // If this entry has an event_key, update in place to preserve event idempotency & revision history.
      if (old!.event_key) {
        const nextKey = memoryKey(nextContent);
        const collision = await tx.one(
          "SELECT memory_id, deleted FROM memory_entries WHERE bot_id=$1 AND memory_key=$2 AND memory_id<>$3",
          [run.bot_id, nextKey, old!.memory_id],
        );
        if (collision?.deleted) fail(409, "该记忆已被遗忘，不能自动重新写入");
        if (collision) fail(409, "已存在相同内容的记忆");
        const updated = await tx.one(
          `UPDATE memory_entries SET content=$2, memory_key=$3, attachments=$4::jsonb, attachment_text=$5,
           revision=revision+1, updated_at=now() WHERE memory_id=$1 RETURNING *`,
          [old!.memory_id, nextContent, nextKey, JSON.stringify(nextAttachments), nextAttachmentText],
        );
        await tx.rows("DELETE FROM memory_embeddings WHERE memory_id=$1", [old!.memory_id]);
        await tx.rows(
          "UPDATE bots SET knowledge_dirty=true,knowledge_revision=knowledge_revision+1 WHERE bot_id=$1",
          [run.bot_id],
        );
        return view(updated!);
      }

      // Lock the bot above, then retire the old fact before inserting the replacement.
      await tx.rows(
        "UPDATE memory_entries SET deleted=true,revision=revision+1,updated_at=now() WHERE memory_id=$1",
        [old!.memory_id],
      );
      await tx.rows("DELETE FROM memory_embeddings WHERE memory_id=$1", [old!.memory_id]);
      await tx.rows(
        "UPDATE bots SET knowledge_dirty=true,knowledge_revision=knowledge_revision+1 WHERE bot_id=$1",
        [run.bot_id],
      );
      await tx.rows(
        "UPDATE bot_memories SET summary='',through_seq=0,lease_owner=NULL,lease_until=NULL,retry_after=now(),learn_lease_owner=NULL,learn_lease_until=NULL WHERE bot_id=$1",
        [run.bot_id],
      );
      const question = await tx.get("bot_messages", run.user_message_id);
      const certainty =
        question.visibility === "public" && run.origin === "user"
          ? body.certainty
          : "inference";
      const saved = await saveMemory(tx, run.bot_id, {
        content: nextContent,
        kind: body.kind,
        certainty,
        messageId: old!.source_message_id ?? run.user_message_id,
        taskId: old!.source_task_id ?? run.task_id ?? undefined,
        runId: run.run_id,
        attachments: nextAttachments,
      });
      if (!saved) fail(409, "该记忆已被遗忘，不能自动重新写入");
      return saved;
    }

    // delete
    await tx.rows(
      "UPDATE memory_entries SET deleted=true,revision=revision+1,updated_at=now() WHERE memory_id=$1",
      [old!.memory_id],
    );
    await tx.rows("DELETE FROM memory_embeddings WHERE memory_id=$1", [old!.memory_id]);
    await tx.rows(
      "UPDATE bots SET knowledge_dirty=true,knowledge_revision=knowledge_revision+1 WHERE bot_id=$1",
      [run.bot_id],
    );
    // A cached summary may still contain the old fact. Rebuild from raw history instead.
    await tx.rows(
      "UPDATE bot_memories SET summary='',through_seq=0,lease_owner=NULL,lease_until=NULL,retry_after=now(),learn_lease_owner=NULL,learn_lease_until=NULL WHERE bot_id=$1",
      [run.bot_id],
    );
    return { deleted: true };
  }

  if (!body.content) fail(422, "请提供记忆内容");
  if (scanContent(body.content!)) fail(422, "记忆包含凭据或不安全内容");
  const question = await tx.get("bot_messages", run.user_message_id);
  const certainty =
    question.visibility === "public" && run.origin === "user"
      ? body.certainty
      : "inference";
  const saved = await saveMemory(tx, run.bot_id, {
    content: body.content!,
    kind: body.kind,
    certainty,
    messageId: run.user_message_id,
    taskId: run.task_id ?? undefined,
    runId: run.run_id,
    attachments: body.attachments,
  });
  if (!saved) fail(409, "该记忆已被遗忘，不能自动重新写入");
  return saved;
}

export async function privateMemoryContext(tx: Tx, botId: string) {
  const rows = await tx.rows(
    "SELECT * FROM memory_entries WHERE bot_id=$1 AND NOT deleted ORDER BY (certainty='explicit') DESC,updated_at DESC LIMIT 40",
    [botId],
  );
  return rows
    .map((r) => {
      const files = normalizeAttachments(r.attachments);
      const fileHint = files.length
        ? ` [附件: ${files.map((f) => `${f.name}${f.status !== "available" ? `(${f.status})` : ""}`).join(", ")}]`
        : "";
      return `[${r.memory_id}; ${r.certainty}; ${new Date(r.updated_at).toISOString()}] ${r.content}${fileHint}`;
    })
    .join("\n")
    .slice(0, 8000);
}

export async function forgottenContext(tx: Tx, botId: string) {
  return (
    await tx.rows(
      "SELECT content FROM memory_entries WHERE bot_id=$1 AND deleted ORDER BY updated_at DESC LIMIT 100",
      [botId],
    )
  ).map((r) => r.content);
}

export async function searchHistory(
  tx: Tx,
  userId: string,
  claims: LlmClaims,
  runId: string,
  query: string,
) {
  const run = await callerRun(tx, userId, claims, runId);
  const forgotten = await forgottenContext(tx, run.bot_id);
  const terms = searchTerms(query).map((x) => `%${escapeLike(x)}%`);
  const exact = exactLookupTerms(query).map((x) => `%${escapeLike(x)}%`);
  const rows = await tx.rows(
    `SELECT m.message_id,m.run_id,m.role,m.content,m.created_at,r.task_id FROM bot_messages m
    LEFT JOIN bot_runs r USING(run_id) WHERE m.bot_id=$1 AND m.status IN ('completed','cancelled')
    AND (m.content<>'' OR EXISTS(SELECT 1 FROM message_artifacts ma WHERE ma.message_id=m.message_id))
    AND (m.visibility='public' OR (m.visibility='task' AND r.lane='task'))
    AND NOT EXISTS(SELECT 1 FROM memory_entries e WHERE e.bot_id=m.bot_id AND e.deleted AND (e.source_message_id=m.message_id OR e.source_task_id=r.task_id))
    AND ($2::text[]='{}' OR m.content ILIKE ANY($2)
      OR EXISTS(SELECT 1 FROM message_artifacts ma JOIN report_artifacts a USING(artifact_id)
        WHERE ma.message_id=m.message_id AND concat_ws(' ',a.title,a.name) ILIKE ANY($2)))
    ORDER BY
      (CASE WHEN $3::text[]<>'{}' AND EXISTS(SELECT 1 FROM message_artifacts ma JOIN report_artifacts a USING(artifact_id)
        WHERE ma.message_id=m.message_id AND concat_ws(' ',a.title,a.name) ILIKE ANY($3)) THEN 2
        WHEN $3::text[]<>'{}' AND m.content ILIKE ANY($3) THEN 1 ELSE 0 END) DESC,
      m.seq DESC LIMIT 12`,
    [run.bot_id, terms, exact],
  );
  const attachments = await messageAttachments(tx, rows.map((r) => r.message_id));
  return {
    matches: rows.map((r) => {
      const content = maskForgotten(r.content, forgotten);
      return {
        ...r,
        content:
          content.length > 1200
            ? `${content.slice(0, 1200)}…（共 ${content.length} 字，换更具体的关键词缩小范围）`
            : content,
        attachments: attachments.get(r.message_id) ?? [],
      };
    }),
  };
}

export function maskForgotten(content: string, forgotten: string[]) {
  for (const fact of forgotten)
    content = content.replaceAll(fact, "[已遗忘的记忆]");
  return content;
}

export async function directory(
  tx: Tx,
  userId: string,
  selfId: string,
  query = "",
  limit = 20,
) {
  const terms = searchTerms(query).map((x) => `%${escapeLike(x)}%`);
  return tx.rows(
    `SELECT b.bot_id AS id,b.name,left(b.persona,400) AS responsibility,b.knowledge_topics AS topics,b.knowledge_updated_at AS updated_at,
    coalesce((SELECT jsonb_agg(jsonb_build_object('name',s.name,'description',left(s.description,160))) FROM bot_skills s
      WHERE s.bot_id=b.bot_id AND s.enabled AND NOT s.deleted),'[]') AS skills
    FROM bots b WHERE b.user_id=$1 AND b.bot_id<>$2 AND b.archived_at IS NULL
    AND ($3::text[]='{}' OR concat_ws(' ',b.name,b.persona,array_to_string(b.knowledge_topics,' ')) ILIKE ANY($3)
      OR EXISTS(SELECT 1 FROM bot_skills s WHERE s.bot_id=b.bot_id AND s.enabled AND NOT s.deleted AND concat_ws(' ',s.name,s.description) ILIKE ANY($3)))
    ORDER BY (SELECT count(*) FROM unnest($3::text[]) term WHERE concat_ws(' ',b.name,b.persona,array_to_string(b.knowledge_topics,' ')) ILIKE term) DESC,
      b.knowledge_updated_at DESC NULLS LAST,b.last_active_at DESC,b.bot_id LIMIT $4`,
    [userId, selfId, terms, limit],
  );
}

const lines = z.array(z.string().max(1000)).max(20).default([]);
export const checkpointSchema = z
  .object({
    goal: z.string().max(2000),
    completed: lines,
    findings: lines,
    artifacts: lines,
    blockers: lines,
    next_steps: lines,
  })
  .strict();

export async function checkpoint(
  tx: Tx,
  userId: string,
  claims: LlmClaims,
  runId: string,
  data: z.infer<typeof checkpointSchema>,
  version: number,
) {
  const run = await callerRun(tx, userId, claims, runId);
  if (run.origin === "automation") return checkpointAutomation(tx, run, data, version);
  if (run.lane !== "task" || !run.task_id)
    fail(422, "只有任务执行方可以保存检查点");
  const r = await tx.one(
    `UPDATE agent_tasks SET checkpoint=$3,checkpoint_version=checkpoint_version+1,updated_at=now()
    WHERE task_id=$1 AND target_bot_id=$2 AND checkpoint_version=$4 RETURNING checkpoint_version`,
    [
      run.task_id,
      run.bot_id,
      JSON.stringify({
        ...data,
        run_id: runId,
        saved_at: new Date().toISOString(),
      }),
      version,
    ],
  );
  if (!r) fail(409, "检查点版本已变化，请先查询任务");
  return r;
}

export async function resumeTask(
  tx: Tx,
  hub: Hub,
  userId: string,
  claims: LlmClaims,
  body: { run_id: string; task_id: string; request_id: string; text?: string },
  settings?: Settings,
) {
  const parent = await callerRun(tx, userId, claims, body.run_id);
  if (parent.lane !== "conversation") fail(422, "请由对话通道续接任务");
  const old = await tx.one(
    "SELECT * FROM agent_tasks WHERE task_id=$1 AND user_id=$2 AND parent_bot_id=$3 FOR NO KEY UPDATE",
    [body.task_id, userId, parent.bot_id],
  );
  if (!old) fail(404, "任务不存在");
  if (!["completed", "failed", "cancelled"].includes(old!.status))
    fail(409, "任务仍在运行，请追加要求");
  const instructions = await tx.rows(
    "SELECT text FROM agent_task_instructions WHERE task_id=$1 ORDER BY created_at,instruction_id",
    [old!.task_id],
  );
  const task = `继续原任务，先核实已完成操作和当前执行环境；未确认的外部操作状态未知，不得直接重复提交，旧审批不继承。\n原目标：${old!.task}\n最近检查点：${JSON.stringify(old!.checkpoint)}\n已有结果：${String(old!.result ?? "").slice(0, 12000)}\n补充要求：${instructions.map((x) => x.text).join("\n")}\n本次要求：${body.text ?? "继续完成"}`;
  const resumed = await createTask(
    tx,
    hub,
    userId,
    claims,
    {
      run_id: parent.run_id,
      agent: old!.target_bot_id,
      kind: old!.kind,
      task: task.slice(0, 40000),
      wait: false,
      title: `续接：${old!.title}`.slice(0, 80),
      request_id: body.request_id,
      resumed_from: old!.task_id,
      execution: old!.operation_target === "pending" ? "auto" : old!.execution,
      device_id: old!.device_id ?? undefined,
      operation_target:
        old!.operation_target === "pending" ? undefined : old!.operation_target,
      requirements: old!.routing?.requirements,
      resources: old!.routing?.resources,
      coding: old!.routing?.coding,
      electron_test: old!.routing?.electron_test,
      browser_test_origin: old!.routing?.browser_test_origin,
      browser_test_visible: old!.routing?.browser_test_visible,
    },
    settings,
  );
  return resumed;
}
