import assert from 'node:assert/strict';
import test from 'node:test';
import { deviceCapabilityLabels } from '../apps/desktop/ui/device-capabilities.js';

test('renders only known features advertised by online devices, in stable order', () => {
  const capabilities = { features: ['phone', 'coding-cli:claude', 'browser', 'files', 'files', 'desktop', 'shell', 'session-shell-v1', 'coding-cli:codex', 'coding-cli:cursor', 'preflight-v1', 'constructor'] };
  assert.deepEqual(deviceCapabilityLabels({ online: true, capabilities }), ['文件', '终端', '会话终端', '浏览器', '桌面操控', 'Codex', 'Cursor', 'Claude', '手机']);
  assert.deepEqual(deviceCapabilityLabels({ online: false, capabilities }), []);
  assert.deepEqual(deviceCapabilityLabels({ online: true }), []);
  assert.deepEqual(deviceCapabilityLabels({ online: true, capabilities: {} }), []);
});

test('accepts the current flat server response while capabilities.features rolls out', () => {
  assert.deepEqual(deviceCapabilityLabels({ online: true, capabilities: ['files', 'session-shell-v1'] }), ['文件', '会话终端']);
});
