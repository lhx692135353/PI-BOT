import { errorInfo, RuntimeError } from "@pi-bot/runtime-contracts";
import { randomUUID } from "node:crypto";
import { HttpError, type Row } from "./db.js";

export interface NodeHelloInfo {
  protocol: number;
  platform: "darwin" | "win32" | "linux";
  arch?: string;
  libraryRoot?: string;
  permissions?: {
    screenRecording?: "granted" | "denied" | "not_determined";
    accessibility?: "granted" | "denied" | "not_determined";
  };
}

export interface DeviceConnection {
  deviceId: string;
  userId: string;
  capabilities?: string[];
  nodeInfo?: NodeHelloInfo;
  legacyProtocol?: boolean;
  keyVersion?: number;
  send(message: Row): void;
  close(code: number): void;
}

export type CallPhase = "connecting" | "listening" | "speaking" | "thinking" | "ended";
export type UserEvent =
  | { type: "bot"; bot_id: string }
  | { type: "stream"; bot_id: string; message_id: string; run_id: string; stream_id: string; seq: number; offset: number; reset: boolean; text: string; status: string; message: Row }
  | { type: "delta"; bot_id: string; message_id: string; content: string }
  | { type: "presence"; online: boolean; device_id: string; device_online: boolean }
  | { type: "bots" }
  | { type: "activity"; bot_id: string; run_id: string; tool: string | null; mood: string | null; target?: string | null }
  | { type: "call"; bot_id: string; call_id: string; phase: CallPhase; reason?: string }
  | { type: "meeting_capture"; ticket: string; meeting_id: string; bot_id: string; mode: "live" | "minutes"; device_id: string };

type Pending = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  deviceId: string;
  isNodeRpc?: boolean;
  onProgress?: (event: Row) => void;
  cleanup?: () => void;
};

export const DEFAULT_RECONNECT_GRACE_MS = 15_000;

/**
 * Live computer node connections and user event fan-out for this API process.
 * The API runs as a single replica because device sockets terminate here.
 */
export class Hub {
  prepareRemote?: (userId: string) => Promise<void>;
  remotePreflight?: (env: Row, slug: string, paths: string[]) => Promise<boolean>;
  onNodeTakeover?: (deviceId: string, active: boolean, reason?: string) => void;

  private devices = new Map<string, DeviceConnection>();
  private disconnectedAt = new Map<string, number>();
  private reconnectWaiters = new Map<string, Set<(conn: DeviceConnection | undefined) => void>>();
  private approvalWaiters = new Map<string, Set<(status: "approved" | "rejected") => void>>();
  private listeners = new Map<string, Set<(event: UserEvent) => void>>();
  private pending = new Map<string, Pending>();

  attach(conn: DeviceConnection) {
    const previous = this.devices.get(conn.deviceId);
    if (previous && previous !== conn) {
      this.detach(previous);
      previous.close(4409);
    }
    this.disconnectedAt.delete(conn.deviceId);
    this.devices.set(conn.deviceId, conn);
    const waiters = this.reconnectWaiters.get(conn.deviceId);
    if (waiters) {
      this.reconnectWaiters.delete(conn.deviceId);
      for (const resolve of waiters) {
        try {
          resolve(conn);
        } catch {
          /* ignore individual waiter error */
        }
      }
    }
    this.publish(conn.userId, { type: "presence", online: true, device_id: conn.deviceId, device_online: true });
  }

  detach(conn: DeviceConnection) {
    if (this.devices.get(conn.deviceId) !== conn) return false;
    this.devices.delete(conn.deviceId);
    this.disconnectedAt.set(conn.deviceId, Date.now());
    for (const [id, p] of this.pending) {
      if (p.deviceId === conn.deviceId) {
        clearTimeout(p.timer);
        p.cleanup?.();
        this.pending.delete(id);
        if (p.isNodeRpc) {
          p.reject(
            new RuntimeError({
              code: "transport_closed",
              scope: "device",
              retryable: true,
              outcome: "unknown",
              message: "电脑连接中断",
            }),
          );
        } else {
          p.reject(new HttpError(503, "电脑已离线，资料库不可用"));
        }
      }
    }
    this.publish(conn.userId, { type: "presence", online: this.online(conn.userId), device_id: conn.deviceId, device_online: false });
    return true;
  }

  recentlyDisconnected(deviceId: string, graceMs = DEFAULT_RECONNECT_GRACE_MS) {
    const at = this.disconnectedAt.get(deviceId);
    return at !== undefined && Date.now() - at <= graceMs;
  }

