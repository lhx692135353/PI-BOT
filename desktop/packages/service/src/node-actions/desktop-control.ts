import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface DesktopPermissions {
  screenRecording?: 'granted' | 'denied' | 'not_determined';
  accessibility?: 'granted' | 'denied' | 'not_determined';
}

export interface DesktopStatus {
  available: boolean;
  inputAvailable: boolean;
  permissions?: DesktopPermissions;
  width?: number;
  height?: number;
}

function macHelperPath(): string | undefined {
  if (process.env.PI_BOT_COMPUTER_USE_HELPER && existsSync(process.env.PI_BOT_COMPUTER_USE_HELPER)) {
    return process.env.PI_BOT_COMPUTER_USE_HELPER;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, 'computer-use'),
    resolve(here, '../../../../native/dist/computer-use'),
    resolve(here, '../../../native/dist/computer-use'),
  ];
  return candidates.find((p) => existsSync(p));
}

function invokeMacHelper(payload: Record<string, unknown>, timeoutMs = 15_000): Promise<any> {
  const bin = macHelperPath();
  if (!bin) return Promise.reject(new Error('缺少 macOS Computer Use 原生辅助组件'));
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      reject(new Error('桌面操控辅助组件响应超时'));
    }, timeoutMs);
    child.stdout.on('data', (b: Buffer) => {
      stdout += b.toString('utf8');
    });
    child.stderr.on('data', (b: Buffer) => {
      stderr += b.toString('utf8');
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      let parsed: any;
      try {
        parsed = JSON.parse(stdout.trim());
      } catch {
        parsed = undefined;
      }
      if (code === 0 && parsed) resolvePromise(parsed);
      else reject(new Error(parsed?.error || stderr.trim() || `桌面操作失败 (${code})`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

function hasBin(name: string) {
  const res = spawnSync('which', [name], { encoding: 'utf8' });
  return res.status === 0 && res.stdout.trim().length > 0;
}

function runPowerShellJson(script: string, timeoutMs = 15_000): Promise<any> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      reject(new Error('Windows 桌面操控超时'));
    }, timeoutMs);
    child.stdout.on('data', (b: Buffer) => {
      out += b.toString('utf8');
    });
    child.stderr.on('data', (b: Buffer) => {
      err += b.toString('utf8');
    });
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(err.trim() || `Windows 桌面操作失败 (${code})`));
      try {
        resolvePromise(JSON.parse(out.trim()));
      } catch {
        resolvePromise({ ok: true });
      }
    });
  });
}

export interface DisplayTransform {
  originX: number;
  originY: number;
  scaleX: number;
  scaleY: number;
}

export function mapImagePoint(
  x: number | undefined,
  y: number | undefined,
  transform: DisplayTransform,
): { x: number | undefined; y: number | undefined } {
  return {
    x: x !== undefined ? Math.round(transform.originX + Number(x) * (transform.scaleX || 1)) : undefined,
    y: y !== undefined ? Math.round(transform.originY + Number(y) * (transform.scaleY || 1)) : undefined,
  };
}

/**
 * Cross-platform Desktop Screenshot & Mouse/Keyboard Control (Computer Use).
 * Respects OS permission boundaries (macOS Screen Recording & Accessibility, Linux X11/Wayland, Windows DPI).
 */
export class DesktopController {
  private lastTransform: DisplayTransform = { originX: 0, originY: 0, scaleX: 1, scaleY: 1 };

  async status(): Promise<DesktopStatus> {
    if (process.platform === 'darwin') {
      try {
        const res = await invokeMacHelper({ op: 'status' }, 5000);
        return {
          available: Boolean(res.available),
          inputAvailable: Boolean(res.inputAvailable),
          permissions: {
            screenRecording: res.screenRecording ?? 'not_determined',
            accessibility: res.accessibility ?? 'not_determined',
          },
          width: res.width,
          height: res.height,
        };
      } catch {
        return { available: false, inputAvailable: false };
      }
    }
    if (process.platform === 'win32') {
      return { available: true, inputAvailable: true };
    }
    if (process.platform === 'linux') {
      if (process.env.DISPLAY && hasBin('scrot') && hasBin('xdotool')) {
        return { available: true, inputAvailable: true };
      }
      if (process.env.WAYLAND_DISPLAY && hasBin('grim')) {
        return { available: true, inputAvailable: hasBin('ydotool') || hasBin('wtype') };
      }
    }
    return { available: false, inputAvailable: false };
  }

