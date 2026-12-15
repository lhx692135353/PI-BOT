import { linuxInstallRoot, checkLinuxDataPaths, prepareLinuxUpdate } from './linux-updater.js';
import { ClientUpdater } from './client-updater.js';
import { hasActiveWork, type UpdatePlatform } from './update-policy.js';
import { errorInfo, httpErrorInfo } from "@pi-bot/runtime-contracts";
import { protectWindowsDirectory } from '../../../packages/service/src/windows.js';
import { app, BrowserWindow, desktopCapturer, globalShortcut, ipcMain, screen, shell, dialog, nativeImage, nativeTheme, powerMonitor } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { join, basename, dirname } from 'node:path';
import { mkdirSync, existsSync, readFileSync, writeFileSync, appendFileSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { dataDir, libraryRoot } from '../../../packages/service/src/paths.js';
import { libraryDir } from '../../../packages/service/src/library.js';
import { ServiceClient, serviceRunning } from './service-client.js';
import { computerName } from '../../../packages/service/src/platform.js';
import { parseInput, type Method } from '../../../packages/protocol/src/index.js';

if (process.platform === 'win32') {
  if (app.isPackaged) process.env.PI_BOT_WINDOWS_HELPER = join(process.resourcesPath, 'runtime', 'pi-bot-windows.exe');
  if (!existsSync(process.env.PI_BOT_WINDOWS_HELPER || '')) { dialog.showErrorBox('安装不完整', '缺少 Windows 安全 helper，请重新安装完整测试包。'); app.exit(1); }
  protectWindowsDirectory(dataDir);
}
mkdirSync(join(dataDir, 'electron'), { recursive: true, mode: 0o700 });
app.setPath('userData', join(dataDir, 'electron'));
let window: BrowserWindow | null = null;
let serviceProcess: ChildProcess | undefined;
let quitting = false;
function diagnostic(event: string, detail?: string) {
  try {
    const path = join(dataDir,'electron','input-diagnostics.jsonl');
    if (existsSync(path) && statSync(path).size > 128 * 1024) writeFileSync(path,'');
    appendFileSync(path,JSON.stringify({time:new Date().toISOString(),event,detail})+'\n',{mode:0o600});
  } catch { /* Diagnostics must not interrupt input. */ }
}
const page = pathToFileURL(join(__dirname, '../ui-dist/index.html')).href;
type AppSkin = 'default' | 'ironman';
const skinStatePath = join(dataDir, 'electron', 'skin.json');
function readPersistedSkin(): AppSkin {
  try {
    const parsed = JSON.parse(readFileSync(skinStatePath, 'utf8'));
    return parsed?.skin === 'ironman' ? 'ironman' : 'default';
  } catch {
    return 'default';
  }
}
function persistSkin(skin: AppSkin) {
  try {
    writeFileSync(skinStatePath, JSON.stringify({ skin }), { mode: 0o600 });
  } catch { /* Skin icon preference must not block UI. */ }
}
function iconPathForSkin(skin: AppSkin): string {
  const base = skin === 'ironman' ? 'pi-bot-ironman' : 'pi-bot';
  const ext = process.platform === 'win32' ? 'ico' : 'png';
  const candidate = join(__dirname, `../assets/${base}.${ext}`);
  return existsSync(candidate) ? candidate : join(__dirname, '../assets/pi-bot.png');
}
let currentAppSkin: AppSkin = readPersistedSkin();
function applyAppIcon(skin: AppSkin) {
  currentAppSkin = skin;
  const path = iconPathForSkin(skin);
  const image = nativeImage.createFromPath(path);
  if (image.isEmpty()) return;
  if (process.platform === 'darwin') app.dock?.setIcon(image);
  if (window && !window.isDestroyed() && process.platform !== 'darwin') window.setIcon(image);
}
let takeoverWindow: BrowserWindow | null = null;
let takeoverState = { active: false, guiActive: false };

function updateTakeoverPill(state: { active: boolean; guiActive: boolean }) {
  takeoverState = state;
  const visible = state.active || state.guiActive;
  const shortcut = 'CommandOrControl+Shift+Escape';
  if (visible) {
    if (!globalShortcut.isRegistered(shortcut)) {
      globalShortcut.register(shortcut, () => {
        void client.call('setTakeover', { active: !takeoverState.active, reason: '快捷键切换人工接管' }).catch(() => {});
      });
    }
    const label = state.active
      ? '⏸ 已人工接管暂停桌面控制（按 Cmd/Ctrl+Shift+Esc 恢复）'
      : '🤖 Pi Bot 正在操作桌面（按 Cmd/Ctrl+Shift+Esc 暂停）';
    const bg = state.active ? '#7c2d12' : '#111827';
    const html = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><body style="margin:0;overflow:hidden;background:transparent;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;user-select:none"><div style="display:flex;align-items:center;justify-content:center;height:36px;padding:0 16px;border-radius:18px;background:${bg};color:#fff;font-size:12px;font-weight:600;box-shadow:0 4px 12px rgba(0,0,0,.3)">${label}</div></body></html>`)}`;
    if (!takeoverWindow || takeoverWindow.isDestroyed()) {
      const display = screen.getPrimaryDisplay();
      const pillWidth = 420;
      takeoverWindow = new BrowserWindow({
        width: pillWidth,
        height: 44,
        x: Math.round(display.workArea.x + (display.workArea.width - pillWidth) / 2),
        y: display.workArea.y + 12,
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        resizable: false,
        movable: false,
        focusable: false,
        skipTaskbar: true,
        hasShadow: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      takeoverWindow.setIgnoreMouseEvents(true);
    }
    void takeoverWindow.loadURL(html);
    takeoverWindow.showInactive();
  } else {
    if (globalShortcut.isRegistered(shortcut)) globalShortcut.unregister(shortcut);
    if (takeoverWindow && !takeoverWindow.isDestroyed()) {
      takeoverWindow.close();
      takeoverWindow = null;
    }
  }
}

const client = new ServiceClient(event => {
  if (event.type === 'service.status') diagnostic('service-connection', String(event.connected));
  if (event.type === 'account') diagnostic('account-connection', event.state.connection);
  if (event.type === 'node.takeover') updateTakeoverPill({ active: event.active, guiActive: event.guiActive });
  window?.webContents.send('agent:event', event);
});
function validSender(event: Electron.IpcMainInvokeEvent) { if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== page) throw new Error('不受信任的 IPC 来源'); }
declare const __PI_BOT_BUILD__: { version: string; buildNumber: number };
const identity = typeof __PI_BOT_BUILD__ === 'undefined' ? { version: app.getVersion(), buildNumber: 0 } : __PI_BOT_BUILD__;
const updatePlatform: UpdatePlatform = process.platform === 'linux' && process.arch === 'arm64' ? 'linux-arm64'
  : process.platform === 'linux' && process.arch === 'x64' ? 'linux-x64'
  : 'windows-x64';
const updater = new ClientUpdater(join(dataDir, 'updates'), identity.version, identity.buildNumber, updatePlatform,
  process.platform === 'linux' && app.isPackaged ? archive => prepareLinuxUpdate(archive, process.execPath, join(__dirname, '../assets/linux-update-helper.cjs'), join(process.resourcesPath, 'runtime/bin/node'), process.pid) : undefined);
const updatesSupported = (process.platform === 'win32' && process.arch === 'x64') ||
  (process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64'));
async function ensureUpdatesSupported() {
  if (!updatesSupported) throw new Error('当前仅支持 Windows x64 / Linux x64 / Linux arm64 在线更新');
  if (process.platform === 'linux') {
    if (!app.isPackaged) throw new Error('开发模式不执行在线更新，请安装官方 Linux tar.gz 桌面包');
    const root = await linuxInstallRoot(process.execPath);
    await checkLinuxDataPaths(root, [dataDir, libraryRoot]);
  }
}
const DEFAULT_SERVER_URL = 'http://127.0.0.1:8000';
async function startBundledService() {
  const devService = app.isPackaged ? undefined : process.env.PI_BOT_ELECTRON_TEST_SERVICE;
  const devNode = process.env.PI_BOT_ELECTRON_TEST_NODE;
  if ((!app.isPackaged && (!devService || !devNode)) || serviceProcess) return;
  if (await serviceRunning()) return;
  const root = devService ? dirname(devService) : join(process.resourcesPath, 'runtime');
  const node = (devService && devNode) || join(root, 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
  serviceProcess = spawn(node, [devService ?? join(root, 'server.mjs')], {
    cwd: root,
    detached: false,
    windowsHide: true,
    env: { ...process.env, PI_BOT_PARENT_LEASE: '1', PI_BOT_DESKTOP_EXECUTABLE: process.execPath, ...(process.platform === 'darwin' && app.isPackaged ? { PI_BOT_KEYCHAIN_HELPER: join(root, 'keychain'), PI_BOT_COMPUTER_USE_HELPER: join(root, 'computer-use'), PI_BOT_LIVE_DESKTOP_HELPER: join(root, 'live-desktop') } : {}) },
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  serviceProcess.stdin?.on('error', () => {});
  let diagnostic = '';
  serviceProcess.stderr?.on('data', b => { diagnostic = (diagnostic + b.toString()).slice(-2000); });
  serviceProcess.on('error', () => { dialog.showErrorBox('本地服务启动失败', '无法启动随包 Node 运行时，请检查安装是否完整。'); });
  serviceProcess.on('exit', code => {
    if (!quitting && code !== 0) dialog.showErrorBox('本地服务已停止', diagnostic || `服务退出码：${code}`);
  });
}
function present(target: BrowserWindow) {
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
  app.focus({ steal: true });
}
const squirrelEvent = process.argv[1];
if (process.platform === 'win32' && ['--squirrel-install', '--squirrel-updated', '--squirrel-uninstall', '--squirrel-obsolete'].includes(squirrelEvent)) {
  if (squirrelEvent === '--squirrel-obsolete') app.quit();
  else {
    const updater = spawn(join(dirname(process.execPath), '..', 'Update.exe'), [squirrelEvent === '--squirrel-uninstall' ? '--removeShortcut' : '--createShortcut', basename(process.execPath)], { windowsHide: true });
    updater.once('error', () => app.quit()); updater.once('exit', () => app.quit());
    setTimeout(() => app.quit(), 10000).unref();
  }
} else if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.setName('Pi Bot');
  if (process.platform === 'darwin') app.setActivationPolicy('regular');
  app.on('second-instance', () => { if (window) present(window); });
  app.whenReady().then(() => {
    applyAppIcon(currentAppSkin);
    ipcMain.handle('updates:state', async event => { validSender(event); return { ...await updater.state(), supported: updatesSupported }; });
    ipcMain.handle('updates:check', async (event, channel: unknown) => { validSender(event); await ensureUpdatesSupported(); return updater.check(channel); });
    ipcMain.handle('updates:download', async event => { validSender(event); await ensureUpdatesSupported(); return updater.download(); });
    ipcMain.handle('updates:install', async event => {
      validSender(event); await ensureUpdatesSupported();
      const launched = await updater.install(async () => {
        const answer = await dialog.showMessageBox(window!, { type: 'question', buttons: ['稍后', '已结束活动，继续升级'], defaultId: 0, cancelId: 0,
          title: '确认客户端升级', message: '请先结束任务、通话和手机控制。',
          detail: process.platform === 'linux' ? '将校验并解压官方 tar.gz 桌面包，退出后替换并重启。保留本地设置、资料库和旧版目录备份。需要 python3 和安装目录写入权限；不自动提权。' : '安装器未签名，Windows 可能显示警告。升级会关闭客户端，保留本地设置和资料库。不会自动卸载旧版。' });
        if (answer.response !== 1) return false;
        const status = await client.call('status', {}) as { activities: unknown[]; connection: string };
        let bots: unknown = { bots: [] };
        try { bots = await client.call('bots', {}); } catch {
          // Local service is authoritative for tasks on this PC; no NAS dependency.
          const offline = await dialog.showMessageBox(window!, { type: 'warning', buttons: ['稍后', '确认所有活动均已结束'], defaultId: 0, cancelId: 0,
            message: '无法刷新服务器任务状态', detail: '本地任务仍会检查，但远端任务信息可能不完整。请自行确认已结束通话、任务和手机控制。' });
          if (offline.response !== 1) return false;
        }
        if (hasActiveWork(status, bots)) throw new Error('仍有活动任务，请结束后再安装；安装包已保留');
        const bounds = window!.getNormalBounds();
        await writeFile(join(dataDir,'electron','window-state.json'),JSON.stringify({width:bounds.width,height:bounds.height,maximized:window!.isMaximized()}),{mode:0o600});
        window!.webContents.session.flushStorageData();
        await window!.webContents.session.cookies.flushStore();
        return true;
      });
      if (launched) app.quit();
      return launched;
    });
    ipcMain.handle('agent:computerName', event => { validSender(event); return computerName(); });
    ipcMain.handle('agent:defaultServerUrl', event => { validSender(event); return process.env.PI_BOT_SERVER_URL || DEFAULT_SERVER_URL; });
    ipcMain.handle('agent:call', async (event, method: Method, input: unknown) => { validSender(event); try { return {__runtime_reply:2,ok:true,result:await client.call(method, parseInput(method,input))}; } catch(error) { return {__runtime_reply:2,ok:false,error_info:errorInfo(error)??httpErrorInfo(500,error instanceof Error?error.message:"操作失败","ipc")}; } });
    ipcMain.handle('agent:openExternal', async (event, url: string) => { validSender(event); const parsed = new URL(url); if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('不支持此链接'); await shell.openExternal(parsed.href); });
    ipcMain.handle('agent:pickDirectory', async event => {
      validSender(event);
      const properties = ['openDirectory', 'createDirectory'] as const;
      const target = window;
      diagnostic('directory-dialog-open');
      try {
        const result = target ? await dialog.showOpenDialog(target, { properties: [...properties] }) : await dialog.showOpenDialog({ properties: [...properties] });
        return result.canceled ? null : result.filePaths[0] ?? null;
      } finally {
        diagnostic('directory-dialog-close');
        if (target && !target.isDestroyed()) { target.focus(); target.webContents.focus(); }
      }
    });
    ipcMain.handle('agent:openLibrary', async (event, botId: unknown) => {
      validSender(event);
      if (typeof botId !== 'string') throw new Error('资料库无效');
      const {slug} = await client.call('openLibrary',{id:botId}) as {slug:string};
      const error = await shell.openPath(await libraryDir(libraryRoot, slug));
      if (error) throw new Error('无法在文件管理器中打开资料库');
    });
    ipcMain.handle('agent:setAppIcon', (event, skin: unknown) => {
      validSender(event);
      const next: AppSkin = skin === 'ironman' ? 'ironman' : 'default';
      persistSkin(next);
      applyAppIcon(next);
    });
    const createWindow = () => {
      let saved = {width:1280,height:860,maximized:true};
      try {
        const value = JSON.parse(readFileSync(join(dataDir,'electron','window-state.json'),'utf8'));
        if (Number.isInteger(value.width) && value.width >= 900 && value.width <= 7680 && Number.isInteger(value.height) && value.height >= 600 && value.height <= 4320) saved = value;
      } catch { /* First launch uses defaults. */ }
      window = new BrowserWindow({ width: saved.width, height: saved.height, minWidth: 900, minHeight: 600, show: false, icon: iconPathForSkin(currentAppSkin), title: 'Pi Bot', backgroundColor: nativeTheme.shouldUseDarkColors ? '#101010' : '#ffffff', titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default', webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false } });
      if (saved.maximized) window.maximize();
      window.on('focus',()=>diagnostic('focus')); window.on('blur',()=>diagnostic('blur'));
      window.on('unresponsive',()=>diagnostic('unresponsive')); window.on('responsive',()=>diagnostic('responsive'));
      window.webContents.on('render-process-gone', (_event,detail) => diagnostic('render-process-gone',detail.reason));
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', event => event.preventDefault());
      window.webContents.session.setPermissionRequestHandler((_contents, permission, callback) => callback(['media', 'microphone', 'display-capture', 'audioCapture'].includes(permission)));
      window.webContents.session.setDisplayMediaRequestHandler((_request, callback) => {
        desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
          const source = sources[0];
          callback(source ? { video: source, audio: 'loopback' } : {});
        }).catch(() => callback({}));
      });
      window.once('ready-to-show', () => { if (window) present(window); });
      window.on('close', () => {
        if (!window) return;
        const bounds = window.getNormalBounds();
        try { writeFileSync(join(dataDir, 'electron', 'window-state.json'), JSON.stringify({ width: bounds.width, height: bounds.height, maximized: window.isMaximized() }), { mode: 0o600 }); }
        catch { /* Window preferences should never prevent closing the app. */ }
      });
      window.on('closed', () => { window = null; });
      void window.loadURL(page);
    };
    createWindow(); client.start(); void startBundledService();
    powerMonitor.on('resume', () => {
      diagnostic('system-resume');
      void client.call('connection.check', {}).catch(() => diagnostic('resume-connection-check-failed'));
    });
    app.on('activate', () => { if (!window) createWindow(); else present(window); });
  }).catch(() => { dialog.showErrorBox('启动失败', '无法启动 Pi Bot，请查看开发终端'); app.quit(); });
  app.on('before-quit', event => {
    if (quitting) return;
    quitting = true;
    globalShortcut.unregisterAll();
    if (takeoverWindow && !takeoverWindow.isDestroyed()) { takeoverWindow.close(); takeoverWindow = null; }
    client.stop();
    if (serviceProcess && serviceProcess.exitCode === null) {
      event.preventDefault();
      const deadline = setTimeout(() => { serviceProcess?.kill(); app.quit(); }, 10000);
      serviceProcess.once('exit', () => { clearTimeout(deadline); app.quit(); });
      serviceProcess.stdin?.end();
    }
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
