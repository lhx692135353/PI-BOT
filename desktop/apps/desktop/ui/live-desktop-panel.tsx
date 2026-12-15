import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Device } from '../../../packages/protocol/src/index.js';
import { call, errorText } from './bridge.js';
import { Icon } from './icons.js';

type LiveDesktopMode = 'companion' | 'guide' | 'background' | 'drive';

interface LiveDesktopSessionState {
  active: boolean;
  mode: LiveDesktopMode;
  paused: boolean;
  pauseReason?: string;
}

interface LiveDesktopStatusResponse {
  available: boolean;
  inputAvailable?: boolean;
  permissions?: {
    screenRecording?: string;
    accessibility?: string;
  };
  screenRecording?: string;
  accessibility?: string;
  session?: LiveDesktopSessionState;
}

interface LiveDesktopObservation {
  image?: string | { mime?: string; data: string };
  width?: number;
  height?: number;
  changed?: boolean;
  app?: string;
  elements?: Array<{ ref: string; role: string; title?: string; value?: string }>;
  error?: string;
}

const MODES: Array<{ id: LiveDesktopMode; label: string; desc: string }> = [
  { id: 'companion', label: '陪伴', desc: '只看屏幕和语音聊天，不注入任何键鼠操作' },
  { id: 'guide', label: '教学标注', desc: '在屏幕上用高亮框和箭头指示位置，由你亲自点击' },
  { id: 'background', label: '后台操控', desc: '通过辅助功能直接操作控件，尽量不抢鼠标和焦点' },
  { id: 'drive', label: '直接操控', desc: '允许直接移动鼠标和输入按键，双击 Esc 随时急停' },
];

