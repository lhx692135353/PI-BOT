import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE_PROTOCOL_VERSION } from '@pi-bot/runtime-contracts';
import { NodeDaemon } from '../packages/service/src/node-daemon.js';
import { RING_BUFFER_BYTES } from '../packages/service/src/node-actions/session-shell.js';

const here = dirname(fileURLToPath(import.meta.url));

test('desktop manifest strips local Agent Harness and LLM SDK dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(here, '../package.json'), 'utf8'));
  const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const forbidden of [
    '@pi-bot/agent',
    '@earendil-works/pi-coding-agent',
    '@earendil-works/pi-ai',
    'typebox',
  ]) {
    assert.equal(forbidden in allDeps, false, `${forbidden} must not be present in desktop/package.json`);
  }
});

test('NodeDaemon enforces Sandbox library boundaries, single-call approved_grants, operation_status recovery and takeover broadcast', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pibot-node-daemon-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const libraryRoot = join(root, 'libraries');
  const outsideDir = join(root, 'outside-project');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.txt'), 'secret-data', 'utf8');

  const sent: any[] = [];
  const guiStates: any[] = [];
  const daemon = new NodeDaemon({
    libraryRoot,
    dataDir: join(root, 'data'),
    send: m => sent.push(m),
    onGuiStateChange: state => guiStates.push(state),
  });
  t.after(() => daemon.shutdown());

  const hello = await daemon.buildHello();
  assert.equal(hello.type, 'node_hello');
  assert.equal(hello.protocol, NODE_PROTOCOL_VERSION);
  assert.ok(hello.features.includes('files'));
  assert.ok(hello.features.includes('shell'));
  assert.ok(hello.features.includes('session-shell-v1'));

  const rpc = async (action: string, args: Record<string, unknown>, grants: { path: string; access: 'read' | 'write' | 'execute' }[] = [], opId = `op-${sent.length}`) => {
    const id = `rpc-${sent.length}`;
    await daemon.handleNodeRpc({
      id,
      operation_id: opId,
      action,
      slug: 'research-bot',
      args,
      approved_grants: grants,
    });
    const reply = sent.findLast(m => m.type === 'node_rpc_result' && m.id === id);
    assert.ok(reply);
    return reply;
  };

  // 1. Inside library write/read/edit/search/binary round-trip
  const w = await rpc('write_file', { path: 'notes/plan.md', content: 'alpha\nbeta\n' }, [], 'op-write-1');
  assert.equal(w.ok, true);
  assert.equal(w.result.path, 'notes/plan.md');

  // Reconnect recovery query via operation_status returns cached result
  const status = await rpc('operation_status', { target_operation_id: 'op-write-1' });
  assert.equal(status.ok, true);
  assert.equal(status.result.state, 'completed');
  assert.equal(status.result.result.path, 'notes/plan.md');

  const bin = Buffer.from([0, 128, 255, 42]);
  assert.equal((await rpc('file_write_bytes', { path: 'bin/raw.dat', base64: bin.toString('base64') })).ok, true);
  const readBin = await rpc('file_read_bytes', { path: 'bin/raw.dat' });
  assert.equal(readBin.ok, true);
  assert.deepEqual(Buffer.from(readBin.result.base64, 'base64'), bin);

  // 2. Outside library rejected without approved_grants; read grant does not permit write; root rejected
  const denied = await rpc('read_file', { path: join(outsideDir, 'secret.txt') });
  assert.equal(denied.ok, false);
  assert.equal(denied.error_info.code, 'forbidden');

  const rootApproval = await rpc('validate_approval', { path: parse(root).root, access: 'read' });
  assert.equal(rootApproval.ok, false);

  const validApproval = await rpc('validate_approval', { path: outsideDir, access: 'read' });
  assert.equal(validApproval.ok, true);
  assert.equal(validApproval.result.resource_type, 'directory');

  const grantedRead = await rpc('read_file', { path: join(outsideDir, 'secret.txt') }, [{ path: outsideDir, access: 'read' }]);
  assert.equal(grantedRead.ok, true);
  assert.equal(grantedRead.result.content, 'secret-data');

  const ungrantedWrite = await rpc('write_file', { path: join(outsideDir, 'secret.txt'), content: 'overwrite' }, [{ path: outsideDir, access: 'read' }]);
  assert.equal(ungrantedWrite.ok, false);
  assert.equal(ungrantedWrite.error_info.code, 'forbidden');

  // 3. Takeover broadcast
  daemon.setTakeover(true, '快捷键暂停');
  assert.equal(daemon.takeoverActive, true);
  assert.ok(sent.some(m => m.type === 'node_takeover' && m.active === true && m.reason === '快捷键暂停'));
  assert.equal(guiStates.at(-1)?.takeover, true);
  daemon.setTakeover(false);
  assert.equal(daemon.takeoverActive, false);
});

