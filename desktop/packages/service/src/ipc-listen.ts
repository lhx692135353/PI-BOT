import { connect, type Server } from 'node:net';
import { existsSync, lstatSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { readRecordedIpcPort } from './paths.js';

export type PortListenResult =
  | { ok: true; port: number }
  | { ok: false; error: NodeJS.ErrnoException };

export type WindowsListenOutcome =
  | { status: 'listening'; port: number; endpoint: string; persistedPort: boolean }
  | { status: 'already_running'; port: number; endpoint: string }
  | { status: 'error'; error: NodeJS.ErrnoException; endpoint: string };

export function formatListenError(error: NodeJS.ErrnoException, endpoint: string, platform = process.platform) {
  const code = error.code ?? 'UNKNOWN';
  if (platform === 'win32' && code === 'EACCES') {
    return `本地服务无法监听（${code}，${endpoint}），可能是 Windows 系统保留端口段限制（Hyper-V / WSL2 / WinNAT）或本地策略拦截，可尝试设置 PI_BOT_IPC_PORT 指定其他可用端口`;
  }
  return `本地服务无法监听（${code}，${endpoint}），请检查端口是否可用或已有实例`;
}

export function probeWindowsService(port: number, token: string, timeoutMs = 600): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.setEncoding('utf8');
    let buffer = '';
    let settled = false;
    const finish = (alive: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(alive);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => socket.write(JSON.stringify({ token }) + '\n'));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 65536) { finish(false); return; }
      const newline = buffer.indexOf('\n');
      if (newline >= 0) {
        try { finish(JSON.parse(buffer.slice(0, newline))?.ready === true); }
        catch { finish(false); }
      }
    });
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
  });
}

function ensureSafePortFileTarget(portFile: string) {
  let stat;
  try { stat = lstatSync(portFile); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stat.isDirectory()) throw new Error('本地服务端口文件不安全');
  if (stat.isSymbolicLink()) unlinkSync(portFile);
}

export function writeRecordedIpcPort(
  portFile: string,
  port: number,
  protectFile?: (filePath: string) => void,
) {
  ensureSafePortFileTarget(portFile);
  const tempFile = `${portFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tempFile, `${port}\n`, { mode: 0o600 });
    protectFile?.(tempFile);
    try {
      renameSync(tempFile, portFile);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code === 'EPERM' || code === 'EACCES') && existsSync(portFile)) {
        ensureSafePortFileTarget(portFile);
        unlinkSync(portFile);
        renameSync(tempFile, portFile);
      } else {
        throw error;
      }
    }
  } catch (error) {
    try { if (existsSync(tempFile)) unlinkSync(tempFile); } catch {}
    throw error;
  }
}

export function removeRecordedIpcPort(portFile: string, expectedPort?: number) {
  try {
    const stat = lstatSync(portFile);
    if (stat.isDirectory()) return;
    if (!stat.isSymbolicLink() && expectedPort !== undefined && readRecordedIpcPort(portFile) !== expectedPort) return;
    unlinkSync(portFile);
  } catch {}
}

export function tryListenLoopbackPort(server: Server, port: number): Promise<PortListenResult> {
  return new Promise(resolve => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      resolve({ ok: false, error });
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address();
      const boundPort = typeof address === 'object' && address ? address.port : port;
      resolve({ ok: true, port: boundPort });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ host: '127.0.0.1', port, exclusive: true });
  });
}

export async function listenWindowsService(options: {
  server: Server;
  preferredPort: number;
  configuredPort?: string;
  portFile: string;
  token: string;
  protectFile?: (filePath: string) => void;
  probePort?: (port: number, token: string) => Promise<boolean>;
  tryListen?: (server: Server, port: number) => Promise<PortListenResult>;
}): Promise<WindowsListenOutcome> {
  const explicit = options.configuredPort !== undefined;
  const probe = options.probePort ?? probeWindowsService;
  const tryListen = options.tryListen ?? tryListenLoopbackPort;

  if (!explicit) {
    ensureSafePortFileTarget(options.portFile);
    const recorded = readRecordedIpcPort(options.portFile);
    if (recorded !== undefined) {
      if (await probe(recorded, options.token)) {
        return { status: 'already_running', port: recorded, endpoint: `tcp:${recorded}` };
      }
      removeRecordedIpcPort(options.portFile);
    } else if (existsSync(options.portFile)) {
      removeRecordedIpcPort(options.portFile);
    }
  }

  const first = await tryListen(options.server, options.preferredPort);
  if (first.ok) {
    if (!explicit) {
      try {
        writeRecordedIpcPort(options.portFile, first.port, options.protectFile);
      } catch (error) {
        await new Promise<void>(resolve => options.server.close(() => resolve()));
        throw error;
      }
    }
    return { status: 'listening', port: first.port, endpoint: `tcp:${first.port}`, persistedPort: !explicit };
  }

  if (explicit) {
    return { status: 'error', error: first.error, endpoint: `tcp:${options.preferredPort}` };
  }

  const code = first.error.code;
  if (code === 'EADDRINUSE' && await probe(options.preferredPort, options.token)) {
    return { status: 'already_running', port: options.preferredPort, endpoint: `tcp:${options.preferredPort}` };
  }
  if (code !== 'EACCES' && code !== 'EADDRINUSE') {
    return { status: 'error', error: first.error, endpoint: `tcp:${options.preferredPort}` };
  }

  const fallback = await tryListen(options.server, 0);
  if (!fallback.ok) {
    return { status: 'error', error: fallback.error, endpoint: `tcp:${options.preferredPort}` };
  }

  try {
    writeRecordedIpcPort(options.portFile, fallback.port, options.protectFile);
  } catch (error) {
    await new Promise<void>(resolve => options.server.close(() => resolve()));
    throw error;
  }
  return { status: 'listening', port: fallback.port, endpoint: `tcp:${fallback.port}`, persistedPort: true };
}