export function LiveDesktopPanel({
  devices,
  currentDeviceId,
  onClose,
}: {
  devices: Device[];
  currentDeviceId: string | null;
  onClose(): void;
}) {
  const candidates = useMemo(
    () => devices.filter((d) => d.online && !d.revoked_at),
    [devices],
  );
  const [deviceId, setDeviceId] = useState<string>(() => {
    if (currentDeviceId && candidates.some((d) => d.id === currentDeviceId)) return currentDeviceId;
    return candidates[0]?.id ?? '';
  });
  const [status, setStatus] = useState<LiveDesktopStatusResponse | null>(null);
  const [observation, setObservation] = useState<LiveDesktopObservation | null>(null);
  const [mode, setMode] = useState<LiveDesktopMode>('companion');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!deviceId && candidates[0]) setDeviceId(candidates[0].id);
  }, [candidates, deviceId]);

  const refresh = useCallback(async () => {
    if (!deviceId) return;
    setBusy(true);
    setError('');
    try {
      const nextStatus = await call<LiveDesktopStatusResponse>('liveDesktopStatus', { deviceId });
      setStatus(nextStatus);
      if (nextStatus.session?.mode) setMode(nextStatus.session.mode);
      const nextObs = await call<LiveDesktopObservation>('liveDesktopObserve', {
        deviceId,
        force: true,
      });
      setObservation(nextObs);
      if (nextObs.error) setError(nextObs.error);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }, [deviceId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const changeMode = async (next: LiveDesktopMode) => {
    if (!deviceId) return;
    setMode(next);
    setBusy(true);
    setError('');
    try {
      const res = await call<LiveDesktopSessionState | { session?: LiveDesktopSessionState }>('liveDesktopSession', {
        deviceId,
        action: status?.session?.active ? 'set_mode' : 'start',
        mode: next,
      });
      const nextSession = 'session' in res && res.session ? res.session : (res as LiveDesktopSessionState);
      if (nextSession?.mode) {
        setStatus((prev) => ({ ...(prev ?? { available: true }), session: nextSession }));
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const togglePause = async () => {
    if (!deviceId) return;
    const paused = status?.session?.paused === true;
    setBusy(true);
    setError('');
    try {
      const res = await call<LiveDesktopSessionState | { session?: LiveDesktopSessionState }>('liveDesktopSession', {
        deviceId,
        action: paused ? 'resume' : 'pause',
        reason: paused ? undefined : '桌面面板一键暂停',
      });
      const nextSession = 'session' in res && res.session ? res.session : (res as LiveDesktopSessionState);
      if (nextSession?.mode) {
        setStatus((prev) => ({ ...(prev ?? { available: true }), session: nextSession }));
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const quickAct = async (utterance: string) => {
    if (!deviceId) return;
    setBusy(true);
    setError('');
    try {
      await call('liveDesktopAct', { deviceId, utterance });
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const paused = status?.session?.paused === true;
  const activeModeMeta = MODES.find((item) => item.id === mode) ?? MODES[0];
  const screenRecording = status?.permissions?.screenRecording ?? status?.screenRecording;
  const accessibility = status?.permissions?.accessibility ?? status?.accessibility;
  const previewSrc = useMemo(() => {
    if (!observation?.image) return null;
    if (typeof observation.image === 'string') return `data:image/png;base64,${observation.image}`;
    if (observation.image.data) return `data:${observation.image.mime ?? 'image/png'};base64,${observation.image.data}`;
    return null;
  }, [observation]);

  return (
    <aside className="live-desktop-dock" aria-label="实时桌面助手">
      <section className="live-desktop-panel">
        <header className="phone-head">
          <div>
            <h2>实时桌面助手</h2>
            <p className="muted small">双击 Esc 随时急停接管</p>
          </div>
          <button type="button" className="ghost icon-button" aria-label="关闭实时桌面助手" onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </header>

        {candidates.length === 0 ? (
          <p className="muted small">当前没有在线电脑节点。</p>
        ) : (
          <>
            <label className="phone-device">
              目标电脑
              <select value={deviceId} onChange={(e) => setDeviceId(e.target.value)}>
                {candidates.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.label}{d.id === currentDeviceId ? '（本机）' : ''}
                  </option>
                ))}
              </select>
            </label>

            {status && (
              <div className="live-desktop-badges">
                <span className="pill">录屏：{screenRecording === 'granted' ? '已授权' : '未授权'}</span>
                <span className="pill">辅助功能：{accessibility === 'granted' ? '已授权' : '未授权'}</span>
              </div>
            )}

            <div className="live-desktop-modes" role="radiogroup" aria-label="协作模式">
              {MODES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={mode === item.id ? 'primary small' : 'ghost small'}
                  disabled={busy}
                  onClick={() => void changeMode(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <p className="muted small">{activeModeMeta.desc}</p>

            <div className="live-desktop-actions">
              <button
                type="button"
                className={paused ? 'primary' : 'danger'}
                disabled={busy}
                onClick={() => void togglePause()}
              >
                {paused ? '恢复控制' : '紧急暂停'}
              </button>
              <button type="button" className="ghost" disabled={busy} onClick={() => void refresh()}>
                {busy ? '刷新中…' : '刷新画面'}
              </button>
            </div>

            <div className="live-desktop-preview">
              {previewSrc ? (
                <img src={previewSrc} alt="实时桌面预览" />
              ) : (
                <p className="muted small">点击「刷新画面」查看当前桌面</p>
              )}
            </div>
            {observation && (
              <p className="muted small">
                {observation.app ? `前台应用：${observation.app} · ` : ''}
                可交互元素：{observation.elements?.length ?? 0} 个
              </p>
            )}

            <div className="live-desktop-quick">
              <button type="button" className="ghost small" disabled={busy} onClick={() => void quickAct('向上滚动')}>向上滚</button>
              <button type="button" className="ghost small" disabled={busy} onClick={() => void quickAct('向下滚动')}>向下滚</button>
              <button type="button" className="ghost small" disabled={busy} onClick={() => void quickAct('下一个标签')}>下个标签</button>
              <button type="button" className="ghost small" disabled={busy} onClick={() => void quickAct('放大')}>放大</button>
            </div>
          </>
        )}

        {error && <p className="error small">{error}</p>}
      </section>
    </aside>
  );
}
