import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium, type BrowserContext } from 'playwright';
import type { Sandbox } from '../library.js';

interface ManagedContext {
  context: BrowserContext;
  visible: boolean;
}

/**
 * Unified local browser controller for the Thin Computer Node Daemon.
 * Supports background headless browsing by default, persistent per-bot profile,
 * and dynamic switching to a visible browser window (`op: "handoff"`) when login/QR is required.
 */
export class NodeBrowserManager {
  private contexts = new Map<string, ManagedContext>();

  constructor(private dataDir: string) {}

  isAvailable(): boolean {
    try {
      if (existsSync(chromium.executablePath())) return true;
    } catch {
      /* bundled playwright browser not downloaded; check system Chrome/Edge */
    }
    if (process.platform === 'darwin') {
      return (
        existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome') ||
        existsSync('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
      );
    }
    if (process.platform === 'win32') {
      const pf = process.env['PROGRAMFILES'] || 'C:\\Program Files';
      const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
      return (
        existsSync(join(pf, 'Google\\Chrome\\Application\\chrome.exe')) ||
        existsSync(join(pf, 'Microsoft\\Edge\\Application\\msedge.exe')) ||
        existsSync(join(pf86, 'Microsoft\\Edge\\Application\\msedge.exe'))
      );
    }
    return false;
  }

  private async launch(slug: string, visible: boolean): Promise<BrowserContext> {
    const existing = this.contexts.get(slug);
    if (existing && existing.visible === visible) {
      return existing.context;
    }
    let lastUrl: string | undefined;
    if (existing) {
      lastUrl = existing.context.pages()[0]?.url();
      await existing.context.close().catch(() => {});
      this.contexts.delete(slug);
    }
    const profileDir = join(this.dataDir, 'node-browsers', slug);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });

    const baseOpts = {
      headless: !visible,
      viewport: { width: 1280, height: 800 },
      acceptDownloads: true,
    };

    let context: BrowserContext;
    try {
      context = await chromium.launchPersistentContext(profileDir, baseOpts);
    } catch {
      try {
        context = await chromium.launchPersistentContext(profileDir, { ...baseOpts, channel: 'chrome' });
      } catch {
        context = await chromium.launchPersistentContext(profileDir, { ...baseOpts, channel: 'msedge' });
      }
    }

    this.contexts.set(slug, { context, visible });
    context.on('close', () => {
      if (this.contexts.get(slug)?.context === context) {
        this.contexts.delete(slug);
      }
    });

    if (lastUrl && /^https?:\/\//i.test(lastUrl)) {
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(lastUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    }
    return context;
  }

  async execute(slug: string, sandbox: Sandbox, args: Record<string, any>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (signal?.aborted) throw new Error('CANCELLED');
    const op = String(args.op ?? 'read');

    if (op === 'close') {
      const existing = this.contexts.get(slug);
      if (existing) {
        await existing.context.close().catch(() => {});
        this.contexts.delete(slug);
      }
      return { ok: true };
    }

    if (op === 'handoff') {
      const context = await this.launch(slug, true);
      const page = context.pages()[Number(args.tab) || 0] ?? (await context.newPage());
      if (typeof args.url === 'string' && args.url) {
        const parsed = new URL(args.url);
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('仅支持 HTTP(S) 协议');
        await page.goto(parsed.href, { waitUntil: 'domcontentloaded' });
      }
      await page.bringToFront().catch(() => {});
      let origin = page.url();
      try {
        origin = new URL(page.url()).origin;
      } catch {
        /* keep url */
      }
      return { ok: true, visible: true, origin, url: page.url() };
    }

    const current = this.contexts.get(slug);
    const context = current ? current.context : await this.launch(slug, false);
    const page = context.pages()[Number(args.tab) || 0] ?? (await context.newPage());
    page.setDefaultTimeout(15_000);

    const locator = () => {
      if (args.role) {
        return page.getByRole(args.role as any, args.name ? { name: String(args.name), exact: true } : undefined);
      }
      if (!args.selector) throw new Error('需要提供 selector 或 role');
      return page.locator(String(args.selector));
    };

    const resultPath = async (ext: string) => {
      const out = join(sandbox.root, 'outputs');
      await mkdir(out, { recursive: true });
      return join(out, `browser-${randomUUID()}${ext}`);
    };

    if (op === 'open') {
      if (!args.url) throw new Error('open 操作需要提供 url');
      const url = new URL(String(args.url));
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅支持 HTTP(S) 链接');
      await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    } else if (op === 'click') {
      await locator().click();
    } else if (op === 'fill') {
      await locator().fill(String(args.text ?? ''));
    } else if (op === 'key') {
      if (!args.key) throw new Error('key 操作需要提供 key');
      await page.keyboard.press(String(args.key));
    } else if (op === 'upload') {
      if (!args.path) throw new Error('upload 操作需要提供本地文件路径 path');
      const resolvedFile = await sandbox.resolve(String(args.path), { mustExist: true, access: 'read' });
      await locator().setInputFiles(resolvedFile);
    } else if (op === 'download') {
      const wait = page.waitForEvent('download');
      await locator().click();
      const download = await wait;
      const dest = await resultPath(extname(download.suggestedFilename()) || '.bin');
      await download.saveAs(dest);
      return { path: sandbox.display(dest), canonical_path: dest };
    } else if (op === 'screenshot') {
      const dest = await resultPath('.png');
      await page.screenshot({ path: dest });
      const bytes = await readFile(dest);
      return {
        path: sandbox.display(dest),
        canonical_path: dest,
        image: { mime: 'image/png', data: bytes.toString('base64') },
      };
    } else if (!['read', 'tabs'].includes(op)) {
      throw new Error(`未知浏览器操作：${op}`);
    }

    const bodyText = await page.locator('body').innerText().catch(() => '');
    const aria = await page.locator('body').ariaSnapshot().catch(() => '');
    return {
      url: page.url(),
      title: await page.title().catch(() => ''),
      text: bodyText.slice(0, 20_000),
      snapshot: aria.slice(0, 20_000),
      tabs: context.pages().map((p, index) => ({ index, url: p.url() })),
    };
  }

  async closeAll() {
    const closes = [...this.contexts.values()].map((m) => m.context.close().catch(() => {}));
    this.contexts.clear();
    await Promise.all(closes);
  }
}
