import { z } from "zod";
import { fail } from "./db.js";
import type { Route } from "./routes.js";

const modeEnum = z.enum(["companion", "guide", "background", "drive"]);

const observeBody = z
  .object({
    display: z.number().int().min(0).max(16).optional(),
    app: z.string().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    force: z.boolean().optional(),
    max_long_side: z.number().int().min(320).max(2560).optional(),
  })
  .strict();

const findBody = z
  .object({
    query: z.string().min(1).max(200),
    role: z.string().min(1).max(80).optional(),
    app: z.string().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(30).optional(),
  })
  .strict();

const actBody = z
  .object({
    action: z
      .enum([
        "press_ref",
        "focus_ref",
        "type_ref",
        "open",
        "click",
        "double_click",
        "right_click",
        "move",
        "drag",
        "scroll",
        "key",
        "text",
      ])
      .optional(),
    utterance: z.string().min(1).max(200).optional(),
    mode: modeEnum.optional(),
    ref: z.string().min(1).max(32).optional(),
    app: z.string().min(1).max(200).optional(),
    x: z.number().int().min(0).max(20000).optional(),
    y: z.number().int().min(0).max(20000).optional(),
    x2: z.number().int().min(0).max(20000).optional(),
    y2: z.number().int().min(0).max(20000).optional(),
    button: z.number().int().min(1).max(3).optional(),
    key: z.string().min(1).max(100).optional(),
    text: z.string().max(20000).optional(),
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    steps: z.number().int().min(1).max(50).optional(),
    confirmed: z.boolean().optional(),
    target_title: z.string().max(200).optional(),
  })
  .strict();

const guideBody = z
  .object({
    annotations: z
      .array(
        z
          .object({
            kind: z.enum(["point", "circle", "arrow", "highlight", "clear"]),
            x: z.number().optional(),
            y: z.number().optional(),
            x2: z.number().optional(),
            y2: z.number().optional(),
            width: z.number().optional(),
            height: z.number().optional(),
            radius: z.number().optional(),
            label: z.string().max(120).optional(),
            ttl_ms: z.number().int().min(0).max(30000).optional(),
          })
          .strict(),
      )
      .max(20),
  })
  .strict();

const sessionBody = z
  .object({
    action: z.enum(["start", "pause", "resume", "stop", "set_mode", "status"]),
    mode: modeEnum.optional(),
    app: z.string().min(1).max(200).optional(),
    private_mode: z.boolean().optional(),
    reason: z.string().max(200).optional(),
  })
  .strict();

const emptyBody = z.object({}).strict();

const BODY_SCHEMAS = {
  status: emptyBody,
  observe: observeBody,
  find: findBody,
  act: actBody,
  guide: guideBody,
  session: sessionBody,
} as const;

type LiveAction = keyof typeof BODY_SCHEMAS;

export const liveDesktopRoutes: Route[] = (Object.keys(BODY_SCHEMAS) as LiveAction[]).map((action) => ({
  method: "POST",
  path: `/devices/:id/live-desktop/${action}`,
  auth: "actor",
  tag: "device",
  summary: `实时桌面控制：${action}`,
  tx: false,
  body: BODY_SCHEMAS[action],
  handler: async (ctx) => {
    const own = await ctx.db.tx((tx) =>
      tx.one(
        "SELECT device_id FROM devices WHERE device_id=$1 AND user_id=$2 AND revoked_at IS NULL",
        [ctx.params.id, ctx.user.user_id],
      ),
    );
    if (!own) fail(404, "执行电脑不存在");
    ctx.reply.header("Cache-Control", "no-store");
    ctx.reply.header("Pragma", "no-cache");
    return ctx.hub.rpc(
      ctx.user.user_id,
      `live_desktop.${action}`,
      ctx.body ?? {},
      Math.max(10000, Math.min(ctx.s.rpcTimeoutMs, 25000)),
      ctx.params.id,
    );
  },
}));
