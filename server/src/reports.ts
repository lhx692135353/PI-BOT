import { randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";
import { MAX_REPORT_BYTES } from "@pi-bot/runtime-contracts";
import { callerRun } from "./agents.js";
import sharp from "sharp";
import { ownBot } from "./bots.js";
import { fail, type Row, type Tx } from "./db.js";
import { recordFileMemory } from "./memory.js";
import type { Route } from "./routes.js";

export const REPORT_VIEWER_CSP = "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'self'; frame-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'";
// HTML is a standalone document with an opaque origin, including when opened directly.
export const REPORT_HTML_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src data: blob: https:; font-src data: https:; connect-src https:; media-src data: blob: https:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
export function reportContentMime(name: string, mime: string): string {
  // Older HTML attachments were stored as application/octet-stream.
  if (/\.html?$/i.test(name) && ["application/octet-stream", "text/plain"].includes(mime.split(";")[0].trim())) return "text/html; charset=utf-8";
  return mime;
}

export const artifactOut = (r: Row) => ({
  id: r.artifact_id,
  title: r.title,
  name: r.name,
  mime: r.mime,
  size: r.size,
  created_at: new Date(r.created_at).toISOString(),
  status: "ready" as const,
});
export async function messageAttachments(tx: Tx, ids: string[]) {
  if (!ids.length) return new Map<string, ReturnType<typeof artifactOut>[]>();
  const rows = await tx.rows(
    "SELECT ma.message_id,a.artifact_id,a.title,a.name,a.mime,a.size,a.created_at FROM message_artifacts ma JOIN report_artifacts a USING(artifact_id) WHERE ma.message_id=ANY($1) ORDER BY a.created_at",
    [ids],
  );
  const map = new Map<string, ReturnType<typeof artifactOut>[]>();
  for (const r of rows)
    map.set(r.message_id, [...(map.get(r.message_id) ?? []), artifactOut(r)]);
  return map;
}
/** Generated drafts stay private until attached to the run's reply. */
export async function publishedRunArtifacts(tx: Tx, runId: string) {
  return tx.rows(
    `SELECT a.artifact_id,a.title,a.name,a.mime,a.size,a.created_at FROM bot_runs r
     JOIN message_artifacts ma ON ma.message_id=r.assistant_message_id
     JOIN report_artifacts a USING(artifact_id) WHERE r.run_id=$1 ORDER BY a.created_at`,
    [runId],
  );
}
export async function copyPublishedRunArtifacts(tx: Tx, runId: string, messageId: string) {
  await tx.rows(
    `INSERT INTO message_artifacts(message_id,artifact_id)
     SELECT $2,ma.artifact_id FROM bot_runs r
     JOIN message_artifacts ma ON ma.message_id=r.assistant_message_id
     WHERE r.run_id=$1 ON CONFLICT DO NOTHING`,
    [runId, messageId],
  );
}
export const reportRoutes: Route[] = [
  {
    method: "GET",
    path: "/bots/:botId/messages/:messageId/artifacts/:artifactId/image",
    auth: "actor", tag: "reports", summary: "读取消息图片附件的预览或原图",
    query: z.object({ variant: z.enum(["thumbnail", "original"]).default("thumbnail"), encoding: z.enum(["base64"]).optional() }),
    handler: async ({ tx, user, params, query, reply }) => {
      await ownBot(tx, user.user_id, params.botId);
      const file = await tx.one(`SELECT a.name,a.mime,a.body FROM message_artifacts ma
        JOIN report_artifacts a USING(artifact_id) JOIN bot_messages m USING(message_id)
        WHERE ma.message_id=$1 AND ma.artifact_id=$2 AND m.bot_id=$3 AND a.user_id=$4 AND m.visibility='public'`,
        [params.messageId, params.artifactId, params.botId, user.user_id]);
      if (!file) return fail(404, "图片附件不存在");
      if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.mime)) return fail(422, "附件不是支持的静态图片");
      let bytes = Buffer.from(file.body), mime = String(file.mime);
      if (bytes.length > MAX_REPORT_BYTES) return fail(413, "图片附件过大");
      if (query.variant === "thumbnail") {
        try {
          // Keep previews small enough for native message bridges, with no image bytes in UI snapshots.
          let edge = 1024;
          do {
            bytes = await sharp(file.body, { limitInputPixels: 40_000_000 }).rotate().resize(edge, edge, { fit: "inside", withoutEnlargement: true }).webp({ quality: 70 }).toBuffer();
            edge = Math.floor(edge * 0.7);
          } while (bytes.length > 128 * 1024 && edge >= 64);
          if (bytes.length > 128 * 1024) return fail(422, "无法生成图片预览");
          mime = "image/webp";
        } catch { return fail(422, "图片无法解码"); }
      }
      reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer").header("x-content-type-options", "nosniff");
      if (query.encoding) return { name: file.name, mime_type: mime, data: bytes.toString("base64") };
      return reply.type(mime).send(bytes);
    },
  },
  {
    method: "POST",
    path: "/agent/reports",
    auth: "llm",
    tag: "reports",
    internal: true,
    summary: "保存报告文件，仅返回引用",
    body: z
      .object({
        run_id: z.string().uuid(),
        request_id: z.string().min(1).max(200),
        title: z.string().trim().min(1).max(160),
        summary: z.string().trim().min(1).max(1500),
        content: z.string().min(1).max(MAX_REPORT_BYTES),
      })
      .strict(),
    handler: async ({ tx, user, llm, body }) => {
      const run = await callerRun(tx, user.user_id, llm!, body.run_id);
      if (
        run.lane !== "task" ||
        run.automation_readonly ||
        run.origin === "automation"
      )
        fail(403, "报告只能在已授权的后台任务中生成");
      const previous = await tx.one(
        "SELECT artifact_id,title,name,mime,size,summary,created_at FROM report_artifacts WHERE run_id=$1 AND call_id=$2",
        [run.run_id, body.request_id],
      );
      if (previous)
        return { artifact: artifactOut(previous), summary: previous.summary };
      const bytes = Buffer.from(body.content, "utf8");
      if (bytes.length > MAX_REPORT_BYTES) fail(413, "报告超过 10 MiB，未保存");
      const id = randomUUID();
      const row =
        (await tx.one(
          `INSERT INTO report_artifacts(artifact_id,user_id,bot_id,run_id,call_id,title,name,size,body,summary) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(run_id,call_id) DO NOTHING RETURNING artifact_id,title,name,mime,size,summary,created_at`,
          [
            id,
            user.user_id,
            run.bot_id,
            run.run_id,
            body.request_id,
            body.title,
            `${id}.md`,
            bytes.length,
            bytes,
            body.summary,
          ],
        )) ??
        (await tx.one(
          "SELECT artifact_id,title,name,mime,size,summary,created_at FROM report_artifacts WHERE run_id=$1 AND call_id=$2",
          [run.run_id, body.request_id],
        ))!;
      await tx.rows(
        "INSERT INTO message_artifacts(message_id,artifact_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [run.assistant_message_id, row.artifact_id],
      );
      await tx.rows(
        `INSERT INTO message_artifacts(message_id,artifact_id) SELECT p.assistant_message_id,$2 FROM agent_tasks t JOIN bot_runs p ON p.run_id=t.parent_run_id WHERE t.child_run_id=$1 AND t.mode='wait' ON CONFLICT DO NOTHING`,
        [run.run_id, row.artifact_id],
      );
      const day = new Date().toISOString().slice(0, 10);
      await recordFileMemory(tx, run.bot_id, `artifact:${row.artifact_id}`, {
        content: `${day} 生成并发布了报告《${row.title}》（${row.name}）${row.summary ? `：${String(row.summary).slice(0, 200)}` : ""}`,
        attachments: [{
          artifact_id: row.artifact_id,
          name: String(row.name),
          mime_type: String(row.mime ?? "text/markdown"),
          type: "report",
          description: String(row.title || row.summary || "").slice(0, 200) || undefined,
          size: typeof row.size === "number" ? row.size : undefined,
          status: "available",
          source_message_id: run.assistant_message_id,
          source_task_id: run.task_id ?? undefined,
        }],
        messageId: run.assistant_message_id,
        taskId: run.task_id ?? undefined,
        runId: run.run_id,
        certainty: "explicit",
      });
      await tx.notify({ user_id: user.user_id, bot_id: run.bot_id });
      return { artifact: artifactOut(row), summary: row.summary };
    },
  },
  {
    method: "POST",
    path: "/reports/:id/open",
    auth: "actor",
    tag: "reports",
    summary: "打开报告预览",
    handler: async ({ tx, user, s, params }) => {
      if (
        !(await tx.one(
          "SELECT artifact_id FROM report_artifacts WHERE artifact_id=$1 AND user_id=$2",
          [params.id, user.user_id],
        ))
      )
        fail(404, "报告不存在");
      const token = await new SignJWT({
        typ: "report-read",
        artifact: params.id,
      })
        .setProtectedHeader({ alg: "HS256" })
        .setSubject(user.user_id)
        .setExpirationTime("5m")
        .sign(new TextEncoder().encode(s.jwtSecret));
      return { url: `/reports/view/${params.id}#token=${token}` };
    },
  },
  {
    method: "GET",
    path: "/reports/:id/content",
    auth: "none",
    tag: "reports",
    summary: "读取短期授权报告文件",
    query: z.object({
      ticket: z.string().max(4096),
      download: z.string().optional(),
    }),
    handler: async ({ tx, s, params, query, reply }) => {
      let sub: string | undefined;
      try {
        const { payload } = await jwtVerify(
          query.ticket,
          new TextEncoder().encode(s.jwtSecret),
          { algorithms: ["HS256"] },
        );
        if (payload.typ === "report-read" && payload.artifact === params.id)
          sub = payload.sub;
      } catch {}
      if (!sub) fail(401, "报告访问已过期，请重新打开");
      const r = await tx.one(
        "SELECT title,name,mime,body FROM report_artifacts WHERE artifact_id=$1 AND user_id=$2",
        [params.id, sub],
      );
      if (!r) return fail(404, "报告不存在");
      const mime = reportContentMime(r.name, r.mime);
      reply
        .header("cache-control", "no-store")
        .header("referrer-policy", "no-referrer")
        .header("x-content-type-options", "nosniff")
        .header("x-report-title", encodeURIComponent(r.title))
        .header("x-report-name", encodeURIComponent(r.name));
      if (mime.split(";")[0].trim() === "text/html") reply.header("content-security-policy", REPORT_HTML_CSP);
      if (query.download)
        reply.header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(r.name)}`);
      return reply.type(mime === "text/markdown" ? "text/plain; charset=utf-8" : mime).send(r.body);
    },
  },
  {
    method: "POST",
    path: "/agent/reports/:id/read",
    auth: "llm",
    tag: "reports",
    internal: true,
    summary: "按需读取报告片段",
    body: z.object({
      run_id: z.string().uuid(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(4000).default(2000),
    }),
    handler: async ({ tx, user, llm, body, params }) => {
      const run = await callerRun(tx, user.user_id, llm!, body.run_id);
      const r = await tx.one(
        `SELECT a.title,a.mime,a.body FROM report_artifacts a WHERE a.artifact_id=$1 AND a.user_id=$2 AND (a.bot_id=$3 OR EXISTS(SELECT 1 FROM message_artifacts ma JOIN bot_messages m USING(message_id) WHERE ma.artifact_id=a.artifact_id AND m.bot_id=$3))`,
        [params.id, user.user_id, run.bot_id],
      );
      if (!r) return fail(404, "报告不存在或未共享给本智能体");
      if(r.mime && r.mime !== "text/markdown") fail(422,"请使用 document_read 或 file_bytes 读取此附件");
      const content = Buffer.from(r.body).toString("utf8");
      return {
        id: params.id,
        title: r.title,
        offset: body.offset,
        text: content.slice(body.offset, body.offset + body.limit),
        has_more: body.offset + body.limit < content.length,
      };
    },
  },
];

/** No model request is made when a person opens a file. Markdown renderer is bundled locally. */
export const reportViewer = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>报告</title><style>
body{font:16px/1.7 system-ui;margin:0;background:#faf9f7;color:#292929}
[hidden]{display:none!important}
header{position:sticky;top:0;background:#faf9f7;padding:12px 24px;border-bottom:1px solid #ddd;display:flex;align-items:center;gap:16px;z-index:1}
header strong{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
header a,header button{flex-shrink:0}
button{font:inherit;cursor:pointer;border:1px solid #ddd;background:#faf9f7;color:#292929;border-radius:8px;padding:4px 10px}
button:focus-visible,a:focus-visible{outline:2px solid #146c87;outline-offset:3px}
#show-toolbar{position:fixed;top:12px;right:12px;z-index:2;box-shadow:0 2px 8px #0002}
main{max-width:860px;margin:32px auto;padding:0 24px 80px;overflow-wrap:anywhere}
body.html-preview{height:100vh;height:100dvh;display:flex;flex-direction:column;overflow:hidden}
.html-preview main{flex:1;min-height:0;max-width:none;margin:0;padding:0}
.html-preview iframe{display:block;width:100%;height:100%;border:0;background:white}
pre{overflow:auto;background:#efeeeb;padding:16px;border-radius:8px}table{border-collapse:collapse;display:block;overflow:auto}td,th{padding:8px 12px;border:1px solid #ddd}a{color:#146c87}
@media(max-width:480px){header{padding:10px 12px;gap:10px;font-size:14px}button{padding:4px 8px}}
</style><body><header id="toolbar"><strong>报告</strong><a id="download" hidden>下载文件</a><button id="hide-toolbar" type="button" aria-controls="toolbar">隐藏工具栏</button></header><button id="show-toolbar" type="button" aria-controls="toolbar" hidden>显示工具栏</button><main id="content">正在打开…</main><link rel="stylesheet" href="./viewer.css"><script type="module" src="./viewer.js"></script></body></html>`;
