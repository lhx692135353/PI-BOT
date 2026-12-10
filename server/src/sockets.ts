import { NODE_PROTOCOL_VERSION } from "@pi-bot/runtime-contracts";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { AgentDispatcher } from "./agents.js";
import type { Settings } from "./config.js";
import { CHANNEL, type Database, type Row } from "./db.js";
import type { DeviceConnection, Hub } from "./hub.js";
import type { MeetingHub } from "./meeting.js";
import { device, user } from "./security.js";
import { publicStreams } from "./streams.js";
import { CAPABILITIES } from "./targets.js";
import type { VoiceHub } from "./voice.js";

const send = (ws: WebSocket, value: Row) => {
  if (ws.readyState !== 1) return;
  if (ws.bufferedAmount > 4_000_000) ws.close(4400);
  else ws.send(JSON.stringify(value));
};

function filterCapabilities(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set<string>(CAPABILITIES);
  return [
    ...new Set(
      raw.filter(
        (x): x is string =>
          typeof x === "string" &&
          (allowed.has(x) || /^coding-cli:(codex|cursor|claude)$/.test(x)),
      ),
    ),
  ];
}

/**
 * `/ws/device`: thin computer node daemon (signed handshake) receives node_rpc,
 * preview RPCs, and broadcasts user/activity events.
 * `/ws/events`: phones and desktop UI receive real-time change notifications.
 */
