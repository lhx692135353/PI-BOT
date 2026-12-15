import { errorInfo, httpErrorInfo, NODE_PROTOCOL_VERSION, RuntimeError } from '@pi-bot/runtime-contracts';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, relative, resolve, sep } from 'node:path';
import { libraryDir, listDir, OutsideError, preflightLibrary, previewList, previewRead, Sandbox } from './library.js';
import { changedSince, LibraryMirror, syncNote, type MirrorUploader } from './library-sync.js';
import { NodeBrowserManager } from './node-actions/browser.js';
import { detectCodingCliCapabilities, executeCodingCli, type CodingCliEngine } from './node-actions/coding-cli.js';
import { DesktopController, type DesktopPermissions } from './node-actions/desktop-control.js';
import { LiveDesktopManager } from './live-desktop/manager.js';
import { SessionShellManager } from './node-actions/session-shell.js';
import { isPhoneAdbCommand, PhoneAdb } from './phone.js';
import { deviceResources } from './resource-lock.js';

const READ_LIMIT = 256 * 1024;
const BYTES_LIMIT = 10 * 1024 * 1024;
const SKIP = new Set(['.git', 'node_modules', '.DS_Store', '.Trash']);
const OPERATION_CACHE_TTL_MS = 10 * 60 * 1000;

interface OperationRecord {
  state: 'running' | 'completed' | 'failed';
  result?: unknown;
  error?: string;
  promise?: Promise<unknown>;
  controller?: AbortController;
  updatedAt: number;
}

export interface NodeDaemonOptions {
  dataDir: string;
  libraryRoot: string;
  phoneConfigPath?: string;
  send(message: Record<string, unknown>): void;
  uploadMirror?: MirrorUploader;
  onGuiStateChange?(state: { active: boolean; takeover: boolean; reason?: string }): void;
}

function looksBinary(buffer: Buffer) {
  return buffer.subarray(0, 8000).includes(0);
}

function globRegex(glob: string) {
  return new RegExp(
    '^' +
      glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\/?/g, '\u0000')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/\u0000/g, '.*') +
      '$',
  );
}

/**
 * Thin Computer Node Daemon: turns a macOS / Windows / Linux computer into an equipped
 * peripheral node for the Cloud Agent Harness without running any LLM loop locally.
 */
export class NodeDaemon {
  readonly shell = new SessionShellManager();
  readonly browser: NodeBrowserManager;
  readonly desktop = new DesktopController();
  readonly liveDesktop: LiveDesktopManager;

  private operations = new Map<string, OperationRecord>();
  private mirrors = new Map<string, LibraryMirror>();
  private activeGuiOps = new Set<AbortController>();
  private activePhoneOps = new Set<AbortController>();
  private takeover = false;
  private takeoverReason?: string;
  private phoneSuspended = false;
  private pruneTimer: NodeJS.Timeout;

  constructor(private o: NodeDaemonOptions) {
    this.browser = new NodeBrowserManager(o.dataDir);
    this.liveDesktop = new LiveDesktopManager({
      desktop: this.desktop,
      onEmergencyStop: (reason) => this.setTakeover(true, reason),
    });
    this.pruneTimer = setInterval(() => this.pruneOperations(), 60_000);
    this.pruneTimer.unref();
  }

  get takeoverActive() {
    return this.takeover;
  }

  suspendPhoneCommands() {
    this.phoneSuspended = true;
    for (const ctrl of this.activePhoneOps) ctrl.abort();
    this.activePhoneOps.clear();
  }

  resumePhoneCommands() {
    this.phoneSuspended = false;
  }

  setTakeover(active: boolean, reason?: string) {
    this.takeover = active;
    this.takeoverReason = reason;
    if (active) {
      for (const ctrl of this.activeGuiOps) ctrl.abort();
      this.activeGuiOps.clear();
      this.liveDesktop.pause(reason ?? '已开启人工接管暂停');
    } else if (this.liveDesktop.sessionState.paused) {
      this.liveDesktop.configureSession({ action: 'resume' });
    }
    this.o.send({ type: 'node_takeover', active, reason });
    this.o.onGuiStateChange?.({ active: this.activeGuiOps.size > 0, takeover: this.takeover, reason });
  }

