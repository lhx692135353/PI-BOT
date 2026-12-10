import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { createPackage } = require('@electron/asar');
const { assertPackagedBoundary, assertRuntimeBoundary } = require('../scripts/assert-package-boundary.cjs');

test('checks actual ASAR and runtime contents for Agent SDK dependencies', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resources = join(root, 'resources');
  const runtime = join(resources, 'runtime');
  const modules = join(runtime, 'node_modules');
  const app = join(root, 'app');
  mkdirSync(modules, { recursive: true });
  mkdirSync(app);
  writeFileSync(join(runtime, 'server.mjs'), 'export {};');
  writeFileSync(join(runtime, 'cli.mjs'), 'export {};');
  const main = join(app, 'main.cjs');
  const asar = join(resources, 'app.asar');
  writeFileSync(main, 'exports.ok = true;');
  await createPackage(app, asar);
  assert.doesNotThrow(() => assertPackagedBoundary(resources));

  const indirect = join(modules, 'ordinary-package', 'node_modules', '@earendil-works', 'pi-coding-agent');
  mkdirSync(indirect, { recursive: true });
  assert.throws(() => assertPackagedBoundary(resources), /@earendil-works\/pi-coding-agent/);
  rmSync(indirect, { recursive: true });
  writeFileSync(join(runtime, 'server.mjs'), 'import "@earendil-works/pi-ai";');
  assert.throws(() => assertRuntimeBoundary(runtime), /@earendil-works\/pi-ai/);
  writeFileSync(join(runtime, 'server.mjs'), 'export {};');

  writeFileSync(main, 'require("@pi-bot/agent");');
  await createPackage(app, asar);
  assert.throws(() => assertPackagedBoundary(resources), /@pi-bot\/agent/);
});
