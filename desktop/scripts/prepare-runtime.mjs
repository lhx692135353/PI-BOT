import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { deepStrictEqual } from 'node:assert';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { assertRuntimeBoundary } from './assert-package-boundary.cjs';

export function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status})`);
}

export function prepareRuntime(root, runtime) {
  const require = createRequire(resolve(root, 'package.json'));
  const manifests = ['package.json', '../packages/a2ui/package.json'].map((file) => require(resolve(root, file)));
  const deps = ['playwright', 'ws', 'zod', '@a2ui/web_core', 'zod-to-json-schema'];
  rmSync(runtime, { recursive: true, force: true });
  mkdirSync(resolve(runtime, 'bin'), { recursive: true });
  mkdirSync(resolve(runtime, 'licenses'));
  for (const file of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) {
    cpSync(resolve(root, '..', file), resolve(runtime, file));
  }
  cpSync(resolve(root, '../packages/markdown/licenses'), resolve(runtime, 'licenses/markdown'), { recursive: true });
  cpSync(process.execPath, resolve(runtime, process.platform === 'win32' ? 'bin/node.exe' : 'bin/node'));
  for (const file of ['server.mjs', 'cli.mjs']) {
    cpSync(resolve(root, 'packages/service/dist', file), resolve(runtime, file));
  }
  if (process.platform === 'win32') cpSync(resolve(root, 'native/dist/pi-bot-windows.exe'), resolve(runtime, 'pi-bot-windows.exe'));
  if (process.platform === 'darwin') {
    cpSync(resolve(root, 'native/dist/keychain'), resolve(runtime, 'keychain'));
    cpSync(resolve(root, 'native/dist/computer-use'), resolve(runtime, 'computer-use'));
    cpSync(resolve(root, 'native/dist/live-desktop'), resolve(runtime, 'live-desktop'));
  }
  writeFileSync(
    resolve(runtime, 'package.json'),
    JSON.stringify(
      {
        name: 'pi-bot-runtime',
        private: true,
        type: 'module',
        dependencies: Object.fromEntries(
          deps.map((name) => [name, manifests.map((m) => m.dependencies?.[name]).find(Boolean)]),
        ),
      },
      null,
      2,
    ),
  );
  const lock = resolve(root, 'runtime-package-lock.json');
  const lockDeps = JSON.parse(readFileSync(lock, 'utf8')).packages[''].dependencies;
  const manifestDeps = JSON.parse(readFileSync(resolve(runtime, 'package.json'), 'utf8')).dependencies;
  deepStrictEqual(manifestDeps, lockDeps, '桌面运行时依赖与 runtime-package-lock.json 不一致');
  cpSync(lock, resolve(runtime, 'package-lock.json'));
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error('请通过 npm run 调用打包脚本，以使用当前 npm CLI');
  run(process.execPath, [npmCli, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--workspaces=false'], runtime);
  assertRuntimeBoundary(runtime);
}