export async function sockets(
  app: FastifyInstance,
  db: Database,
  s: Settings,
  hub: Hub,
  dispatcher?: AgentDispatcher,
  voice?: VoiceHub,
  meetings?: MeetingHub,
) {
  const lifecycles = new Map<string, Promise<void>>();
  const lifecycle = (id: string, action: () => Promise<void>) => {
    const next = (lifecycles.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
    lifecycles.set(id, next);
    void next
      .finally(() => {
        if (lifecycles.get(id) === next) lifecycles.delete(id);
      })
      .catch(() => {});
    return next;
  };

  const listener = await db.pool.connect();
  await listener.query(`LISTEN ${CHANNEL}`);
  const pending = new Map<string, { event: Row; dirty: boolean }>();
  const publishStream = (c: Row) => {
    if (!hub.hasSubscribers(c.user_id)) return;
    const key = `${c.user_id}:${c.bot_id}:${c.message_id ?? "latest"}`;
    const existing = pending.get(key);
    if (existing) {
      existing.dirty = true;
      return;
    }
    const job = { event: c, dirty: false };
    pending.set(key, job);
    void (async () => {
      do {
        job.dirty = false;
        const frames = await publicStreams(db, c.user_id, c.bot_id, c.message_id, false);
        for (const frame of frames) {
          hub.publish(c.user_id, frame);
          hub.publish(c.user_id, {
            type: "delta",
            bot_id: frame.bot_id,
            message_id: frame.message_id,
            content: frame.text,
          });
        }
        if (!job.dirty) {
          pending.delete(key);
          return;
        }
      } while (true);
    })().catch((error) => {
      pending.delete(key);
      app.log.error({ err: error }, "stream snapshot publication failed");
    });
  };

  listener.on("notification", (n) => {
    try {
      const c = JSON.parse(n.payload ?? "{}") as Row;
      if (typeof c.user_id !== "string") return;
      if (c.activity && typeof c.bot_id === "string" && typeof c.run_id === "string") {
        hub.publish(c.user_id, {
          type: "activity",
          bot_id: c.bot_id,
          run_id: c.run_id,
          tool: typeof c.tool === "string" ? c.tool : null,
          mood: typeof c.mood === "string" ? c.mood : null,
          target: typeof c.target === "string" ? c.target : null,
        });
        return;
      }
      if (c.stream || c.message_id || c.bot_id) publishStream(c);
      if (!c.stream) {
        dispatcher?.kick();
        if (c.bot_id) hub.publish(c.user_id, { type: "bot", bot_id: c.bot_id });
        else hub.publish(c.user_id, { type: "bots" });
      }
    } catch {
      /* malformed payloads are ignored */
    }
  });
  listener.on("error", () => {});
  dispatcher?.start();
  app.addHook("onClose", async () => {
    await dispatcher?.stop();
    await listener.query("UNLISTEN *").catch(() => {});
    listener.release();
    await db.close();
  });

  app.get("/ws/device", { websocket: true }, (ws, req) => {
    let conn: DeviceConnection | undefined;
    let seen = 0;
    let lastMessageAt = Date.now();
    let validation: Promise<void> | undefined;
    const currentConnection = () =>
      conn &&
      ws.readyState === 1 &&
      !lifecycles.has(conn.deviceId) &&
      hub.device(conn.userId, conn.deviceId) === conn
        ? conn
        : undefined;

    const validateHeartbeat = () => {
      const current = currentConnection();
      if (!current || validation || Date.now() - seen <= 30000) return;
      seen = Date.now();
      validation = db
        .tx((tx) =>
          tx.one(
            "UPDATE devices SET last_seen_at=now() WHERE device_id=$1 AND key_version=$2 AND revoked_at IS NULL RETURNING device_id",
            [current.deviceId, current.keyVersion],
          ),
        )
        .then((active) => {
          if (!active && currentConnection() === current) hub.kick(current.deviceId);
        })
        .catch(() => {
          if (currentConnection() === current) ws.close(4401);
        })
        .finally(() => {
          validation = undefined;
        });
    };

    const heartbeat = setInterval(() => {
      if (!currentConnection()) return;
      if (Date.now() - lastMessageAt > 60000) ws.terminate();
      else validateHeartbeat();
    }, 15000);

    let connectionKeyVersion = -1;
    let queue = Promise.resolve();
    const ready = db
      .tx((tx) => device(tx, req.headers, "GET", "/ws/device", Buffer.alloc(0), s))
      .then(({ device: d, user: u }) =>
        lifecycle(d.device_id, async () => {
          if (ws.readyState !== 1) return;
          await db.tx(async (tx) => {
            const active = await tx.one(
              "UPDATE devices SET last_seen_at=now() WHERE device_id=$1 AND revoked_at IS NULL AND key_version=$2 RETURNING device_id",
              [d.device_id, d.key_version],
            );
            if (!active) {
              ws.close(4401);
              return;
            }
            if (ws.readyState !== 1) return;
            const previous = hub.device(u.user_id, d.device_id);
            if (previous) {
              hub.detach(previous);
              previous.close(4409);
            }
            if (ws.readyState !== 1) return;
            connectionKeyVersion = d.key_version;
            conn = {
              deviceId: d.device_id,
              keyVersion: d.key_version,
              userId: u.user_id,
              send: (m) => send(ws, m),
              close: (code) => ws.close(code),
            };
            lastMessageAt = Date.now();
            hub.attach(conn);
            send(ws, {
              type: "hello",
              user_id: u.user_id,
              device_id: d.device_id,
              node_protocol: NODE_PROTOCOL_VERSION,
            });
          });
        }),
      )
      .catch(() => ws.close(4401));

    ws.on("message", (raw) => {
      let m: Row;
      try {
        m = JSON.parse(raw.toString());
        if (!m || typeof m !== "object" || Array.isArray(m)) return;
      } catch {
        return;
      }
      if (m.type === "ping") {
        void ready
          .then(() => {
            if (!currentConnection()) return;
            lastMessageAt = Date.now();
            send(ws, { type: "pong" });
            validateHeartbeat();
          })
          .catch(() => {});
        return;
      }
      queue = queue
        .then(async () => {
          await ready;
          const current = currentConnection();
          if (!current) return;
          const active = await db.tx((tx) =>
            tx.one("SELECT 1 FROM devices WHERE device_id=$1 AND key_version=$2 AND revoked_at IS NULL", [
              current.deviceId,
              connectionKeyVersion,
            ]),
          );
          if (currentConnection() !== current) return;
          if (!active) {
            hub.kick(current.deviceId);
            return;
          }
          lastMessageAt = Date.now();

          if (m.type === "node_hello") {
            const protocol = m.protocol;
            if (protocol !== NODE_PROTOCOL_VERSION) {
              current.legacyProtocol = true;
              current.capabilities = [];
              send(ws, {
                type: "protocol_outdated",
                required_node_protocol: NODE_PROTOCOL_VERSION,
                message: "客户端版本过旧，请升级客户端以接入云端统一执行架构",
              });
              return;
            }
            current.legacyProtocol = false;
            current.nodeInfo = {
              protocol,
              platform: ["darwin", "win32", "linux"].includes(m.platform) ? m.platform : "darwin",
              arch: typeof m.arch === "string" ? m.arch.slice(0, 32) : undefined,
              libraryRoot: typeof m.library_root === "string" ? m.library_root.slice(0, 1000) : undefined,
              permissions: m.permissions && typeof m.permissions === "object" ? m.permissions : undefined,
            };
            current.capabilities = filterCapabilities(m.features);
            await db.tx((tx) =>
              tx.rows("UPDATE bot_automations SET next_wake_at=now() WHERE user_id=$1 AND status='waiting_device'", [
                current.userId,
              ]),
            );
            hub.publish(current.userId, { type: "presence", online: hub.online(current.userId), device_id: current.deviceId, device_online: true });
            dispatcher?.kick();
          } else if (m.type === "capabilities") {
            if (!current.nodeInfo && m.protocol === undefined) {
              current.legacyProtocol = true;
              current.capabilities = [];
              send(ws, {
                type: "protocol_outdated",
                required_node_protocol: NODE_PROTOCOL_VERSION,
                message: "客户端版本过旧，请升级客户端以接入云端统一执行架构",
              });
              return;
            }
            const features = filterCapabilities(m.features);
            const changed = JSON.stringify(current.capabilities) !== JSON.stringify(features);
            current.capabilities = features;
            if (changed) {
              hub.publish(current.userId, { type: "presence", online: hub.online(current.userId), device_id: current.deviceId, device_online: !current.legacyProtocol });
            }
            if (current.nodeInfo && m.permissions && typeof m.permissions === "object") {
              current.nodeInfo.permissions = m.permissions;
            }
            await db.tx((tx) =>
              tx.rows("UPDATE bot_automations SET next_wake_at=now() WHERE user_id=$1 AND status='waiting_device'", [
                current.userId,
              ]),
            );
            dispatcher?.kick();
          } else if (m.type === "node_takeover") {
            hub.onNodeTakeover?.(
              current.deviceId,
              Boolean(m.active),
              typeof m.reason === "string" ? m.reason.slice(0, 200) : undefined,
            );
          } else if (m.type === "node_progress") {
            hub.handleNodeProgress(current.deviceId, m);
          } else if (m.type === "node_rpc_result" || m.type === "rpc_result") {
            await db.tx(async (tx) => {
              const ok = await tx.one(
                "SELECT 1 FROM devices WHERE device_id=$1 AND key_version=$2 AND revoked_at IS NULL FOR SHARE",
                [current.deviceId, connectionKeyVersion],
              );
              if (ok && currentConnection() === current) hub.resolveRpc(current.deviceId, m);
            });
          }
        })
        .catch(() => {});
    });

    ws.on("close", () => {
      clearInterval(heartbeat);
      void ready
        .then(() => {
          if (!conn) return;
          const disconnected = conn;
          return lifecycle(disconnected.deviceId, async () => {
            hub.detach(disconnected);
          });
        })
        .catch(() => {});
    });
  });

  app.get("/ws/voice", { websocket: true }, (ws, req) => {
    if (!voice) return ws.close(1011);
    void voice.attach(ws, req).catch((error) => {
      send(ws, { type: "error", detail: error instanceof Error ? error.message : "语音通话没有接通" });
      try {
        ws.close(1011);
      } catch {
        /* already closed */
      }
    });
  });

  app.get("/ws/meeting", { websocket: true }, (ws, req) => {
    if (!meetings) return ws.close(1011);
    void meetings.attach(ws, req).catch((error) => {
      send(ws, { type: "error", detail: error instanceof Error ? error.message : "会议没有接通" });
      try {
        ws.close(1011);
      } catch {
        /* already closed */
      }
    });
  });

  app.get("/ws/events", { websocket: true }, (ws, req) => {
    let unsubscribe: (() => void) | undefined;
    const token = new URL(req.url, "http://x").searchParams.get("token");
    const headers = token ? { authorization: `Bearer ${token}` } : req.headers;
    db.tx((tx) => user(tx, headers, s))
      .then((u) => {
        if (ws.readyState !== 1) return;
        unsubscribe = hub.subscribe(u.user_id, (event) => send(ws, { type: "event", event }));
        send(ws, { type: "hello", user_id: u.user_id, device_online: hub.online(u.user_id) });
        void publicStreams(db, u.user_id, undefined, undefined, true)
          .then((frames) => {
            for (const event of frames) {
              send(ws, { type: "event", event });
              send(ws, {
                type: "event",
                event: {
                  type: "delta",
                  bot_id: event.bot_id,
                  message_id: event.message_id,
                  content: event.text,
                },
              });
            }
          })
          .catch(() => {});
      })
      .catch(() => ws.close(4401));
    ws.on("message", (raw) => {
      if (raw.toString().includes('"ping"')) send(ws, { type: "pong" });
    });
    ws.on("close", () => unsubscribe?.());
  });
}
