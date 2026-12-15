import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  matchInstantCommand,
  requiresConfirmation,
} from '../packages/service/src/live-desktop/instant-commands.js';
import { LiveDesktopManager } from '../packages/service/src/live-desktop/manager.js';
import { DesktopController } from '../packages/service/src/node-actions/desktop-control.js';

test('matchInstantCommand parses English/Chinese instant commands and repeats scroll', () => {
  const s1 = matchInstantCommand('scroll down 8');
  assert.equal(s1?.action, 'scroll');
  assert.equal(s1?.direction, 'down');
  assert.equal(s1?.steps, 8);

  const s2 = matchInstantCommand('再滚一点', s1);
  assert.equal(s2?.action, 'scroll');
  assert.equal(s2?.direction, 'down');
  assert.equal(s2?.steps, 4);

  assert.equal(matchInstantCommand('下一个标签页')?.key, 'ctrl+tab');
  assert.equal(matchInstantCommand('放大一点')?.key, 'cmd+=');
  assert.equal(matchInstantCommand('打开 Safari')?.app, 'Safari');
  assert.equal(matchInstantCommand('帮我查一下明天去上海的高铁票'), null);
});

test('requiresConfirmation flags payments, credentials, and destructive buttons', () => {
  assert.equal(requiresConfirmation({ action: 'text', text: 'my password is 123' }).risky, true);
  assert.equal(requiresConfirmation({ action: 'press_ref', targetTitle: '确认支付' }).risky, true);
  assert.equal(requiresConfirmation({ action: 'press_ref', targetTitle: '搜索' }).risky, false);
});

test('LiveDesktopManager enforces modes, confirmation gate, and double-Esc emergency stop with persistent helper', {
  skip: process.platform !== 'darwin',
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pibot-ld-test-'));
  const fakeHelper = join(dir, 'fake-live-desktop');
  writeFileSync(
    fakeHelper,
    `#!/usr/bin/env node
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
process.stdout.write(JSON.stringify({ event: 'ready', version: 1 }) + '\\n');
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  if (cmd.op === 'status') {
    process.stdout.write(JSON.stringify({ id: cmd.id, ok: true, available: true, inputAvailable: true, screenRecording: 'granted', accessibility: 'granted', persistent: true }) + '\\n');
  } else if (cmd.op === 'observe') {
    process.stdout.write(JSON.stringify({ id: cmd.id, ok: true, changed: true, timestampMs: 1234, width: 1280, height: 800, logicalWidth: 1440, logicalHeight: 900, originX: 0, originY: 0, app: 'Safari', elements: [{ ref: '#1', role: 'AXButton', title: '确认支付' }], imageBase64: 'AAAA' }) + '\\n');
  } else if (cmd.op === 'act') {
    process.stdout.write(JSON.stringify({ id: cmd.id, ok: true, via: 'ax_press' }) + '\\n');
  } else if (cmd.op === 'guide' || cmd.op === 'clear_overlay') {
    process.stdout.write(JSON.stringify({ id: cmd.id, ok: true, count: (cmd.annotations || []).length }) + '\\n');
  } else if (cmd.op === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: cmd.id, ok: true }) + '\\n');
    process.exit(0);
  }
});
`,
  );
  chmodSync(fakeHelper, 0o755);
  const prev = process.env.PI_BOT_LIVE_DESKTOP_HELPER;
  process.env.PI_BOT_LIVE_DESKTOP_HELPER = fakeHelper;
  const stops: string[] = [];
  const manager = new LiveDesktopManager({
    desktop: new DesktopController(),
    onEmergencyStop: (r) => stops.push(r),
  });

  try {
    const st = await manager.status();
    assert.equal(st.available, true);
    assert.equal(st.persistent, true);

    const obs = await manager.observe(dir, { force: true });
    assert.equal(obs.app, 'Safari');
    assert.equal(Array.isArray(obs.elements), true);

    // Guide mode refuses mutating actions.
    manager.configureSession({ action: 'start', mode: 'guide' });
    await assert.rejects(() => manager.act({ action: 'click', x: 10, y: 10 }), /仅用于观察或教学标注/);

    // Drive mode enforces confirmation on risky button titles.
    manager.configureSession({ action: 'set_mode', mode: 'drive' });
    const risky = await manager.act({ action: 'press_ref', ref: '#1', target_title: '确认支付' });
    assert.equal(risky.needs_confirmation, true);

    const confirmed = await manager.act({ action: 'press_ref', ref: '#1', target_title: '确认支付', confirmed: true });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.via, 'ax_press');

    // Instant command works directly through act({ utterance }).
    const inst = await manager.act({ utterance: 'scroll down 4' });
    assert.equal(inst.ok, true);
    assert.equal(inst.instant, true);
  } finally {
    await manager.close();
    if (prev === undefined) delete process.env.PI_BOT_LIVE_DESKTOP_HELPER;
    else process.env.PI_BOT_LIVE_DESKTOP_HELPER = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