  async buildHello(extraFeatures: string[] = []): Promise<{
    type: 'node_hello';
    protocol: number;
    platform: string;
    arch: string;
    library_root: string;
    features: string[];
    permissions?: DesktopPermissions;
  }> {
    const desktopStatus = await this.liveDesktop.status();
    const features = new Set<string>([
      'always-on-v1',
      'files',
      'shell',
      'session-shell-v1',
      'preflight-v1',
      ...detectCodingCliCapabilities(),
      ...extraFeatures,
    ]);
    if (this.browser.isAvailable()) features.add('browser');
    if (desktopStatus.available) features.add('desktop');
    if (desktopStatus.available && desktopStatus.persistent) features.add('live-desktop-v1');
    return {
      type: 'node_hello',
      protocol: NODE_PROTOCOL_VERSION,
      platform: process.platform,
      arch: process.arch,
      library_root: this.o.libraryRoot,
      features: [...features],
      permissions: desktopStatus.permissions,
    };
  }

  private mirrorFor(slug: string, root: string): LibraryMirror | undefined {
    if (!this.o.uploadMirror) return undefined;
    let m = this.mirrors.get(slug);
    if (!m) {
      m = new LibraryMirror({ slug, root, upload: this.o.uploadMirror });
      this.mirrors.set(slug, m);
    }
    return m;
  }

  private async sandboxFor(
    slug: string,
    grants: { path: string; access: 'read' | 'write' | 'execute' }[] = [],
  ) {
    const root = await libraryDir(this.o.libraryRoot, slug);
    const sandbox = new Sandbox(root);
    for (const g of grants) {
      if (g?.path && ['read', 'write', 'execute'].includes(g.access)) {
        await sandbox.allow(g.path, g.access).catch(() => {});
      }
    }
    return sandbox;
  }

  cancelOperation(operationId: string) {
    const op = this.operations.get(operationId);
    op?.controller?.abort();
  }

  /** Handle a `node_rpc` message from `/ws/device` and send `node_rpc_result`. */
  async handleNodeRpc(message: Record<string, any>) {
    const id = String(message.id ?? '');
    const operationId = String(message.operation_id ?? id);
    const action = String(message.action ?? '');
    const slug = typeof message.slug === 'string' ? message.slug : '';
    const args = (message.args && typeof message.args === 'object' ? message.args : {}) as Record<string, any>;
    const grants = Array.isArray(message.approved_grants) ? message.approved_grants : [];

    try {
      let result: unknown;
      if (action === 'operation_status') {
        const rec = this.operations.get(String(args.target_operation_id ?? args.operation_id ?? ''));
        result = rec
          ? { state: rec.state, result: rec.result, error: rec.error }
          : { state: 'unknown' };
      } else if (action === 'operation_wait') {
        const rec = this.operations.get(String(args.target_operation_id ?? args.operation_id ?? ''));
        if (!rec) throw new Error('操作记录不存在');
        if (rec.promise) result = await rec.promise;
        else if (rec.state === 'completed') result = rec.result;
        else throw new Error(rec.error || '操作失败');
      } else if (action === 'release_run') {
        if (typeof args.run_id === 'string') this.shell.releaseRun(args.run_id);
        result = { ok: true };
      } else {
        const controller = new AbortController();
        const promise = this.executeAction(
          action,
          slug,
          args,
          grants,
          controller.signal,
          (event) => this.o.send({ type: 'node_progress', id, event }),
        );
        const record: OperationRecord = {
          state: 'running',
          promise,
          controller,
          updatedAt: Date.now(),
        };
        this.operations.set(operationId, record);
        try {
          result = await promise;
          record.state = 'completed';
          record.result = result;
          record.promise = undefined;
          record.controller = undefined;
          record.updatedAt = Date.now();
        } catch (err) {
          record.state = 'failed';
          record.error = err instanceof Error ? err.message : '操作失败';
          record.promise = undefined;
          record.controller = undefined;
          record.updatedAt = Date.now();
          throw err;
        }
      }
      this.o.send({ type: 'node_rpc_result', id, ok: true, result });
    } catch (error) {
      const cancelled = error instanceof Error && error.message === 'CANCELLED';
      const outside = error instanceof OutsideError;
      const missing = (error as NodeJS.ErrnoException)?.code === 'ENOENT';
      const msg = error instanceof Error ? error.message : '节点操作失败';
      const info =
        errorInfo(error) ??
        (cancelled
          ? { code: 'cancelled' as const, scope: 'device', retryable: false, outcome: 'failed' as const, message: '操作已取消' }
          : outside
            ? { code: 'forbidden' as const, scope: 'device', retryable: false, outcome: 'not_started' as const, message: msg }
            : missing
              ? httpErrorInfo(404, '文件不存在', 'device')
              : { code: 'internal' as const, scope: 'device', retryable: false, outcome: 'failed' as const, message: msg });
      this.o.send({ type: 'node_rpc_result', id, ok: false, error: msg, error_info: info });
    }
  }

