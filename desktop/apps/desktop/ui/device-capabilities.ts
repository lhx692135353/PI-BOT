import type { Device } from '../../../packages/protocol/src/index.js';

const labels = new Map([
  ['files', '文件'],
  ['shell', '终端'],
  ['session-shell-v1', '会话终端'],
  ['browser', '浏览器'],
  ['desktop', '桌面操控'],
  ['coding-cli:codex', 'Codex'],
  ['coding-cli:cursor', 'Cursor'],
  ['coding-cli:claude', 'Claude'],
  ['phone', '手机'],
]);

export function deviceCapabilityLabels(device: Pick<Device, 'online' | 'capabilities'>): string[] {
  if (!device.online) return [];
  const caps = device.capabilities;
  const features = Array.isArray(caps) ? caps : caps?.features;
  if (!Array.isArray(features)) return [];
  const available = new Set(features);
  return [...labels].flatMap(([feature, label]) => available.has(feature) ? [label] : []);
}
