import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface, type Interface } from 'node:readline';

export interface LiveHelperEvent {
  event: 'ready' | 'double_esc';
  timestampMs?: number;
  version?: number;
}

interface PendingCall {
  resolve: (value: any) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export function liveDesktopHelperPath(): string | undefined {
  if (process.env.PI_BOT_LIVE_DESKTOP_HELPER && existsSync(process.env.PI_BOT_LIVE_DESKTOP_HELPER)) {
    return process.env.PI_BOT_LIVE_DESKTOP_HELPER;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, 'live-desktop'),
    resolve(here, '../../../../native/dist/live-desktop'),
    resolve(here, '../../../native/dist/live-desktop'),
  ];
  return candidates.find((p) => existsSync(p));
}

/**
 * Persistent JSONL bridge to the macOS `live-desktop` Swift helper.
 * Automatically spawns on demand and cleans up pending calls on crash/exit.
 */
export class LiveDesktopBridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: Interface | null = null;
  private pending = new Map<string, PendingCall>();
  private onEvent?: (event: LiveHelperEvent) => void;

  constructor(options: { onEvent?: (event: LiveHelperEvent) => void } = {}) {
    this.onEvent = options.onEvent;
  }

  isAvailable(): boolean {
    return process.platform === 'darwin' && Boolean(liveDesktopHelperPath());
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    const bin = liveDesktopHelperPath();
    if (!bin) {
      throw new Error('缺少 macOS LiveDesktop 原生辅助组件（live-desktop）');
    }
    const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    const rl = createInterface({ input: child.stdout });
    this.rl = rl;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: any;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (parsed.event) {
        this.onEvent?.(parsed as LiveHelperEvent);
        return;
      }
      const id = typeof parsed.id === 'string' ? parsed.id : '';
      const entry = this.pending.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      if (parsed.ok) entry.resolve(parsed);
      else entry.reject(new Error(parsed.error || 'LiveDesktop 原生操作失败'));
    });

    const failAll = (msg: string) => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(msg));
      }
      this.pending.clear();
      this.rl?.close();
      this.rl = null;
      this.child = null;
    };

    child.once('error', (err) => failAll(err.message));
    child.once('close', (code) => failAll(`LiveDesktop 辅助进程已退出 (${code ?? 'unknown'})`));
    child.stdin.on('error', () => {});
    return child;
  }

  call<T = any>(payload: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    const child = this.ensureStarted();
    const id = randomUUID();
    return new Promise<T>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LiveDesktop 指令超时（${String(payload.op ?? 'unknown')}）`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject, timer });
      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
    });
  }

  async close(): Promise<void> {
    if (!this.child) return;
    try {
      await this.call({ op: 'shutdown' }, 1500);
    } catch {
      try {
        this.child?.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
    this.rl?.close();
    this.rl = null;
    this.child = null;
  }
}
