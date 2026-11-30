import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const palette = readFileSync(new URL('../../ios/PiBot/Common/Theme.swift', import.meta.url), 'utf8');
const row = readFileSync(new URL('../../ios/PiBot/Conversation/MessageRow.swift', import.meta.url), 'utf8');
const selectable = readFileSync(new URL('../../ios/PiBot/Common/SelectableText.swift', import.meta.url), 'utf8');
const css = readFileSync(new URL('../apps/desktop/ui/style.css', import.meta.url), 'utf8');
function iosColor(name: string, ironman: boolean): string {
  const expression = palette.match(new RegExp(`static var ${name}: Color \\{ ([^}]+) \\}`))?.[1];
  assert.ok(expression, name);
  const choice = expression.includes('isIronMan ?') ? expression.split(' ? ')[1]!.split(' : ')[ironman ? 0 : 1]!.trim() : expression.trim();
  if (choice === 'Color.white') return '#FFFFFF';
  return choice.match(/hexColor\("(#[0-9A-F]+)"\)/)?.[1] ?? iosColor(choice, ironman);
}
function luminance(hex: string): number {
  const channels = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  return channels.reduce((sum, v, i) => sum + [0.2126, 0.7152, 0.0722][i]! * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4), 0);
}
function ratio(a: string, b: string): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
}
function aa(label: string, fg: string, bg: string) {
  const value = ratio(fg, bg);
  console.log(`${label}: ${fg}/${bg} = ${value.toFixed(2)}:1`);
  assert.ok(value >= 4.5, `${label}: ${value}`);
}

test('iOS user bubble uses paired theme colors; default appearance is preserved', () => {
  assert.match(row, /color: UIColor\(user \? Palette.userMessageInk : Palette.ink\)/);
  assert.match(row, /user \? Palette.userMessageBackground : Palette.card/);
  assert.match(row, /user: user, markdown: !user/);
  for (const ironman of [false, true]) aa(`iOS user ${ironman}`, iosColor('userMessageInk', ironman), iosColor('userMessageBackground', ironman));
  assert.equal(iosColor('userMessageInk', false), '#FFFFFF');
  assert.equal(iosColor('userMessageBackground', false), '#1F1F23');
  assert.equal(iosColor('messageLink', false), '#F4692A');
  // Reproduces the old near-white-on-white failure without a device.
  assert.ok(ratio('#FFFFFF', iosColor('ink', true)) < 1.2);
});

test('iOS Iron Man links, quotes, code and timestamps pass AA and refresh on skin changes', () => {
  for (const [fg, bg] of [['ink', 'card'], ['messageLink', 'card'], ['muted', 'card'], ['muted', 'paper'], ['muted', 'accentSoft'], ['ink', 'codeBackground'], ['muted', 'codeBackground']]) {
    aa(`iOS ${fg}/${bg}`, iosColor(fg!, true), iosColor(bg!, true));
  }
  assert.match(selectable, /case "quote":[\s\S]*?UIColor\(Palette.muted\)/);
  assert.match(selectable, /case "code":[\s\S]*?UIColor\(Palette.codeBackground\)/);
  assert.equal((selectable.match(/view.linkTextAttributes = .*Palette.messageLink/g) ?? []).length, 2);
  assert.match(selectable, /private var key:[\s\S]*?Palette.codeBackground[\s\S]*?Palette.muted/);
});

test('mobile Web computed styles pass AA for default/Iron Man, light/dark', { skip: !process.env.PI_BOT_TEST_BROWSER }, async () => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PI_BOT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PI_BOT_CHROMIUM_EXECUTABLE }
      : { channel: process.env.PI_BOT_TEST_BROWSER === 'chrome' ? 'chrome' : 'chromium' }),
  });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.setContent(`<style>${css}</style><div class="msg user"><div class="bubble">用户文字 https://example.com &gt; 引用 \`代码\`</div><div class="meta">12:34</div></div><div class="msg bot"><div class="bubble markdown"><a href="#">链接</a><blockquote>引用</blockquote><code>代码</code><pre>代码块</pre></div></div>`);
    for (const skin of ['default', 'ironman']) for (const theme of ['light', 'dark']) {
      await page.evaluate(({ skin, theme }) => { document.documentElement.dataset.skin = skin; document.documentElement.dataset.theme = theme; }, { skin, theme });
      const colors: Array<{ selector: string; fg: string; bg: string }> = await page.evaluate(`(() => {
        const root = getComputedStyle(document.documentElement);
        const hex = (rgb) => '#' + rgb.match(/\\d+/g).slice(0, 3).map(x => Number(x).toString(16).padStart(2, '0')).join('');
        return ['.msg.user .bubble', '.meta', '.markdown a', '.markdown blockquote', '.markdown code', '.markdown pre'].map(selector => {
          const style = getComputedStyle(document.querySelector(selector));
          const bg = style.backgroundColor === 'rgba(0, 0, 0, 0)' ? root.getPropertyValue(selector === '.meta' ? '--bg' : '--panel').trim() : hex(style.backgroundColor);
          return { selector, fg: hex(style.color), bg };
        });
      })()`);
      for (const { selector, fg, bg } of colors) aa(`Web ${skin}/${theme} ${selector}`, fg, bg);
    }
  } finally { await browser.close(); }
});
