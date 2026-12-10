import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

if (!process.argv[2]) throw new Error('请指定桌面服务的 runtime 目录');
const runtime = resolve(process.argv[2]);
const node = resolve(runtime, 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
const result = spawnSync(node, ['--input-type=module', '-'], {
  cwd: runtime, stdio: ['pipe', 'inherit', 'inherit'], timeout: 70_000, windowsHide: true,
  input: `
    import assert from 'node:assert/strict';
    import { isAbsolute, relative } from 'node:path';
    import { fileURLToPath } from 'node:url';
    import { chromium } from 'playwright';
    const modulePath = relative(process.cwd(), fileURLToPath(import.meta.resolve('playwright')));
    assert.ok(!isAbsolute(modulePath) && !modulePath.startsWith('..'), 'Playwright must come from the packaged runtime');
    const channel = process.env.PI_BOT_SMOKE_BROWSER_CHANNEL || 'chromium';
    assert.ok(['chromium', 'chrome'].includes(channel), 'Unsupported smoke browser channel');
    const browser = await chromium.launch({ channel });
    try {
      const page = await browser.newPage();
      await page.setContent('<title>Pi Bot runtime</title><h1>浏览器运行时验证</h1>');
      assert.equal(await page.title(), 'Pi Bot runtime');
      assert.equal(await page.locator('h1').textContent(), '浏览器运行时验证');
      console.log('Packaged Playwright smoke passed:', channel);
    } finally {
      await browser.close();
    }
  `,
});
if (result.error) throw result.error;
if (result.status !== 0) throw new Error(`打包服务的 Chromium 测试失败 (${result.status})`);
