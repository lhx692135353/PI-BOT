import { DesktopController, type DesktopStatus } from '../node-actions/desktop-control.js';
import {
  matchInstantCommand,
  requiresConfirmation,
  type InstantAction,
  type LiveDesktopMode,
} from './instant-commands.js';
import { LiveDesktopBridge } from './native-bridge.js';

export interface LiveDesktopSessionState {
  active: boolean;
  mode: LiveDesktopMode;
  targetApp?: string;
  privateMode: boolean;
  paused: boolean;
  pauseReason?: string;
  updatedAt: number;
}

export interface LiveDesktopManagerOptions {
  desktop: DesktopController;
  onEmergencyStop?: (reason: string) => void;
  onStateChange?: (state: LiveDesktopSessionState) => void;
}

export class LiveDesktopManager {
  private bridge: LiveDesktopBridge;
  private desktop: DesktopController;
  private state: LiveDesktopSessionState = {
    active: false,
    mode: 'companion',
    privateMode: false,
    paused: false,
    updatedAt: Date.now(),
  };
  private lastInstantAction: InstantAction | null = null;
  private lastObservation: Record<string, unknown> | null = null;
  private onEmergencyStop?: (reason: string) => void;
  private onStateChange?: (state: LiveDesktopSessionState) => void;

  constructor(options: LiveDesktopManagerOptions) {
    this.desktop = options.desktop;
    this.onEmergencyStop = options.onEmergencyStop;
    this.onStateChange = options.onStateChange;
    this.bridge = new LiveDesktopBridge({
      onEvent: (ev) => {
        if (ev.event === 'double_esc') {
          this.pause('双击 Esc 紧急停止');
          this.onEmergencyStop?.('双击 Esc 紧急停止');
        }
      },
    });
  }

  get sessionState(): LiveDesktopSessionState {
    return { ...this.state };
  }

  isPersistentHelperAvailable(): boolean {
    return this.bridge.isAvailable();
  }

  async status(): Promise<DesktopStatus & { persistent?: boolean; session: LiveDesktopSessionState }> {
    if (this.bridge.isAvailable()) {
      try {
        const res = await this.bridge.call({ op: 'status' }, 4000);
        return {
          available: Boolean(res.available),
          inputAvailable: Boolean(res.inputAvailable),
          permissions: {
            screenRecording: res.screenRecording ?? 'not_determined',
            accessibility: res.accessibility ?? 'not_determined',
          },
          width: res.width,
          height: res.height,
          persistent: true,
          session: this.sessionState,
        };
      } catch {
        // Fall back to legacy DesktopController status.
      }
    }
    const base = await this.desktop.status();
    return { ...base, persistent: false, session: this.sessionState };
  }

  configureSession(args: {
    action: 'start' | 'pause' | 'resume' | 'stop' | 'set_mode' | 'status';
    mode?: LiveDesktopMode;
    app?: string;
    private_mode?: boolean;
    reason?: string;
  }): LiveDesktopSessionState {
    const now = Date.now();
    switch (args.action) {
      case 'start':
        this.state = {
          active: true,
          mode: args.mode ?? this.state.mode ?? 'companion',
          targetApp: args.app ?? this.state.targetApp,
          privateMode: args.private_mode ?? this.state.privateMode,
          paused: false,
          pauseReason: undefined,
          updatedAt: now,
        };
        break;
      case 'set_mode':
        this.state = {
          ...this.state,
          active: true,
          mode: args.mode ?? this.state.mode,
          targetApp: args.app !== undefined ? args.app : this.state.targetApp,
          privateMode: args.private_mode !== undefined ? args.private_mode : this.state.privateMode,
          updatedAt: now,
        };
        break;
      case 'pause':
        this.state = {
          ...this.state,
          paused: true,
          pauseReason: args.reason ?? '已暂停实时桌面会话',
          updatedAt: now,
        };
        break;
      case 'resume':
        this.state = {
          ...this.state,
          active: true,
          paused: false,
          pauseReason: undefined,
          updatedAt: now,
        };
        break;
      case 'stop':
        this.state = {
          active: false,
          mode: 'companion',
          targetApp: undefined,
          privateMode: false,
          paused: false,
          pauseReason: undefined,
          updatedAt: now,
        };
        if (this.bridge.isAvailable()) {
          void this.bridge.call({ op: 'clear_overlay' }, 2000).catch(() => {});
        }
        break;
      case 'status':
        return this.sessionState;
    }
    this.onStateChange?.(this.sessionState);
    return this.sessionState;
  }

  pause(reason: string) {
    this.configureSession({ action: 'pause', reason });
    if (this.bridge.isAvailable()) {
      void this.bridge.call({ op: 'clear_overlay' }, 2000).catch(() => {});
    }
  }

  async observe(libraryDirPath: string, args: {
    display?: number;
    app?: string;
    limit?: number;
    force?: boolean;
    max_long_side?: number;
  } = {}): Promise<Record<string, unknown>> {
    if (this.bridge.isAvailable()) {
      const res = await this.bridge.call({
        op: 'observe',
        display: args.display ?? 0,
        app: args.app ?? this.state.targetApp,
        limit: args.limit ?? 100,
        force: args.force ?? false,
        maxLongSide: args.max_long_side ?? 1568,
      });
      const result = {
        changed: Boolean(res.changed),
        timestamp_ms: res.timestampMs,
        fingerprint: res.fingerprint,
        display: res.display,
        width: res.width,
        height: res.height,
        logical_width: res.logicalWidth,
        logical_height: res.logicalHeight,
        origin_x: res.originX,
        origin_y: res.originY,
        app: res.app,
        bundle_id: res.bundleId,
        elements: Array.isArray(res.elements) ? res.elements : [],
        mode: this.state.mode,
        paused: this.state.paused,
        image: res.imageBase64 ? { mime: 'image/png', data: String(res.imageBase64) } : undefined,
      };
      this.lastObservation = result;
      return result;
    }
    const shot = await this.desktop.screenshot(libraryDirPath, args.display ?? 0);
    const result = {
      ...shot,
      changed: true,
      timestamp_ms: Date.now(),
      elements: [],
      mode: this.state.mode,
      paused: this.state.paused,
    };
    this.lastObservation = result;
    return result;
  }

