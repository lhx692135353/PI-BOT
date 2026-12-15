export type LiveDesktopMode = 'companion' | 'guide' | 'background' | 'drive';

export interface InstantAction {
  action: 'scroll' | 'key' | 'click' | 'double_click' | 'right_click' | 'text' | 'open';
  direction?: 'up' | 'down' | 'left' | 'right';
  steps?: number;
  key?: string;
  text?: string;
  app?: string;
  summary: string;
}

const APP_ALIAS: Record<string, string> = {
  safari: 'Safari',
  chrome: 'Google Chrome',
  finder: 'Finder',
  访达: 'Finder',
  terminal: 'Terminal',
  终端: 'Terminal',
  notes: 'Notes',
  备忘录: 'Notes',
  mail: 'Mail',
  邮件: 'Mail',
  wechat: 'WeChat',
  微信: 'WeChat',
  slack: 'Slack',
  vscode: 'Visual Studio Code',
  cursor: 'Cursor',
};

/**
 * Deterministic instant command matcher for zero-model-latency desktop operations.
 * Returns null when the utterance needs a planner/LLM.
 */
export function matchInstantCommand(
  utterance: string,
  lastAction?: InstantAction | null,
): InstantAction | null {
  const raw = utterance.trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();

  // Repeat last scroll ("again" / "再来一次" / "再滚一点")
  if (
    lastAction?.action === 'scroll' &&
    /^(again|more|a little more|再来一次|继续|再滚一点|多滚一点)$/i.test(lower)
  ) {
    const half = /^(a little more|再滚一点)$/i.test(lower);
    const steps = half ? Math.max(1, Math.round((lastAction.steps ?? 5) / 2)) : lastAction.steps ?? 5;
    return { ...lastAction, steps, summary: `重复滚动（${lastAction.direction ?? 'down'} ${steps}）` };
  }

  // Scroll up / down / left / right
  const scrollEn = lower.match(/^scroll\s+(up|down|left|right)(?:\s+(\d+|a little|a bit))?$/);
  if (scrollEn) {
    const direction = scrollEn[1] as 'up' | 'down' | 'left' | 'right';
    const qty = scrollEn[2];
    const steps = qty === 'a little' || qty === 'a bit' ? 2 : qty ? Math.min(30, Math.max(1, Number(qty))) : 5;
    return { action: 'scroll', direction, steps, summary: `向${direction}滚动 ${steps}` };
  }
  const scrollZh = raw.match(/^(?:往|向)?(上|下|左|右)滚(?:动)?(?:一点|一下|(\d+))?$/);
  if (scrollZh) {
    const map: Record<string, 'up' | 'down' | 'left' | 'right'> = { 上: 'up', 下: 'down', 左: 'left', 右: 'right' };
    const direction = map[scrollZh[1]];
    const steps = scrollZh[2] ? Math.min(30, Math.max(1, Number(scrollZh[2]))) : raw.includes('一点') ? 2 : 5;
    return { action: 'scroll', direction, steps, summary: `向${scrollZh[1]}滚动` };
  }

  // Tab navigation
  if (/^(next tab|下一个标签页|切换标签页|下个标签)$/.test(lower)) {
    return { action: 'key', key: 'ctrl+tab', summary: '切换到下一个标签页' };
  }
  if (/^(previous tab|prev tab|上一个标签页|上个标签)$/.test(lower)) {
    return { action: 'key', key: 'ctrl+shift+tab', summary: '切换到上一个标签页' };
  }

  // Zoom
  if (/^(zoom in|放大|放大一点)$/.test(lower)) {
    return { action: 'key', key: 'cmd+=', summary: '放大视图' };
  }
  if (/^(zoom out|缩小|缩小一点)$/.test(lower)) {
    return { action: 'key', key: 'cmd+-', summary: '缩小视图' };
  }

  // Explicit key press
  const pressMatch = lower.match(/^(?:press|按|按下)\s+([a-z0-9+_-]+)$/);
  if (pressMatch) {
    return { action: 'key', key: pressMatch[1], summary: `按键 ${pressMatch[1]}` };
  }

  // Simple click variants (at current cursor)
  if (/^(click|点一下|点击)$/.test(lower)) {
    return { action: 'click', summary: '单击当前指针位置' };
  }
  if (/^(double click|双击)$/.test(lower)) {
    return { action: 'double_click', summary: '双击当前指针位置' };
  }
  if (/^(right click|右键|右键点击)$/.test(lower)) {
    return { action: 'right_click', summary: '右键点击当前指针位置' };
  }

  // Direct text typing: type "..." or 输入 "..."
  const typeQuoted = raw.match(/^(?:type|输入)\s+["“](.+?)["”]$/i);
  if (typeQuoted) {
    return { action: 'text', text: typeQuoted[1], summary: `输入文本「${typeQuoted[1].slice(0, 20)}」` };
  }

  // Open app: open Safari / 打开 微信
  const openMatch = raw.match(/^(?:open|打开)\s+([A-Za-z0-9\u4e00-\u9fa5 ._-]{1,40})$/i);
  if (openMatch) {
    const target = openMatch[1].trim();
    const resolved = APP_ALIAS[target.toLowerCase()] ?? target;
    return { action: 'open', app: resolved, summary: `打开应用 ${resolved}` };
  }

  return null;
}

const RISKY_TEXT_PATTERN = /(password|passwd|密码|支付|付款|转账|确认购买|confirm\s+purchase|delete\s+all|rm\s+-rf|删除全部)/i;

export function requiresConfirmation(input: {
  action?: string;
  text?: string;
  targetTitle?: string;
  key?: string;
}): { risky: boolean; reason?: string } {
  const combined = `${input.targetTitle ?? ''} ${input.text ?? ''}`;
  if (RISKY_TEXT_PATTERN.test(combined)) {
    return { risky: true, reason: '涉及敏感操作（凭证、支付或批量删除），需要人工确认' };
  }
  if (input.action === 'press_ref' && input.targetTitle && /(发送|send|delete|删除|支付|pay|购买|buy|submit)/i.test(input.targetTitle)) {
    return { risky: true, reason: `即将触发高风险按钮「${input.targetTitle}」，需要人工确认` };
  }
  return { risky: false };
}