test('NodeDaemon advertises available features and pauses GUI mutations during takeover', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-node-gui-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sent: Record<string, any>[] = [];
  const daemon = new NodeDaemon({ libraryRoot: join(root, 'lib'), dataDir: root, send: m => sent.push(m) });
  t.after(() => daemon.shutdown());
  t.mock.method(daemon.browser, 'isAvailable', () => true);
  t.mock.method(daemon.desktop, 'status', async () => ({ available: false }));
  const browser = t.mock.method(daemon.browser, 'execute', async () => ({ ok: true }));
  const desktop = t.mock.method(daemon.desktop, 'input', async () => ({ ok: true }));
  const hello = await daemon.buildHello(['phone', 'phone']);
  assert.ok(hello.features.includes('browser'));
  assert.equal(hello.features.includes('desktop'), false);
  assert.equal(hello.features.filter(feature => feature === 'phone').length, 1);

  const rpc = async (action: string, args: Record<string, unknown> = {}) => {
    const id = `gui-${sent.length}`;
    await daemon.handleNodeRpc({ id, action, slug: 'gui-bot', args });
    return sent.findLast(m => m.type === 'node_rpc_result' && m.id === id);
  };
  daemon.setTakeover(true);
  for (const reply of [await rpc('browser', { op: 'click' }), await rpc('desktop_input')]) {
    assert.equal(reply?.ok, false);
    assert.equal(reply?.error_info.code, 'desktop_takeover_active');
  }
  assert.equal(browser.mock.callCount(), 0);
  assert.equal(desktop.mock.callCount(), 0);
  assert.equal((await rpc('browser', { op: 'tabs' }))?.ok, true);
  daemon.setTakeover(false);
  assert.equal((await rpc('browser', { op: 'click' }))?.ok, true);
  assert.equal(browser.mock.callCount(), 2);
});

test('SessionShellManager supports fast completion, yield_ms backgrounding, offset polling, stdin, 2 MiB ring buffer and kill', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pibot-session-shell-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sent: any[] = [];
  const daemon = new NodeDaemon({
    libraryRoot: join(root, 'lib'),
    dataDir: join(root, 'data'),
    send: m => sent.push(m),
  });
  t.after(() => daemon.shutdown());

  const rpc = async (action: string, args: Record<string, unknown>) => {
    const id = `shell-${sent.length}`;
    await daemon.handleNodeRpc({ id, operation_id: id, action, slug: 'shell-bot', args });
    const reply = sent.findLast(m => m.type === 'node_rpc_result' && m.id === id);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.result;
  };

  // Fast command finishes within yield_ms
  const fast = await rpc('command_exec', {
    command: process.platform === 'win32' ? '[Console]::Write("fast-ok")' : 'printf "fast-ok"',
    yield_ms: 5000,
  });
  assert.equal(fast.status, 'exited');
  assert.equal(fast.exit_code, 0);
  assert.equal(fast.output, 'fast-ok');

  // Long-running interactive session yields running session_id, accepts stdin, and resumes via offset!
  if (process.platform !== 'win32') {
    const slow = await rpc('command_exec', {
      run_id: 'run-interactive',
      command: 'printf "ready\\n"; read line; printf "got:%s\\n" "$line"; sleep 10',
      yield_ms: 250,
    });
    assert.equal(slow.status, 'running');
    assert.match(slow.output, /ready/);
    const sessionId = slow.session_id;

    const afterStdin = await rpc('command_poll', {
      session_id: sessionId,
      offset: slow.next_offset,
      stdin: 'hello-world\n',
      wait_ms: 500,
    });
    assert.match(afterStdin.output, /got:hello-world/);

    const killed = await rpc('command_poll', {
      session_id: sessionId,
      offset: afterStdin.next_offset,
      kill: true,
    });
    assert.equal(killed.status, 'exited');
  }

  // Ring buffer bounds output to RING_BUFFER_BYTES (2 MiB) while advancing truncated_before
  const over2MiB = RING_BUFFER_BYTES + 128 * 1024;
  const bigCmd =
    process.platform === 'win32'
      ? `[Console]::Write(('A' * ${over2MiB}))`
      : `"${process.execPath}" -e "process.stdout.write('A'.repeat(${over2MiB}))"`;
  const big = await rpc('command_exec', { command: bigCmd, yield_ms: 15_000 });
  assert.equal(big.status, 'exited');
  assert.equal(big.next_offset, over2MiB);
  assert.ok((big.truncated_before ?? 0) > 0, 'ring buffer reports evicted prefix offset');
  assert.ok(Buffer.byteLength(big.output, 'utf8') <= RING_BUFFER_BYTES);
});
