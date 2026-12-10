import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import { callerRun } from "../agents.js";
import { fail } from "../db.js";
import { libraryFileId } from "../devices.js";
import { ensureEnvironment } from "../remote/environments.js";
import { LIBRARY_FILE_LIMIT } from "../remote/routes.js";
import { receiveFile } from "../remote/web.js";
import type { Route } from "../routes.js";

const uuid = z.string().uuid();
const GUEST_UPLOAD_LIMIT = 4_000_000;

export const nodeRoutes: Route[] = [
  {
    method: "POST",
    path: "/agent/nodes/action",
    auth: "llm",
    tag: "nodes",
    summary: "云端智能体调用电脑节点（物理设备或云端虚机）统一操作接口",
    internal: true,
    tx: false,
    body: z.object({
      run_id: uuid,
      call_id: z.string().min(1).max(200),
      action: z.string().min(1).max(80),
      args: z.record(z.string(), z.unknown()).default({}),
    }),
    handler: async (c) => {
      const run = await c.db.tx((tx) => callerRun(tx, c.user.user_id, c.llm!, c.body.run_id));
      const abort = new AbortController();
      const onClose = () => {
        if (!c.reply.raw.writableEnded) abort.abort();
      };
      c.reply.raw.once("close", onClose);
      try {
        return await c.nodes.executeAction(run, c.body.call_id, c.body.action, c.body.args, abort.signal);
      } finally {
        c.reply.raw.off("close", onClose);
      }
    },
  },
  {
    method: "POST",
    path: "/agent/nodes/release",
    auth: "llm",
    tag: "nodes",
    summary: "释放当前运行持有的电脑节点桌面锁与临时命令会话",
    internal: true,
    tx: false,
    body: z.object({ run_id: uuid }),
    handler: async (c) => {
      const run = await c.db.tx((tx) => callerRun(tx, c.user.user_id, c.llm!, c.body.run_id));
      await c.nodes.releaseRun(run.user_id, run.run_id);
      return { ok: true };
    },
  },
  {
    method: "POST",
    path: "/device/library/files",
    auth: "device",
    tag: "device",
    summary: "客户端电脑将 Bot 资料库新增或变更的文件镜像同步至云端资料库",
    tx: false,
    body: z.object({
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
      path: z.string().min(1).max(2000),
      content_base64: z.string().max(Math.ceil(LIBRARY_FILE_LIMIT / 3) * 4),
    }),
    handler: async (c) => {
      const rel = posix.normalize(c.body.path.replace(/\\/g, "/"));
      if (posix.isAbsolute(rel) || rel === "." || rel === ".." || rel.startsWith("../")) {
        fail(422, "只能同步资料库内的相对路径");
      }
      const bot = await c.db.tx((tx) =>
        tx.one("SELECT * FROM bots WHERE user_id=$1 AND slug=$2 AND archived_at IS NULL", [
          c.user.user_id,
          c.body.slug,
        ]),
      );
      if (!bot) return fail(404, "Bot 不存在");
      const content = Buffer.from(c.body.content_base64, "base64");
      if (content.length > LIBRARY_FILE_LIMIT) fail(413, "单个文件最多同步 10MiB");
      const env = await c.db.tx((tx) => ensureEnvironment(tx, c.s, c.user.user_id));
      const connection = await c.remote.connect(env);
      const small = content.length <= GUEST_UPLOAD_LIMIT;
      await connection.call({
        operation_id: randomUUID(),
        slug: bot.slug,
        action: "upload",
        args: { path: rel, base64: small ? c.body.content_base64 : "" },
      });
      if (!small) {
        const info = await c.remote.file(c.user.user_id, bot.bot_id, env.environment_id, rel, true);
        try {
          await receiveFile(Readable.from([content]), info.sftp, info.path);
        } finally {
          info.sftp.end();
        }
      }
      return {
        id: libraryFileId(bot.bot_id, rel),
        path: rel,
        size: content.length,
        target: "remote:" + env.environment_id,
      };
    },
  },
];