  waitForDevice(
    userId: string,
    deviceId: string,
    graceMs = DEFAULT_RECONNECT_GRACE_MS,
    signal?: AbortSignal,
  ): Promise<DeviceConnection | undefined> {
    const existing = this.device(userId, deviceId);
    if (existing) return Promise.resolve(existing);
    const at = this.disconnectedAt.get(deviceId);
    if (at === undefined) return Promise.resolve(undefined);
    const remaining = graceMs - (Date.now() - at);
    if (remaining <= 0) return Promise.resolve(undefined);
    if (signal?.aborted) return Promise.resolve(undefined);
    return new Promise<DeviceConnection | undefined>((resolve) => {
      let set = this.reconnectWaiters.get(deviceId);
      if (!set) this.reconnectWaiters.set(deviceId, (set = new Set()));
      const finish = (conn: DeviceConnection | undefined) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        set?.delete(finish);
        if (set && !set.size) this.reconnectWaiters.delete(deviceId);
        resolve(conn?.userId === userId ? conn : undefined);
      };
      const onAbort = () => finish(undefined);
      const timer = setTimeout(() => finish(undefined), remaining);
      signal?.addEventListener("abort", onAbort, { once: true });
      set.add(finish);
    });
  }

  device(userId: string, deviceId?: string | null) {
    const conn = deviceId ? this.devices.get(deviceId) : undefined;
    return conn?.userId === userId ? conn : undefined;
  }

  online(userId: string) {
    return [...this.devices.values()].some((conn) => conn.userId === userId);
  }

  capableUsers(feature: string) {
    return [...this.devices.values()]
      .filter((conn) => conn.capabilities?.includes(feature))
      .map((conn) => conn.userId);
  }

  capableDevices(feature: string) {
    return [...this.devices.values()]
      .filter((conn) => conn.capabilities?.includes(feature))
      .map((conn) => conn.deviceId);
  }

  count() {
    return this.devices.size;
  }

  kick(deviceId: string) {
    this.disconnectedAt.delete(deviceId);
    const waiters = this.reconnectWaiters.get(deviceId);
    if (waiters) {
      this.reconnectWaiters.delete(deviceId);
      for (const resolve of waiters) resolve(undefined);
    }
    const conn = this.devices.get(deviceId);
    if (conn) {
      this.detach(conn);
      this.disconnectedAt.delete(deviceId);
      conn.close(4401);
    }
  }

  rpc(userId: string, method: string, params: Row, timeoutMs: number, deviceId?: string | null) {
    const conn = this.device(userId, deviceId);
    if (!conn) return Promise.reject(new HttpError(503, "电脑离线，资料库不可用"));
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HttpError(504, "电脑响应超时，请稍后重试"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, deviceId: conn.deviceId });
      conn.send({ type: "rpc", id, method, params });
    });
  }

  nodeRpc(
    userId: string,
    deviceId: string,
    request: {
      operation_id?: string;
      action: string;
      slug?: string;
      args?: Row;
      approved_grants?: { path: string; access: "read" | "write" | "execute" }[];
    },
    options: {
      timeoutMs: number;
      signal?: AbortSignal;
      onProgress?: (event: Row) => void;
    },
  ): Promise<any> {
    const conn = this.device(userId, deviceId);
    if (!conn) {
      return Promise.reject(
        new RuntimeError({
          code: "node_offline",
          scope: "device",
          retryable: true,
          outcome: "not_started",
          message: "目标电脑当前不在线",
        }),
      );
    }
    if (conn.legacyProtocol) {
      return Promise.reject(
        new RuntimeError({
          code: "unsupported",
          scope: "device",
          retryable: false,
          outcome: "not_started",
          message: "该电脑客户端版本过旧，请升级客户端以接入云端统一节点协议",
        }),
      );
    }
    if (options.signal?.aborted) {
      return Promise.reject(
        new RuntimeError({
          code: "cancelled",
          scope: "device",
          retryable: false,
          outcome: "not_started",
          message: "操作已取消",
        }),
      );
    }
    const id = randomUUID();
    const operationId = request.operation_id ?? id;
    return new Promise<any>((resolve, reject) => {
      const onAbort = () => {
        const p = this.pending.get(id);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(id);
        const live = this.device(userId, deviceId);
        if (live === conn) {
          conn.send({ type: "node_cancel", id, operation_id: operationId });
        }
        reject(
          new RuntimeError({
            code: "cancelled",
            scope: "device",
            retryable: false,
            outcome: "unknown",
            message: "操作已取消",
          }),
        );
      };
      const cleanup = () => options.signal?.removeEventListener("abort", onAbort);
      const timer = setTimeout(() => {
        cleanup();
        this.pending.delete(id);
        if (this.device(userId, deviceId) === conn) {
          conn.send({ type: "node_cancel", id, operation_id: operationId });
        }
        reject(
          new RuntimeError({
            code: "timeout",
            scope: "device",
            retryable: true,
            outcome: "unknown",
            message: "电脑执行操作超时",
          }),
        );
      }, options.timeoutMs);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        deviceId: conn.deviceId,
        isNodeRpc: true,
        onProgress: options.onProgress,
        cleanup,
      });
      conn.send({
        type: "node_rpc",
        id,
        operation_id: operationId,
        action: request.action,
        slug: request.slug,
        args: request.args ?? {},
        approved_grants: request.approved_grants ?? [],
      });
    });
  }

  handleNodeProgress(deviceId: string, message: Row) {
    const p = this.pending.get(message.id);
    if (!p || p.deviceId !== deviceId || !p.isNodeRpc) return;
    if (message.event && typeof message.event === "object") {
      try {
        p.onProgress?.(message.event as Row);
      } catch {
        /* ignore progress listener failures */
      }
    }
  }

  resolveRpc(deviceId: string, message: Row) {
    const p = this.pending.get(message.id);
    if (!p || p.deviceId !== deviceId) return;
    clearTimeout(p.timer);
    p.cleanup?.();
    this.pending.delete(message.id);
    if (message.ok) {
      p.resolve(message.result);
    } else if (p.isNodeRpc) {
      const info = errorInfo(message) ?? {
        code: "internal" as const,
        scope: "device",
        retryable: false,
        outcome: "failed" as const,
        message: typeof message.error === "string" ? message.error.slice(0, 400) : "电脑操作失败",
      };
      p.reject(new RuntimeError(info));
    } else {
      p.reject(
        Object.assign(
          new HttpError(
            400,
            typeof message.error === "string" ? message.error.slice(0, 300) : "电脑无法完成请求",
          ),
          { info: errorInfo(message) ?? new HttpError(400, "电脑无法完成请求").info },
        ),
      );
    }
  }

  resolveNodeRpc(deviceId: string, message: Row) {
    this.resolveRpc(deviceId, message);
  }

  waitApproval(
    approvalId: string,
    expiresAt: Date,
    signal?: AbortSignal,
  ): Promise<"approved" | "rejected" | "expired"> {
    const ttl = expiresAt.getTime() - Date.now();
    if (ttl <= 0) return Promise.resolve("expired");
    if (signal?.aborted) return Promise.reject(new Error("操作已取消"));
    return new Promise((resolve, reject) => {
      let set = this.approvalWaiters.get(approvalId);
      if (!set) this.approvalWaiters.set(approvalId, (set = new Set()));
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        set?.delete(onDecided);
        if (set && !set.size) this.approvalWaiters.delete(approvalId);
      };
      const onDecided = (status: "approved" | "rejected") => {
        cleanup();
        resolve(status);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("操作已取消"));
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve("expired");
      }, ttl);
      signal?.addEventListener("abort", onAbort, { once: true });
      set.add(onDecided);
    });
  }

  resolveApproval(approvalId: string, status: "approved" | "rejected") {
    const set = this.approvalWaiters.get(approvalId);
    if (!set) return;
    this.approvalWaiters.delete(approvalId);
    for (const fn of set) {
      try {
        fn(status);
      } catch {
        /* ignore */
      }
    }
  }

  subscribe(userId: string, listener: (event: UserEvent) => void) {
    let set = this.listeners.get(userId);
    if (!set) this.listeners.set(userId, (set = new Set()));
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (!set!.size) this.listeners.delete(userId);
    };
  }

  hasSubscribers(userId: string) {
    return !!this.listeners.get(userId)?.size || [...this.devices.values()].some((c) => c.userId === userId);
  }

  publish(userId: string, event: UserEvent) {
    for (const listener of this.listeners.get(userId) ?? []) {
      try {
        listener(event);
      } catch {
        /* one broken socket must not stop fan-out */
      }
    }
    for (const conn of this.devices.values()) if (conn.userId === userId) conn.send({ type: "event", event });
  }
}
