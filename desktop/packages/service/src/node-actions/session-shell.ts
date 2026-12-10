import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { commandShell } from '../platform.js';
import { powerShellArgs, windowsHelper } from '../windows.js';

export const RING_BUFFER_BYTES = 2 * 1024 * 1024; // 2 MiB per session
export const DEFAULT_YIELD_MS = 15_000;
export const ORPHAN_LEASE_MS = 15 * 60 * 1000;
export const EXITED_RETENTION_MS = 30 * 60 * 1000;

function shellPath() {
  if (process.platform === 'win32') return process.env.Path || process.env.PATH || '';
  const extra = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  return [...new Set([...(process.env.PATH ?? '').split(':').filter(Boolean), ...extra])].join(':');
}

interface CommandSession {
  id: string;
  runId?: string;
  cwd: string;
  child: ChildProcess;
  windows: boolean;
  chunks: { start: number; bytes: Buffer }[];
  baseOffset: number;
  totalBytes: number;
  exited: boolean;
  exitCode: number | null;
  timedOut: boolean;
  exitedAt?: number;
  lastTouchedAt: number;
  timer: NodeJS.Timeout;
  waiters: Set<() => void>;
  kill(): void;
}

export interface CommandExecResult {
  session_id: string;
  status: 'running' | 'exited';
  exit_code?: number | null;
  timed_out?: boolean;
  truncated_before?: number;
  output: string;
  next_offset: number;
}

/**
 * Stateful command session engine for the Thin Computer Node Daemon.
 * Short commands return immediately within `yieldMs`; long commands continue running
 * across WebSocket blips and can be incrementally read via `poll(sessionId, offset)`.
 */
export class SessionShellManager {
  private sessions = new Map<string, CommandSession>();
  private reaper: NodeJS.Timeout;

  constructor(
    private options: {
      ringBufferBytes?: number;
      orphanLeaseMs?: number;
      exitedRetentionMs?: number;
    } = {},
  ) {
    this.reaper = setInterval(() => this.reap(), 60_000);
    this.reaper.unref();
  }

  get activeCount() {
    let n = 0;
    for (const s of this.sessions.values()) if (!s.exited) n++;
    return n;
  }

  private get maxBuffer() {
    return this.options.ringBufferBytes ?? RING_BUFFER_BYTES;
  }

  private append(session: CommandSession, data: Buffer) {
    if (!data.length) return;
    const start = session.totalBytes;
    session.chunks.push({ start, bytes: data });
    session.totalBytes += data.length;
    while (session.totalBytes - session.baseOffset > this.maxBuffer && session.chunks.length > 0) {
      const head = session.chunks[0];
      const excess = session.totalBytes - session.baseOffset - this.maxBuffer;
      if (excess >= head.bytes.length) {
        session.baseOffset += head.bytes.length;
        session.chunks.shift();
      } else {
        head.bytes = head.bytes.subarray(excess);
        head.start += excess;
        session.baseOffset += excess;
        break;
      }
    }
    this.notifyWaiters(session);
  }

  private notifyWaiters(session: CommandSession) {
    if (!session.waiters.size) return;
    const list = [...session.waiters];
    session.waiters.clear();
    for (const fn of list) fn();
  }

  private readSlice(session: CommandSession, fromOffset = 0) {
    const effectiveFrom = Math.max(fromOffset, session.baseOffset);
    const truncatedBefore = fromOffset < session.baseOffset ? session.baseOffset : undefined;
    if (effectiveFrom >= session.totalBytes) {
      return { output: '', nextOffset: session.totalBytes, truncatedBefore };
    }
    const parts: Buffer[] = [];
    for (const chunk of session.chunks) {
      const chunkEnd = chunk.start + chunk.bytes.length;
      if (chunkEnd <= effectiveFrom) continue;
      if (chunk.start < effectiveFrom) {
        parts.push(chunk.bytes.subarray(effectiveFrom - chunk.start));
      } else {
        parts.push(chunk.bytes);
      }
    }
    return {
      output: Buffer.concat(parts).toString('utf8'),
      nextOffset: session.totalBytes,
      truncatedBefore,
    };
  }