  async find(args: { query: string; role?: string; app?: string; limit?: number }): Promise<Record<string, unknown>> {
    if (!this.bridge.isAvailable()) {
      return { matches: [], note: '当前平台不支持本地 AX 元素树检索，请使用 desktop_screenshot 视觉定位' };
    }
    const res = await this.bridge.call({
      op: 'find',
      query: args.query,
      role: args.role,
      app: args.app ?? this.state.targetApp,
      limit: args.limit ?? 8,
    });
    return { matches: Array.isArray(res.matches) ? res.matches : [] };
  }

  async act(args: {
    action?: string;
    utterance?: string;
    mode?: LiveDesktopMode;
    ref?: string;
    app?: string;
    x?: number;
    y?: number;
    x2?: number;
    y2?: number;
    button?: number;
    key?: string;
    text?: string;
    direction?: 'up' | 'down' | 'left' | 'right';
    steps?: number;
    confirmed?: boolean;
    target_title?: string;
  }): Promise<Record<string, unknown>> {
    if (this.state.paused) {
      throw new Error(this.state.pauseReason || '实时桌面会话已暂停，请恢复后再执行');
    }

    let resolvedArgs = { ...args };
    let matchedInstant = false;
    if (!resolvedArgs.action && resolvedArgs.utterance) {
      const instant = matchInstantCommand(resolvedArgs.utterance, this.lastInstantAction);
      if (!instant) {
        return { matched: false, needs_planner: true, utterance: resolvedArgs.utterance };
      }
      matchedInstant = true;
      this.lastInstantAction = instant;
      resolvedArgs = {
        ...resolvedArgs,
        action: instant.action,
        direction: instant.direction,
        steps: instant.steps,
        key: instant.key,
        text: instant.text,
        app: instant.app,
      };
    }

    const mode: LiveDesktopMode = resolvedArgs.mode ?? (this.state.active ? this.state.mode : 'drive');
    if (mode === 'companion' || mode === 'guide') {
      throw new Error(`当前模式（${mode}）仅用于观察或教学标注，不执行键鼠动作`);
    }

    if (!resolvedArgs.confirmed) {
      const risk = requiresConfirmation({
        action: resolvedArgs.action,
        text: resolvedArgs.text,
        targetTitle: resolvedArgs.target_title,
        key: resolvedArgs.key,
      });
      if (risk.risky) {
        return { ok: false, needs_confirmation: true, reason: risk.reason };
      }
    }

    if (this.bridge.isAvailable()) {
      const res = await this.bridge.call({
        op: 'act',
        mode,
        action: resolvedArgs.action,
        ref: resolvedArgs.ref,
        app: resolvedArgs.app,
        x: resolvedArgs.x,
        y: resolvedArgs.y,
        x2: resolvedArgs.x2,
        y2: resolvedArgs.y2,
        button: resolvedArgs.button,
        key: resolvedArgs.key,
        text: resolvedArgs.text,
        direction: resolvedArgs.direction,
        steps: resolvedArgs.steps,
      });
      return { ok: true, via: res.via, mode, instant: matchedInstant };
    }

    // Non-macOS fallback to existing DesktopController for standard input types.
    const fallbackRes = await this.desktop.input({
      type: resolvedArgs.action,
      x: resolvedArgs.x,
      y: resolvedArgs.y,
      x2: resolvedArgs.x2,
      y2: resolvedArgs.y2,
      button: resolvedArgs.button,
      key: resolvedArgs.key,
      text: resolvedArgs.text,
      direction: resolvedArgs.direction,
      steps: resolvedArgs.steps,
    });
    return { ...fallbackRes, mode, instant: matchedInstant };
  }

  async guide(args: {
    annotations: Array<{
      kind: 'point' | 'circle' | 'arrow' | 'highlight' | 'clear';
      x?: number;
      y?: number;
      x2?: number;
      y2?: number;
      width?: number;
      height?: number;
      radius?: number;
      label?: string;
      ttl_ms?: number;
    }>;
  }): Promise<Record<string, unknown>> {
    if (!this.bridge.isAvailable()) {
      return { ok: false, error: '当前平台不支持原生屏幕标注覆盖层' };
    }
    const mapped = (args.annotations ?? []).map((a) => ({
      kind: a.kind,
      x: a.x,
      y: a.y,
      x2: a.x2,
      y2: a.y2,
      width: a.width,
      height: a.height,
      radius: a.radius,
      label: a.label,
      ttlMs: a.ttl_ms ?? 6000,
    }));
    const res = await this.bridge.call({ op: 'guide', annotations: mapped });
    return { ok: true, count: res.count ?? mapped.length };
  }

  getLastObservationSummary() {
    if (!this.lastObservation) return null;
    const { image: _img, ...rest } = this.lastObservation as Record<string, unknown>;
    return rest;
  }

  async close(): Promise<void> {
    await this.bridge.close();
  }
}
