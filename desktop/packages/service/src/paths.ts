import { connect } from 'node:net';
import { lstatSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, win32 } from 'node:path';
import { createHash } from 'node:crypto';
import { defaultDataDir } from './platform.js';
export const dataDir = defaultDataDir();
// Unix sockets on macOS have a short path limit. Keep the socket under a private user-specific /tmp directory.
export const socketDir = join('/tmp', `pi-bot-${process.getuid?.() ?? 0}-${createHash('sha256').update(dataDir).digest('hex').slice(0, 12)}`);
function parseValidPort(value: string): number | undefined {
  if (!/^[1-9]\d{0,4}$/.test(value)) return undefined;
  const port = Number(value);
  return port <= 65535 ? port : undefined;
}
export function readRecordedIpcPort(portFile: string): number | undefined {
  try {
    const stat = lstatSync(portFile);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    return parseValidPort(readFileSync(portFile, 'utf8').trim());
  } catch {
    return undefined;
  }
}
// Windows beta deliberately uses loopback TCP, not an inadequately secured named pipe.
// The port is only discovery; 256-bit per-install token authentication remains mandatory.
export function windowsIpcPort(directory: string, username: string, configured?: string) {
  if (configured !== undefined) {
    const port = parseValidPort(configured);
    if (port === undefined) throw new Error('PI_BOT_IPC_PORT 必须是 1 到 65535 的端口号');
    return port;
  }
  return 20000 + parseInt(createHash('sha256').update(`${username}:${win32.normalize(directory).toLowerCase()}`).digest('hex').slice(0, 8), 16) % 40000;
}
export const ipcPortPath = join(dataDir, 'ipc-port');
export function resolveWindowsIpcPort(
  directory = dataDir,
  username = userInfo().username,
  configured = process.env.PI_BOT_IPC_PORT,
  portFile = join(directory, 'ipc-port'),
) {
  if (configured !== undefined) return windowsIpcPort(directory, username, configured);
  return readRecordedIpcPort(portFile) ?? windowsIpcPort(directory, username);
}
export function resolveSocketPath(
  platform = process.platform,
  directory = dataDir,
  username = userInfo().username,
  configured = platform === 'win32' ? process.env.PI_BOT_IPC_PORT : undefined,
  unixSocketDir = socketDir,
  portFile = join(directory, 'ipc-port'),
) {
  if (platform === 'win32') return `tcp:${resolveWindowsIpcPort(directory, username, configured, portFile)}`;
  return join(unixSocketDir, 'service.sock');
}
const defaultWindowsPort = windowsIpcPort(dataDir, userInfo().username, process.platform === 'win32' ? process.env.PI_BOT_IPC_PORT : undefined);
export const socketPath = resolveSocketPath();
export const listenAddress = process.platform === 'win32' ? { port: defaultWindowsPort, host: '127.0.0.1', exclusive: true } : { path: socketPath };
export function connectLocal(endpoint = resolveSocketPath()) {
  if (endpoint.startsWith('tcp:')) return connect({ port: Number(endpoint.slice(4)), host: '127.0.0.1' });
  return connect(endpoint);
}
export const tokenPath = join(dataDir, 'ipc-token');
/** Each bot's library lives in `<libraryRoot>/<slug>`. */
export const libraryRoot = process.env.PI_BOT_LIBRARY_ROOT || join(homedir(), 'pi-bot');