  private waitForChange(session: CommandSession, waitMs: number, signal?: AbortSignal): Promise<void> {
    if (session.exited || waitMs <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        session.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      signal?.addEventListener('abort', done, { once: true });
      session.waiters.add(done);
    });
  }

  private waitForExit(session: CommandSession, waitMs: number, signal?: AbortSignal): Promise<void> {
    if (session.exited || waitMs <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let finished = false;
      const check = () => {
        if (session.exited) done();
        else if (!finished) session.waiters.add(check);
      };
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        session.waiters.delete(check);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      signal?.addEventListener('abort', done, { once: true });
      session.waiters.add(check);
    });
  }

  async exec(params: {
    sessionId?: string;
    runId?: string;
    command: string;
    cwd: string;
    yieldMs?: number;
    timeoutSeconds?: number;
    signal?: AbortSignal;
  }): Promise<CommandExecResult> {
    if (params.signal?.aborted) throw new Error('CANCELLED');
    const id = params.sessionId ?? randomUUID();
    const existing = this.sessions.get(id);
    if (existing) {
      return this.formatResult(existing, 0);
    }

    const windows = process.platform === 'win32';
    const env: NodeJS.ProcessEnv = { ...process.env, PI_BOT_LIBRARY: params.cwd };
    if (!windows) env.PATH = shellPath();
    const shell = commandShell();
    const timeoutMs = Math.min(600, Math.max(1, params.timeoutSeconds ?? 120)) * 1000;
    const yieldMs = Math.min(timeoutMs, Math.max(100, params.yieldMs ?? DEFAULT_YIELD_MS));

    const child = spawn(
      windows ? windowsHelper() : shell,
      windows ? ['run', shell, ...powerShellArgs(params.command)] : ['-c', params.command],
      {
        cwd: params.cwd,
        env,
        detached: !windows,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.stdin?.on('error', () => {});

    const killProcess = () => {
      if (windows) {
        child.stdin?.end();
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        return;
      }
      try {
        if (child.pid) process.kill(-child.pid, 'SIGTERM');
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
      }, 1500).unref();
    };

    const session: CommandSession = {
      id,
      runId: params.runId,
      cwd: params.cwd,
      child,
      windows,
      chunks: [],
      baseOffset: 0,
      totalBytes: 0,
      exited: false,
      exitCode: null,
      timedOut: false,
      lastTouchedAt: Date.now(),
      timer: setTimeout(() => {
        session.timedOut = true;
        killProcess();
      }, timeoutMs),
      waiters: new Set(),
      kill: killProcess,
    };
    session.timer.unref();
    this.sessions.set(id, session);

    child.stdout?.on('data', (b: Buffer) => this.append(session, b));
    child.stderr?.on('data', (b: Buffer) => this.append(session, b));

    let spawnError: Error | undefined;
    child.once('error', (err) => {
      spawnError = err;
      clearTimeout(session.timer);
      session.exited = true;
      session.exitedAt = Date.now();
      this.notifyWaiters(session);
    });
    child.once('close', (code) => {
      clearTimeout(session.timer);
      session.exited = true;
      session.exitCode = code ?? null;
      session.exitedAt = Date.now();
      this.notifyWaiters(session);
    });

    const onExplicitAbort = () => {
      // Explicit cancellation (from `node_cancel` / user `cancel_task`) kills the process.
      killProcess();
    };
    params.signal?.addEventListener('abort', onExplicitAbort, { once: true });
    try {
      await this.waitForExit(session, yieldMs, params.signal);
    } finally {
      params.signal?.removeEventListener('abort', onExplicitAbort);
    }

    if (spawnError) {
      this.sessions.delete(id);
      throw new Error('命令无法启动');
    }
    if (params.signal?.aborted) {
      killProcess();
      throw new Error('CANCELLED');
    }
    session.lastTouchedAt = Date.now();
    return this.formatResult(session, 0);
  }

  async poll(params: {
    sessionId: string;
    offset?: number;
    waitMs?: number;
    stdin?: string;
    kill?: boolean;
    signal?: AbortSignal;
  }): Promise<CommandExecResult> {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      throw new Error(`命令会话 ${params.sessionId} 不存在或已过期清理`);
    }
    session.lastTouchedAt = Date.now();
    if (typeof params.stdin === 'string' && params.stdin.length > 0 && !session.exited && !session.windows) {
      session.child.stdin?.write(params.stdin);
    }
    if (params.kill && !session.exited) {
      session.kill();
      await this.waitForExit(session, Math.min(5000, params.waitMs ?? 3000), params.signal);
    } else {
      const from = params.offset ?? 0;
      if (!session.exited && session.totalBytes <= from && (params.waitMs ?? 10_000) > 0) {
        await this.waitForChange(session, params.waitMs ?? 10_000, params.signal);
      }
    }
    session.lastTouchedAt = Date.now();
    return this.formatResult(session, params.offset ?? 0);
  }

  private formatResult(session: CommandSession, offset: number): CommandExecResult {
    const slice = this.readSlice(session, offset);
    return {
      session_id: session.id,
      status: session.exited ? 'exited' : 'running',
      ...(session.exited ? { exit_code: session.exitCode, timed_out: session.timedOut } : {}),
      ...(slice.truncatedBefore !== undefined ? { truncated_before: slice.truncatedBefore } : {}),
      output: slice.output,
      next_offset: slice.nextOffset,
    };
  }

  releaseRun(runId: string) {
    for (const session of this.sessions.values()) {
      if (session.runId === runId && !session.exited) {
        session.kill();
      }
    }
  }

  reap(now = Date.now()) {
    const orphanLease = this.options.orphanLeaseMs ?? ORPHAN_LEASE_MS;
    const retention = this.options.exitedRetentionMs ?? EXITED_RETENTION_MS;
    for (const [id, session] of this.sessions) {
      if (!session.exited && now - session.lastTouchedAt > orphanLease) {
        session.kill();
      } else if (session.exited && session.exitedAt && now - session.exitedAt > retention) {
        this.sessions.delete(id);
      }
    }
  }

  async stopAll() {
    clearInterval(this.reaper);
    const exits: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      if (!session.exited) {
        session.kill();
        exits.push(this.waitForExit(session, 2000));
      }
    }
    await Promise.all(exits);
    this.sessions.clear();
  }
}