  private async executeAction(
    action: string,
    slug: string,
    args: Record<string, any>,
    grants: { path: string; access: 'read' | 'write' | 'execute' }[],
    signal: AbortSignal,
    onProgress: (event: Record<string, unknown>) => void,
  ): Promise<unknown> {
    if (action === 'preflight') {
      return preflightLibrary(
        this.o.libraryRoot,
        slug,
        Array.isArray(args.paths) ? args.paths.map(String) : ['../invalid'],
      );
    }

    const sandbox = await this.sandboxFor(slug, grants);

    if (action === 'validate_approval') {
      const full = await sandbox.canonical(String(args.path ?? ''));
      if (full === parse(full).root || full === resolve(homedir())) {
        throw new Error('请指定具体资源路径，不能授权整个磁盘或整个用户主目录');
      }
      const info = await stat(full).catch(() => null);
      if (args.access === 'read' && !info) {
        throw new Error('读取授权需要已存在的文件或目录');
      }
      return {
        path: full,
        resource_type: info?.isDirectory() ? 'directory' : 'file',
      };
    }

    if (action === 'list_files') {
      const dir = await sandbox.resolve(args.path ?? '.', { mustExist: true, access: 'read' });
      const entries = await listDir(dir);
      return {
        path: sandbox.display(dir),
        canonical_path: dir,
        entries,
      };
    }

    if (action === 'read_file') {
      const file = await sandbox.resolve(String(args.path), { mustExist: true, access: 'read' });
      return deviceResources.run({ kind: 'file', path: file, mode: 'read' }, signal, async () => {
        const s = await stat(file);
        if (!s.isFile()) throw new Error('目标不是普通文件');
        if (s.size > 4_000_000) throw new Error('文本文件超过 4MB，请分段或用命令处理');
        const buffer = await readFile(file);
        if (looksBinary(buffer)) throw new Error('这是二进制文件，不能按 UTF-8 文本直接读取');
        let content = buffer.toString('utf8');
        if (args.offset || args.limit) {
          const lines = content.split('\n');
          const start = Math.max(0, (Number(args.offset) || 1) - 1);
          content = lines.slice(start, start + (Number(args.limit) || 2000)).join('\n');
        }
        const truncated = content.length > READ_LIMIT;
        return {
          path: sandbox.display(file),
          canonical_path: file,
          content: truncated ? content.slice(0, READ_LIMIT) : content,
          truncated,
        };
      });
    }

    if (action === 'search_files') {
      const dir = await sandbox.resolve(args.path ?? '.', { mustExist: true, access: 'read' });
      let regex: RegExp;
      try {
        regex = new RegExp(String(args.pattern), 'i');
      } catch {
        regex = new RegExp(String(args.pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      }
      const filter = args.glob ? globRegex(String(args.glob)) : null;
      const matches: string[] = [];
      const budget = { files: 5000 };
      const walk = async (cur: string): Promise<boolean> => {
        if (signal.aborted) throw new Error('CANCELLED');
        for (const entry of await readdir(cur, { withFileTypes: true }).catch(() => [])) {
          if (matches.length >= 100) return false;
          if (SKIP.has(entry.name) || budget.files <= 0) continue;
          const full = join(cur, entry.name);
          if (entry.isDirectory()) {
            if (!(await walk(full))) return false;
          } else if (entry.isFile()) {
            budget.files--;
            const rel = relative(dir, full).split(sep).join('/');
            if (filter && !filter.test(rel) && !filter.test(basename(full))) continue;
            if (regex.test(rel)) matches.push(`${rel}（文件名匹配）`);
            if (matches.length >= 100) return false;
            const s = await stat(full).catch(() => null);
            if (!s || s.size > 1_000_000) continue;
            const buf = await readFile(full).catch(() => null);
            if (!buf || looksBinary(buf)) continue;
            const lines = buf.toString('utf8').split('\n');
            for (let i = 0; i < lines.length && matches.length < 100; i++) {
              if (regex.test(lines[i])) matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
            }
          }
        }
        return matches.length < 100;
      };
      await walk(dir);
      return { path: sandbox.display(dir), canonical_path: dir, matches };
    }

    if (action === 'write_file') {
      const file = await sandbox.resolve(String(args.path), { access: 'write' });
      const res = await deviceResources.run({ kind: 'file', path: file, mode: 'write' }, signal, async () => {
        await mkdir(dirname(file), { recursive: true });
        const tmp = `${file}.${randomUUID()}.tmp`;
        await writeFile(tmp, String(args.content ?? ''), 'utf8');
        await rename(tmp, file);
        return {
          path: sandbox.display(file),
          canonical_path: file,
          bytes: Buffer.byteLength(String(args.content ?? ''), 'utf8'),
        };
      });
      const mirror = this.mirrorFor(slug, sandbox.root);
      const note = mirror ? syncNote(await mirror.push([file])) : '';
      return note ? { ...res, sync: note } : res;
    }

    if (action === 'edit_file') {
      const file = await sandbox.resolve(String(args.path), { mustExist: true, access: 'write' });
      const res = await deviceResources.run({ kind: 'file', path: file, mode: 'write' }, signal, async () => {
        const content = await readFile(file, 'utf8');
        const oldText = String(args.old_text);
        const newText = String(args.new_text ?? '');
        const count = content.split(oldText).length - 1;
        if (!count) throw new Error('找不到 old_text，请先读取文件确认原文');
        if (count > 1 && !args.replace_all) {
          throw new Error(`old_text 出现了 ${count} 次，请提供更多上下文使其唯一，或设置 replace_all=true`);
        }
        const updated = args.replace_all
          ? content.split(oldText).join(newText)
          : content.replace(oldText, () => newText);
        const tmp = `${file}.${randomUUID()}.tmp`;
        await writeFile(tmp, updated, 'utf8');
        await rename(tmp, file);
        return {
          path: sandbox.display(file),
          canonical_path: file,
          replacements: args.replace_all ? count : 1,
        };
      });
      const mirror = this.mirrorFor(slug, sandbox.root);
      const note = mirror ? syncNote(await mirror.push([file])) : '';
      return note ? { ...res, sync: note } : res;
    }

    if (action === 'file_read_bytes') {
      const file = await sandbox.resolve(String(args.path), { mustExist: true, access: 'read' });
      return deviceResources.run({ kind: 'file', path: file, mode: 'read' }, signal, async () => {
        const s = await stat(file);
        if (!s.isFile()) throw new Error('不是普通文件');
        if (s.size > BYTES_LIMIT) throw new Error('文件超过 10 MiB');
        const bytes = await readFile(file);
        return {
          path: sandbox.display(file),
          canonical_path: file,
          size: bytes.length,
          base64: bytes.toString('base64'),
        };
      });
    }

    if (action === 'file_write_bytes') {
      const file = await sandbox.resolve(String(args.path), { access: 'write' });
      const bytes = Buffer.from(String(args.base64 ?? ''), 'base64');
      if (bytes.length > BYTES_LIMIT) throw new Error('文件超过 10 MiB');
      await deviceResources.run({ kind: 'file', path: file, mode: 'write' }, signal, async () => {
        await mkdir(dirname(file), { recursive: true });
        const tmp = `${file}.${randomUUID()}.tmp`;
        await writeFile(tmp, bytes);
        await rename(tmp, file);
      });
      const mirror = this.mirrorFor(slug, sandbox.root);
      if (mirror) await mirror.push([file]);
      return { path: sandbox.display(file), canonical_path: file, size: bytes.length };
    }

    if (action === 'artifact') {
      const file = await sandbox.resolve(String(args.path), { mustExist: true, access: 'read' });
      const s = await stat(file);
      if (!s.isFile()) throw new Error('目标不是文件');
      const mirror = this.mirrorFor(slug, sandbox.root);
      if (mirror) await mirror.push([file]);
      return { path: sandbox.display(file), canonical_path: file, size: s.size };
    }

    if (action === 'command_exec' || action === 'run_command') {
      const cwd = await sandbox.resolve(args.cwd ?? '.', { mustExist: true, access: 'execute' });
      const cmd = String(args.command ?? '');
      if (isPhoneAdbCommand(cmd)) {
        return this.executePhoneAdb(cmd, args.timeout_seconds, signal);
      }
      const startedAt = Date.now() - 1000;
      const res = await this.shell.exec({
        runId: typeof args.run_id === 'string' ? args.run_id : undefined,
        command: cmd,
        cwd,
        yieldMs: args.yield_ms,
        timeoutSeconds: args.timeout_seconds,
        signal,
      });
      if (res.status === 'exited') {
        const mirror = this.mirrorFor(slug, sandbox.root);
        if (mirror) {
          const changed = await changedSince(sandbox.root, startedAt);
          if (changed.length) await mirror.push(changed);
        }
      }
      return res;
    }

    if (action === 'command_poll') {
      const startedAt = Date.now() - 5000;
      const res = await this.shell.poll({
        sessionId: String(args.session_id),
        offset: args.offset,
        waitMs: args.wait_ms,
        stdin: args.stdin,
        kill: args.kill,
        signal,
      });
      if (res.status === 'exited') {
        const mirror = this.mirrorFor(slug, sandbox.root);
        if (mirror) {
          const changed = await changedSince(sandbox.root, startedAt);
          if (changed.length) await mirror.push(changed);
        }
      }
      return res;
    }

    if (action === 'phone_adb') {
      return this.executePhoneAdb(String(args.command ?? ''), args.timeout_seconds, signal);
    }

    if (action === 'coding_cli') {
      const directory = await sandbox.resolve(String(args.directory), { mustExist: true, access: 'execute' });
      const startedAt = Date.now() - 1000;
      const res = await executeCodingCli({
        engine: args.engine as CodingCliEngine,
        directory,
        prompt: String(args.prompt),
        profile: typeof args.profile === 'string' ? args.profile : undefined,
        resumeSessionId: typeof args.resume_session_id === 'string' ? args.resume_session_id : undefined,
        timeoutSeconds: args.timeout_seconds,
        signal,
        onProgress,
      });
      const mirror = this.mirrorFor(slug, sandbox.root);
      if (mirror) {
        const changed = await changedSince(sandbox.root, startedAt);
        if (changed.length) await mirror.push(changed);
      }
      return { ...res, canonical_path: directory };
    }

    if (action === 'browser') {
      if (this.takeover && !['read', 'tabs', 'screenshot'].includes(String(args.op))) {
        throw new RuntimeError({
          code: 'desktop_takeover_active',
          scope: 'device',
          retryable: true,
          outcome: 'not_started',
          message: '用户已开启人工接管暂停，浏览器操作已挂起',
        });
      }
      return this.withGuiTracking(signal, () => this.browser.execute(slug, sandbox, args, signal));
    }

    if (action === 'desktop_screenshot') {
      return this.desktop.screenshot(sandbox.root, Number(args.display) || 0);
    }

    if (action === 'desktop_observe') {
      return this.liveDesktop.observe(sandbox.root, {
        display: args.display !== undefined ? Number(args.display) : 0,
        app: typeof args.app === 'string' ? args.app : undefined,
        limit: args.limit !== undefined ? Number(args.limit) : undefined,
        force: Boolean(args.force),
        max_long_side: args.max_long_side !== undefined ? Number(args.max_long_side) : undefined,
      });
    }

    if (action === 'desktop_find') {
      return this.liveDesktop.find({
        query: String(args.query ?? ''),
        role: typeof args.role === 'string' ? args.role : undefined,
        app: typeof args.app === 'string' ? args.app : undefined,
        limit: args.limit !== undefined ? Number(args.limit) : undefined,
      });
    }

    if (action === 'desktop_guide') {
      return this.liveDesktop.guide({
        annotations: Array.isArray(args.annotations) ? args.annotations : [],
      });
    }

    if (action === 'desktop_session') {
      const sessionAction = String(args.action ?? 'status') as 'start' | 'pause' | 'resume' | 'stop' | 'set_mode' | 'status';
      if (sessionAction === 'pause') {
        this.setTakeover(true, typeof args.reason === 'string' ? args.reason : '远程暂停实时桌面');
      } else if (sessionAction === 'resume' && this.takeover) {
        this.setTakeover(false);
      }
      return this.liveDesktop.configureSession({
        action: sessionAction,
        mode: args.mode,
        app: typeof args.app === 'string' ? args.app : undefined,
        private_mode: typeof args.private_mode === 'boolean' ? args.private_mode : undefined,
        reason: typeof args.reason === 'string' ? args.reason : undefined,
      });
    }

    if (action === 'desktop_act') {
      if (this.takeover) {
        throw new RuntimeError({
          code: 'desktop_takeover_active',
          scope: 'device',
          retryable: true,
          outcome: 'not_started',
          message: '用户已开启人工接管暂停，实时桌面操作已挂起',
        });
      }
      return this.withGuiTracking(signal, () =>
        deviceResources.run({ kind: 'input' }, signal, () => this.liveDesktop.act(args)),
      );
    }

    if (action === 'desktop_input') {
      if (this.takeover) {
        throw new RuntimeError({
          code: 'desktop_takeover_active',
          scope: 'device',
          retryable: true,
          outcome: 'not_started',
          message: '用户已开启人工接管暂停，桌面键鼠输入已挂起',
        });
      }
      return this.withGuiTracking(signal, () =>
        deviceResources.run({ kind: 'input' }, signal, () => this.desktop.input(args)),
      );
    }

    throw new RuntimeError(httpErrorInfo(501, `节点不支持操作：${action}`, 'device'));
  }

  private async executePhoneAdb(command: string, timeoutSeconds?: number, signal?: AbortSignal) {
    if (this.phoneSuspended) {
      throw new Error('手机正在人工接管中，此节点手机命令已暂停');
    }
    const phone = PhoneAdb.open(this.o.phoneConfigPath);
    if (!phone) throw new Error('本电脑节点未配置受控 Android 手机');
    const normalized = isPhoneAdbCommand(command) ? command : `phone-adb ${command}`;
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal?.aborted) ctrl.abort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    this.activePhoneOps.add(ctrl);
    try {
      const res = await phone.command(normalized, (timeoutSeconds ?? 120) * 1000, ctrl.signal);
      const textPart = res.content.find((c): c is { type: 'text'; text: string } => c.type === 'text');
      const imgPart = res.content.find((c): c is { type: 'image'; data: string; mimeType: string } => c.type === 'image');
      return {
        output: textPart ? textPart.text : '',
        ...(imgPart ? { image: { mime: imgPart.mimeType ?? 'image/png', data: imgPart.data } } : {}),
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.activePhoneOps.delete(ctrl);
    }
  }

  private async withGuiTracking<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    this.activeGuiOps.add(ctrl);
    this.o.onGuiStateChange?.({ active: true, takeover: this.takeover, reason: this.takeoverReason });
    try {
      return await work();
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.activeGuiOps.delete(ctrl);
      this.o.onGuiStateChange?.({
        active: this.activeGuiOps.size > 0,
        takeover: this.takeover,
        reason: this.takeoverReason,
      });
    }
  }

  /** Direct Live Desktop RPCs (`live_desktop.*`) invoked by iOS / Voice / Cloud API. */
  async handleLiveDesktopRpc(method: string, params: Record<string, any>): Promise<unknown> {
    switch (method) {
      case 'live_desktop.status':
        return {
          ...(await this.liveDesktop.status()),
          takeover: this.takeover,
          takeover_reason: this.takeoverReason,
        };
      case 'live_desktop.observe': {
        const dir = join(this.o.dataDir, 'live-desktop-cache');
        await mkdir(dir, { recursive: true });
        return this.liveDesktop.observe(dir, {
          display: params.display !== undefined ? Number(params.display) : 0,
          app: typeof params.app === 'string' ? params.app : undefined,
          limit: params.limit !== undefined ? Number(params.limit) : 80,
          force: Boolean(params.force),
          max_long_side: params.max_long_side !== undefined ? Number(params.max_long_side) : 1280,
        });
      }
      case 'live_desktop.find':
        return this.liveDesktop.find({
          query: String(params.query ?? ''),
          role: typeof params.role === 'string' ? params.role : undefined,
          app: typeof params.app === 'string' ? params.app : undefined,
          limit: params.limit !== undefined ? Number(params.limit) : 8,
        });
      case 'live_desktop.act': {
        if (this.takeover) {
          throw new RuntimeError({
            code: 'desktop_takeover_active',
            scope: 'device',
            retryable: true,
            outcome: 'not_started',
            message: '用户已开启人工接管暂停，实时桌面操作已挂起',
          });
        }
        const ctrl = new AbortController();
        return this.withGuiTracking(ctrl.signal, () =>
          deviceResources.run({ kind: 'input' }, ctrl.signal, () => this.liveDesktop.act(params)),
        );
      }
      case 'live_desktop.guide':
        return this.liveDesktop.guide({
          annotations: Array.isArray(params.annotations) ? params.annotations : [],
        });
      case 'live_desktop.session': {
        const action = String(params.action ?? 'status') as
          | 'start'
          | 'pause'
          | 'resume'
          | 'stop'
          | 'set_mode'
          | 'status';
        if (action === 'pause') {
          this.setTakeover(true, typeof params.reason === 'string' ? params.reason : '远程暂停实时桌面');
        } else if (action === 'resume' && this.takeover) {
          this.setTakeover(false);
        }
        return this.liveDesktop.configureSession({
          action,
          mode: params.mode,
          app: typeof params.app === 'string' ? params.app : undefined,
          private_mode: typeof params.private_mode === 'boolean' ? params.private_mode : undefined,
          reason: typeof params.reason === 'string' ? params.reason : undefined,
        });
      }
      default:
        throw new RuntimeError(httpErrorInfo(501, `不支持的实时桌面请求：${method}`, 'device'));
    }
  }

  /** Legacy preview RPCs (`files.list`, `files.read`, `tasks.preflight`) used by `/bots/:id/files`. */
  async handlePreviewRpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === 'tasks.preflight') {
      return preflightLibrary(
        this.o.libraryRoot,
        String(params.slug),
        Array.isArray(params.paths) && params.paths.every((x) => typeof x === 'string')
          ? (params.paths as string[])
          : ['../invalid'],
      );
    }
    if (method === 'files.list') {
      return previewList(this.o.libraryRoot, String(params.slug), String(params.path ?? ''));
    }
    if (method === 'files.read') {
      return previewRead(this.o.libraryRoot, String(params.slug), String(params.path ?? ''));
    }
    throw new RuntimeError(httpErrorInfo(501, '不支持的请求', 'device'));
  }

  private pruneOperations(now = Date.now()) {
    for (const [id, rec] of this.operations) {
      if (rec.state !== 'running' && now - rec.updatedAt > OPERATION_CACHE_TTL_MS) {
        this.operations.delete(id);
      }
    }
  }

  async shutdown() {
    clearInterval(this.pruneTimer);
    for (const ctrl of this.activeGuiOps) ctrl.abort();
    this.activeGuiOps.clear();
    await Promise.all([this.shell.stopAll(), this.browser.closeAll(), this.liveDesktop.close()]);
  }
}
