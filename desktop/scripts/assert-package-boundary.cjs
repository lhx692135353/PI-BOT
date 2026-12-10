const { extractFile, listPackage, uncache } = require('@electron/asar');
const { existsSync, readFileSync, readdirSync } = require('node:fs');
const { join, sep } = require('node:path');

const names = /(?:^|[^\w@-])(@pi-bot\/agent|@earendil-works\/pi-coding-agent|@earendil-works\/pi-ai|packages\/agent\/src)(?=$|[^\w-])/;
const inspectContent = /(?:\.[cm]?js(?:\.map)?|(?:^|\/)package(?:-lock)?\.json)$/;

function assertClean(value, location) {
  const match = value.match(names);
  if (match) throw new Error(`桌面打包产物包含 Agent SDK ${match[1]}：${location}`);
}

function walk(dir, relative = '') {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const name = `${relative}${entry.name}`;
    assertClean(name, path);
    if (entry.isDirectory()) walk(path, `${name}/`);
    else if (entry.isFile() && inspectContent.test(name)) assertClean(readFileSync(path, 'utf8'), path);
  }
}

function assertRuntimeBoundary(runtime) {
  for (const entry of ['server.mjs', 'cli.mjs', 'node_modules']) {
    if (!existsSync(join(runtime, entry))) throw new Error(`缺少打包运行时内容：${join(runtime, entry)}`);
  }
  walk(runtime);
}

function assertPackagedBoundary(resources) {
  const archive = join(resources, 'app.asar');
  uncache(archive);
  for (const raw of listPackage(archive)) {
    const path = raw.replace(/^[/\\]/, '').replaceAll('\\', '/');
    assertClean(path, `${archive}:${path}`);
    if (inspectContent.test(path)) assertClean(extractFile(archive, path.replaceAll('/', sep)).toString('utf8'), `${archive}:${path}`);
  }
  if (existsSync(`${archive}.unpacked`)) walk(`${archive}.unpacked`);
  assertRuntimeBoundary(join(resources, 'runtime'));
}

module.exports = { assertPackagedBoundary, assertRuntimeBoundary };
