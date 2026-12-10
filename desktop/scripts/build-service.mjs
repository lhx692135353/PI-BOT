import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const workspace = {
  name: 'pi-bot-workspace',
  setup(build) {
    build.onResolve({ filter: /^@pi-bot\/generative-ui$/ }, () => ({
      path: resolve('../packages/generative-ui/src/catalog.generated.ts'),
    }));
    build.onResolve({ filter: /^zod$/ }, (args) =>
      args.importer.replaceAll('\\', '/').includes('packages/a2ui/')
        ? { path: createRequire(resolve('../packages/a2ui/package.json')).resolve('zod') }
        : undefined,
    );
    build.onResolve({ filter: /^@pi-bot\/(bot-face|a2ui|runtime-contracts)$/ }, (args) => ({
      path: resolve('../packages', args.path.split('/')[1], 'src/index.ts'),
    }));
  },
};

export async function buildService() {
  await build({
    entryPoints: {
      server: 'packages/service/src/server.ts',
      cli: 'packages/service/src/cli.ts',
      paths: 'packages/service/src/paths.ts',
    },
    outdir: 'packages/service/dist',
    outExtension: { '.js': '.mjs' },
    plugins: [workspace],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    sourcemap: true,
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildService();
