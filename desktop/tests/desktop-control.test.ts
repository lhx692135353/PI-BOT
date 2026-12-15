import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DesktopController, mapImagePoint } from '../packages/service/src/node-actions/desktop-control.js';

test('mapImagePoint applies display origin offset and image-to-logical scale', () => {
  const pt = mapImagePoint(500, 300, { originX: -1920, originY: 120, scaleX: 1.5, scaleY: 1.25 });
  assert.deepEqual(pt, { x: -1170, y: 495 });
  assert.deepEqual(mapImagePoint(undefined, 100, { originX: 100, originY: 20, scaleX: 2, scaleY: 2 }), {
    x: undefined,
    y: 220,
  });
});

test('DesktopController.status reports available=false when screen recording permission is denied on macOS', {
  skip: process.platform !== 'darwin',
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pibot-cu-test-'));
  const fakeBin = join(dir, 'fake-cu');
  writeFileSync(
    fakeBin,
    `#!/bin/sh
echo '{"available":false,"inputAvailable":true,"screenRecording":"denied","accessibility":"granted","width":1440,"height":900}'
`,
  );
  chmodSync(fakeBin, 0o755);
  const prev = process.env.PI_BOT_COMPUTER_USE_HELPER;
  process.env.PI_BOT_COMPUTER_USE_HELPER = fakeBin;
  try {
    const controller = new DesktopController();
    const st = await controller.status();
    assert.equal(st.available, false);
    assert.equal(st.inputAvailable, true);
    assert.equal(st.permissions?.screenRecording, 'denied');
  } finally {
    if (prev === undefined) delete process.env.PI_BOT_COMPUTER_USE_HELPER;
    else process.env.PI_BOT_COMPUTER_USE_HELPER = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