  async screenshot(libraryDirPath: string, display = 0): Promise<Record<string, unknown>> {
    const outDir = join(libraryDirPath, 'outputs');
    await mkdir(outDir, { recursive: true });
    const outPath = join(outDir, `desktop-${randomUUID()}.png`);

    if (process.platform === 'darwin') {
      const info = await invokeMacHelper({
        op: 'screenshot',
        display,
        maxLongSide: 1568,
        outputPath: outPath,
        promptPermission: true,
      });
      const w = Number(info.width) || 1;
      const h = Number(info.height) || 1;
      const lw = Number(info.logicalWidth) || w;
      const lh = Number(info.logicalHeight) || h;
      const originX = Number(info.originX) || 0;
      const originY = Number(info.originY) || 0;
      this.lastTransform = { originX, originY, scaleX: lw / w, scaleY: lh / h };
      const bytes = await readFile(outPath);
      return {
        path: outPath,
        width: w,
        height: h,
        logical_width: lw,
        logical_height: lh,
        origin_x: originX,
        origin_y: originY,
        image: { mime: 'image/png', data: bytes.toString('base64') },
      };
    }

    if (process.platform === 'win32') {
      const escaped = outPath.replace(/'/g, "''");
      const info = await runPowerShellJson(`
        Add-Type -AssemblyName System.Windows.Forms,System.Drawing
        $screens = [System.Windows.Forms.Screen]::AllScreens
        $idx = [Math]::Min([Math]::Max(0, ${Number(display) || 0}), $screens.Length - 1)
        $b = $screens[$idx].Bounds
        $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
        $g.Dispose()
        $max = 1568.0
        $long = [Math]::Max($b.Width, $b.Height)
        $ratio = if ($long -gt $max) { $max / $long } else { 1.0 }
        $ow = [Math]::Max(1, [int][Math]::Round($b.Width * $ratio))
        $oh = [Math]::Max(1, [int][Math]::Round($b.Height * $ratio))
        $scaled = New-Object System.Drawing.Bitmap $bmp, $ow, $oh
        $scaled.Save('${escaped}', [System.Drawing.Imaging.ImageFormat]::Png)
        $scaled.Dispose(); $bmp.Dispose()
        @{ width = $ow; height = $oh; logicalWidth = $b.Width; logicalHeight = $b.Height; originX = $b.X; originY = $b.Y } | ConvertTo-Json -Compress
      `);
      const w = Number(info.width) || 1;
      const h = Number(info.height) || 1;
      const originX = Number(info.originX) || 0;
      const originY = Number(info.originY) || 0;
      this.lastTransform = {
        originX,
        originY,
        scaleX: (Number(info.logicalWidth) || w) / w,
        scaleY: (Number(info.logicalHeight) || h) / h,
      };
      const bytes = await readFile(outPath);
      return {
        path: outPath,
        width: w,
        height: h,
        logical_width: info.logicalWidth,
        logical_height: info.logicalHeight,
        origin_x: originX,
        origin_y: originY,
        image: { mime: 'image/png', data: bytes.toString('base64') },
      };
    }

    if (process.platform === 'linux') {
      if (process.env.DISPLAY && hasBin('scrot')) {
        await execFileAsync('scrot', ['-o', outPath]);
      } else if (process.env.WAYLAND_DISPLAY && hasBin('grim')) {
        await execFileAsync('grim', [outPath]);
      } else {
        throw new Error('当前 Linux 环境未安装截屏组件（X11 需 scrot，Wayland 需 grim）');
      }
      this.lastTransform = { originX: 0, originY: 0, scaleX: 1, scaleY: 1 };
      const bytes = await readFile(outPath);
      return {
        path: outPath,
        image: { mime: 'image/png', data: bytes.toString('base64') },
      };
    }

    throw new Error('当前系统不支持桌面截屏');
  }

  async input(args: Record<string, any>): Promise<Record<string, unknown>> {
    const p1 = mapImagePoint(args.x, args.y, this.lastTransform);
    const p2 = mapImagePoint(args.x2, args.y2, this.lastTransform);
    const x = p1.x;
    const y = p1.y;
    const x2 = p2.x;
    const y2 = p2.y;

    if (process.platform === 'darwin') {
      return invokeMacHelper({
        op: 'input',
        type: args.type,
        x,
        y,
        x2,
        y2,
        button: args.button,
        key: args.key,
        text: args.text,
        direction: args.direction,
        steps: args.steps,
      });
    }

    if (process.platform === 'win32') {
      const type = String(args.type ?? 'click');
      if (type === 'move' || type === 'click' || type === 'double_click' || type === 'right_click') {
        const right = type === 'right_click' || args.button === 3;
        const downFlag = right ? 0x0008 : 0x0002;
        const upFlag = right ? 0x0010 : 0x0004;
        const clicks = type === 'move' ? 0 : type === 'double_click' ? 2 : 1;
        await runPowerShellJson(`
          Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);' -Name U32 -Namespace PiBot
          [PiBot.U32]::SetCursorPos(${x ?? 0}, ${y ?? 0}) | Out-Null
          for ($i = 0; $i -lt ${clicks}; $i++) {
            Start-Sleep -Milliseconds 15
            [PiBot.U32]::mouse_event(${downFlag}, 0, 0, 0, 0)
            Start-Sleep -Milliseconds 15
            [PiBot.U32]::mouse_event(${upFlag}, 0, 0, 0, 0)
          }
          @{ ok = $true } | ConvertTo-Json -Compress
        `);
        return { ok: true };
      }
      if (type === 'text' || type === 'key') {
        const raw = String(type === 'text' ? args.text ?? '' : args.key ?? '').replace(/'/g, "''");
        await runPowerShellJson(`
          Add-Type -AssemblyName System.Windows.Forms
          [System.Windows.Forms.SendKeys]::SendWait('${raw}')
          @{ ok = $true } | ConvertTo-Json -Compress
        `);
        return { ok: true };
      }
      if (type === 'scroll') {
        const delta = (args.direction === 'up' ? 120 : -120) * Math.max(1, Math.min(30, Number(args.steps ?? 3)));
        await runPowerShellJson(`
          Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, int dwExtraInfo);' -Name U32S -Namespace PiBot
          [PiBot.U32S]::mouse_event(0x0800, 0, 0, ${delta}, 0)
          @{ ok = $true } | ConvertTo-Json -Compress
        `);
        return { ok: true };
      }
      throw new Error(`Windows 暂不支持输入类型 ${type}`);
    }

    if (process.platform === 'linux' && process.env.DISPLAY && hasBin('xdotool')) {
      const n = (v?: number) => String(Math.max(0, Math.min(20000, v ?? 0)));
      if (args.type === 'move') {
        await execFileAsync('xdotool', ['mousemove', n(x), n(y)]);
      } else if (args.type === 'click' || args.type === 'right_click') {
        const btn = args.type === 'right_click' ? '3' : String(args.button || 1);
        await execFileAsync('xdotool', ['mousemove', n(x), n(y), 'click', btn]);
      } else if (args.type === 'double_click') {
        await execFileAsync('xdotool', ['mousemove', n(x), n(y), 'click', '--repeat', '2', '1']);
      } else if (args.type === 'drag') {
        await execFileAsync('xdotool', [
          'mousemove', n(x), n(y), 'mousedown', '1', 'sleep', '0.15', 'mousemove', n(x2), n(y2), 'mouseup', '1',
        ]);
      } else if (args.type === 'key') {
        await execFileAsync('xdotool', ['key', '--', String(args.key)]);
      } else if (args.type === 'text') {
        await execFileAsync('xdotool', ['type', '--clearmodifiers', '--', String(args.text)]);
      } else if (args.type === 'scroll') {
        const btn = args.direction === 'up' ? '4' : args.direction === 'left' ? '6' : args.direction === 'right' ? '7' : '5';
        await execFileAsync('xdotool', ['click', '--repeat', String(Math.min(30, Math.max(1, args.steps || 3))), btn]);
      } else {
        throw new Error(`未知输入类型 ${args.type}`);
      }
      return { ok: true };
    }

    throw new Error('当前系统缺少桌面输入控制组件（Linux X11 需安装 xdotool）');
  }
}
