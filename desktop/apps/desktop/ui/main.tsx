import { orderBots } from './conversation-order.js';
import { confirmAction, showNotice } from './dialogs.js';
import { StrictMode, useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { PiBot } from './bot-avatar.js';
import { DEFAULT_AVATAR, moodFor, sleepLabel, type Mood } from '@pi-bot/bot-face';
import type { AccountState, AppEvent, Bot, CloudComputer, Device, LocalActivity, Message, MessagePage, ModelOption } from '../../../packages/protocol/src/index.js';
import { uniqueById } from './unique.js';
import { bridge, call, errorText } from './bridge.js';
import { BotEditor } from './editor.js';
import { deviceCapabilityLabels } from './device-capabilities.js';
import { Timeline } from './timeline.js';
import { appendOptimistic, applyStream, clearTimelines, mergeOlder, mergeTail, readBots, readTimeline, settleOptimistic, writeBots, writeTimeline, type TimelinePage } from './timeline-cache.js';
import { BotListItem } from './bot-list-item.js';
import { ClientUpdates } from './client-updates.js';
import { SavedAuthorizations } from './saved-authorizations.js';
import { phoneAssociationKey } from './phone-client.js';
import { DevicePhoneButton, PhoneDock } from './phone-control.js';
import { ThemeToggle } from './theme.js';
import { getSkin, SkinPicker, syncSkinFromServer } from './skin.js';
import { IronManIntro } from './ironman-intro.js';
import { Icon } from './icons.js';
import { VoiceCall, type VoiceHandle } from './call.js';
import { LiveDesktopPanel } from './live-desktop-panel.js';
import { onMeetingActivity, startMeetingCapture, stopMeetingCapture } from './meeting-audio.js';
import './style.css';

const ORANGE = DEFAULT_AVATAR;

function Login({ state }: { state: AccountState }) {
  const [serverUrl, setServerUrl] = useState(state.serverUrl ?? '');
  const serverUrlEdited = useRef(false);
  const [username, setUsername] = useState(state.user?.username ?? '');
  const [password, setPassword] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [mood, setMood] = useState<Mood>(state.connection === 'revoked' ? 'error' : 'idle');
  const [error, setError] = useState(state.connection === 'revoked' ? '这台电脑已被解绑或账号不可用，请重新登录。' : '');
  useEffect(() => {
    if (state.serverUrl || serverUrlEdited.current) return;
    let active = true;
    void bridge.defaultServerUrl().then(url => {
      if (active && !serverUrlEdited.current) setServerUrl(url);
    });
    return () => { active = false; };
  }, [state.serverUrl]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setMood('thinking'); setError('');
    try {
      await call('login', { serverUrl, username, password, label: await bridge.computerName() });
      setMood('celebrate');
    } catch (err) { setMood('error'); setError(errorText(err)); }
  };
  return (
    <div className="login">
      <div className="login-appearance"><ThemeToggle compact /></div>
      <form className="login-card" onSubmit={submit}>
        <PiBot avatar={ORANGE} mood={mood} size={150} followPointer />
        <h1>Pi Bot</h1>
        <p className="muted">登录后，这台电脑就是你的 Bot 们工作的电脑。<br />它们的资料库放在 ~/pi-bot。</p>
        <label>用户名<input value={username} onChange={e => setUsername(e.target.value)} autoFocus autoComplete="username" /></label>
        <label>密码<input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" /></label>
        {advanced
          ? <label>服务器地址<input value={serverUrl} onChange={e => { serverUrlEdited.current = true; setServerUrl(e.target.value); }} /></label>
          : <button type="button" className="link" onClick={() => setAdvanced(true)}>服务器：{serverUrl.replace(/^https?:\/\//, '')}</button>}
        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={!serverUrl.trim() || !username || !password || mood === 'thinking'}>登录并绑定这台电脑</button>
        <p className="muted small">账号由管理员创建。一个账号可以绑定多台 Mac 或 Linux电脑；每个 Bot 选择一台执行。</p>
      </form>
    </div>
  );
}

function botMood(bot: Bot, activity: LocalActivity | undefined, now: number): Mood {
  if (bot.activity?.status && ['running', 'waiting_approval', 'queued'].includes(bot.activity.status)) return moodFor({ status: bot.activity.status, tool: bot.activity.tool });
  if (activity && (!bot.activity || (bot.latest_run?.id === activity.runId && ['running', 'queued', 'waiting_approval'].includes(bot.latest_run.status)))) return activity.mood;
  const run = bot.latest_run;
  return moodFor({ status: run?.status ?? null, finishedAt: run?.finished_at ? Date.parse(run.finished_at) : null, lastActiveAt: Date.parse(bot.last_active_at), now });
}
function statusLine(bot: Bot, mood: Mood, now: number) {
  if (bot.activity?.summary) return bot.activity.summary;
  if (bot.pending_approvals.length) return '等你批准…';
  if (mood === 'thinking') return '思考中…';
  if (mood === 'working') return '工作中…';
  if (mood === 'searching') return '查找中…';
  if (mood === 'sleeping') return `睡着了 · ${sleepLabel(Date.parse(bot.last_active_at), now)}`;
  return bot.last_message?.preview || '还没有对话';
}

function Settings({ state, cloud, onClose, onOpenPhone, onPreviewIntro }: { state: AccountState; cloud: CloudComputer | null; onClose(): void; onOpenPhone(device: Device): void; onPreviewIntro(): void }) {
  const [devices,setDevices] = useState<Device[]>([]);
  const [error,setError] = useState('');
  const [pstack, setPstack] = useState<boolean | null>(null);
  const [savingPstack, setSavingPstack] = useState(false);
  const savePstack = async (enabled: boolean) => {
    setSavingPstack(true);
    try {
      const next = await call<{ pstack_enabled: boolean }>('setPreferences', { pstack_enabled: enabled });
      setPstack(next.pstack_enabled);
    } catch (e) { setError(errorText(e)); }
    finally { setSavingPstack(false); }
  };
  const refresh = () => call<Device[]>('devices').then(setDevices).catch(e => setError(errorText(e)));
  useEffect(() => {
    void refresh();
    void call<{ pstack_enabled: boolean }>('preferences').then(prefs => setPstack(prefs.pstack_enabled)).catch(e => setError(errorText(e)));
    // Device presence can change without a Bot or account event.
    const timer = window.setInterval(() => void refresh(), 5_000);
    const unsubscribe = bridge.subscribe(event => { if (event.type === 'bots' || event.type === 'account') void refresh(); });
    return () => { window.clearInterval(timer); unsubscribe(); };
  },[]);
  const revoke = async (device: Device) => {
    if (!await confirmAction(`解绑「${device.label}」？该电脑上的文件保留，绑定它的 Bot 将等待重新选择执行电脑。`)) return;
    try { if (device.id === state.deviceId) { await call('logout'); onClose(); } else { await call('deviceRevoke',{id:device.id}); await refresh(); } }
    catch(e) { setError(errorText(e)); }
  };
  return (
      <div className="backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
        <div className="modal settings">
          <h2>设置</h2>
          <ThemeToggle />
          <SkinPicker onPreviewIntro={onPreviewIntro} onError={msg => setError(msg)} />
          <dl>
            <dt>账号</dt><dd>{state.user?.display_name}（{state.user?.username}）</dd>
            <dt>这台电脑</dt><dd>{state.deviceLabel}{state.notice && <p role="status">{state.notice}</p>}</dd>
            <dt>服务器</dt><dd className="mono">{state.serverUrl}</dd>
            <dt>资料库</dt><dd className="mono">{state.libraryRoot}</dd>
          </dl>
          <p className="muted small">对话由云端统一处理；任务默认在云端电脑上执行，需要这台电脑上的文件或应用时才用本机。资料库以云端电脑为准，本机资料库里生成的文件会同步一份到云端；资料库以外的本地文件只在本机处理，访问前仍需授权。</p>
          <h3>开发</h3>
          <label><input type="checkbox" checked={pstack ?? false} disabled={pstack === null || savingPstack}
            onChange={event => void savePstack(event.currentTarget.checked)} /> Pi 写代码时使用 pstack</label>
          <ClientUpdates />
          <SavedAuthorizations />
          <h3>执行电脑</h3>
          {cloud && <div className="device-row"><span>{cloud.label} · Linux · {cloud.online ? '在线' : '准备中'} · 资料库</span></div>}
          {uniqueById(devices.filter(d=>!d.revoked_at)).map(d=>{
            const caps = deviceCapabilityLabels(d);
            return (
              <div key={d.id} className="device-row">
                <span>
                  {d.label} · {d.platform === 'linux' ? 'Linux' : d.platform === 'darwin' ? 'macOS' : d.platform === 'win32' ? 'Windows' : '未知平台'} · {d.online ? '在线' : '离线'}{d.id === state.deviceId ? ' · 本机' : ''}
                  {caps.length > 0 && <span className="device-capabilities">{caps.map(label => <span key={label} className="pill">{label}</span>)}</span>}
                </span>
                <span className="device-actions">
                  <DevicePhoneButton device={d} onOpen={() => onOpenPhone(d)} />
                  <button type="button" className="ghost danger small" onClick={()=>void revoke(d)}>解绑</button>
                </span>
              </div>
            );
          })}
          {error && <p className="error">{error}</p>}
          <footer>
            <button className="ghost danger" onClick={async () => { if (await confirmAction('退出登录并解绑这台电脑？资料库文件会保留。')) void call('logout').then(onClose).catch(e => setError(errorText(e))); }}>退出登录</button>
            <button className="primary" onClick={onClose}>完成</button>
          </footer>
        </div>
      </div>
  );
}

const GOAL_STATUS: Record<string, string> = { active: '进行中', paused: '已暂停', waiting_user: '等你决定', done: '已完成' };
interface GoalItem { operation_target?:string; id: string; title: string; goal: string; status: string; progress: string | null }
interface LibraryEntry { id?: string; name: string; type: 'dir' | 'file'; size: number }
interface LibraryFile { kind: 'text' | 'binary' | 'image'; name: string; content?: string; truncated?: boolean }

function Inspector({ bot, currentDeviceId, onClose, onOpenLibrary }: { bot: Bot; currentDeviceId: string | null; onClose(): void; onOpenLibrary(): void }) {
  const [tab, setTab] = useState<'goals' | 'library'>('goals');
  const [goals, setGoals] = useState<GoalItem[] | null>(null);
  const [goalError, setGoalError] = useState('');
  const [path, setPath] = useState('');
  const [entries, setEntries] = useState<LibraryEntry[] | null>(null);
  const [libraryError, setLibraryError] = useState('');
  const [file, setFile] = useState<LibraryFile | null>(null);
  const libraryTicket = useRef(0);
  const [sources,setSources] = useState<{target:string;label:string;online:boolean;kind?:'cloud'|'device'}[]>([]);
  const [source,setSource] = useState("");
  useEffect(() => {
    let live = true;
    void call<{sources:typeof sources}>("librarySources",{id:bot.id}).then(result => {
      if (!live) return;
      const found = uniqueById(result.sources, x => x.target);
      setSources(found);
      setSource(found.find(x => x.kind === "cloud")?.target ?? found.find(x => x.target === "device:"+currentDeviceId)?.target ?? found.find(x => x.online)?.target ?? found[0]?.target ?? "");
    }).catch(e => {if (live) setLibraryError(errorText(e));});
    return () => {live=false; ++libraryTicket.current;};
  },[bot.id,currentDeviceId]);
  useEffect(() => {
    let live = true;
    const load = () => {
      void call<{ goals: GoalItem[] }>('goals', { id: bot.id }).then(r => { if (live) { setGoals(r.goals); setGoalError(''); } }).catch(e => { if (live) setGoalError(errorText(e)); });
    };
    load();
    const unsubscribe = bridge.subscribe(event => { if (event.type === 'bot' && event.bot_id === bot.id) load(); });
    return () => { live = false; unsubscribe(); };
  }, [bot.id]);
  const loadLibrary = useCallback((next: string) => {
    if (!source) return;
    const ticket = ++libraryTicket.current;
    setPath(next); setFile(null); setEntries(null); setLibraryError('');
    void call<{ path: string; entries: LibraryEntry[] }>('library', { id: bot.id, path: next, target:source })
      .then(r => { if (ticket !== libraryTicket.current) return; setPath(r.path || ''); setEntries(uniqueById(r.entries, e => e.id ?? e.name)); })
      .catch(e => { if (ticket === libraryTicket.current) setLibraryError(/离线/.test(errorText(e)) ? '文件所在机器离线，资料库暂时无法读取' : errorText(e)); });
  }, [bot.id,source]);
  useEffect(() => { if (tab === 'library') loadLibrary(''); }, [tab, loadLibrary]);
  const parent = path.split('/').slice(0, -1).join('/');
  return (
    <aside className="inspector" aria-label={`${bot.name} 的目标和资料库`}>
      <button type="button" className="ghost icon-button inspector-close" onClick={onClose} aria-label="关闭"><Icon name="close" size={18} /></button>
      <PiBot botId={bot.id} avatar={bot.avatar} mood="idle" size={72} />
      <h2>{bot.name}</h2>
      <button className="ghost" onClick={()=>void call<{url:string}>("remoteDesktop",{botId:bot.id}).then(r=>bridge.openExternal(r.url)).catch(e=>setLibraryError(errorText(e)))}>云端桌面与文件</button>
      <div className="inspector-tabs">
        <button type="button" className={tab === 'goals' ? 'active' : ''} onClick={() => setTab('goals')}>目标</button>
        <button type="button" className={tab === 'library' ? 'active' : ''} onClick={() => setTab('library')}>资料库</button>
      </div>
      {tab === 'goals' ? (
        <div className="inspector-body">
          {goalError && <p className="error small">{goalError}</p>}
          {goals && !goals.length && <p className="muted small">还没有目标</p>}
          {goals?.map(goal => (
            <article key={goal.id} className="goal-card">
              <header><strong>{goal.title}</strong><span>{GOAL_STATUS[goal.status] ?? goal.status}</span></header>
              <p>{goal.goal}</p>
              <p className="muted small">{goal.progress || '还没有进展'}</p>
            </article>
          ))}
        </div>
      ) : (
        <div className="inspector-body">
          <label>文件来源<select aria-label="文件来源" value={source} onChange={e => {++libraryTicket.current;setFile(null);setEntries(null);setSource(e.target.value);}}>
            {!sources.length && <option value="">暂无文件来源</option>}
            {sources.map(x => <option key={x.target} value={x.target}>{x.label} · {x.online ? '在线' : '离线'}</option>)}
          </select></label>
          {libraryError && <p className="error small">{libraryError}</p>}
          {path && <button type="button" className="link" onClick={() => loadLibrary(parent)}>返回上一级</button>}
          {entries?.map(entry => (
            <button type="button" key={entry.id ?? entry.name} className="library-entry" onClick={() => {
              const next = path ? `${path}/${entry.name}` : entry.name;
              if (entry.type === 'dir') loadLibrary(next);
              else { const ticket=++libraryTicket.current; void call<LibraryFile>('libraryRead', { id: bot.id, path: next, target:source }).then(r => {if(ticket===libraryTicket.current)setFile(r);}).catch(e => {if(ticket===libraryTicket.current)setLibraryError(errorText(e));}); }
            }}>
              <span>{entry.type === 'dir' ? '文件夹' : '文件'}</span>
              <strong>{entry.name}</strong>
            </button>
          ))}
          {file?.kind === 'text' && <pre className="file-preview">{file.content}{file.truncated ? '\n…' : ''}</pre>}
          {file && file.kind !== 'text' && <p className="muted small">这个文件不能在这里预览</p>}
          {source === "device:"+currentDeviceId && <button type="button" className="ghost" onClick={onOpenLibrary}>在文件管理器中打开</button>}
        </div>
      )}
    </aside>
  );
}

function App() {
  const [service, setService] = useState(false);
  const [account, setAccount] = useState<AccountState | null>(null);
  const accountRef = useRef(account);
  accountRef.current = account;
  const [capturing, setCapturing] = useState(false);
  useEffect(() => onMeetingActivity(setCapturing), []);
  const [bots, setBots] = useState<Bot[]>([]);
  const [botsLoaded, setBotsLoaded] = useState(false);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [devices,setDevices] = useState<Device[]>([]);
  const [cloud,setCloud] = useState<CloudComputer | null>(null);
  const [selected, setSelected] = useState<string | null>(() => localStorage.getItem('pi-bot.selected'));
  const [pages, setPages] = useState<Record<string, TimelinePage>>({});
  const savedPages = useRef<Record<string, TimelinePage>>({});
  const [activities, setActivities] = useState<Record<string, LocalActivity>>({});
  const [editor, setEditor] = useState<Bot | 'new' | null>(null);
  const [menu, setMenu] = useState<{ bot: Bot; x: number; y: number } | null>(null);
  const [inspector, setInspector] = useState(false);
  const [settings, setSettings] = useState(false);
  const [introKey, setIntroKey] = useState<number | null>(() => (getSkin() === 'ironman' ? 1 : null));
  const finishIntro = useCallback(() => setIntroKey(null), []);
  const [phoneTarget, setPhoneTarget] = useState<{ botId: string | null; deviceId: string | null } | null>(null);
  const [liveDesktopOpen, setLiveDesktopOpen] = useState(false);
  const [voiceBotId, setVoiceBotId] = useState<string | null>(null);
  const voiceRef = useRef<VoiceHandle | null>(null);
  const [now, setNow] = useState(Date.now());
  const [loadError, setLoadError] = useState('');
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const online = service && account?.connection === 'online';
  const userId = account?.user?.id ?? null;
  const shownUser = useRef<string | null>(null);

  const botsRequest = useRef(0);
  const botsInFlight = useRef(0);
  const tailRequest = useRef<Record<string, number>>({});
  const loadBots = useCallback(async () => {
    const request = ++botsRequest.current;
    botsInFlight.current++;
    try {
      const r = await call<{ bots: Bot[]; devices: Device[]; cloud_computer?: CloudComputer | null }>('bots');
      if (request !== botsRequest.current) return;
      const ordered = orderBots(r.bots);
      setDevices(uniqueById(r.devices ?? []));
      setCloud(r.cloud_computer ?? null);
      setBots(ordered); setBotsLoaded(true); setLoadError('');
      if (shownUser.current) writeBots(shownUser.current, ordered);
      setSelected(s => (s && r.bots.some(b => b.id === s) ? s : r.bots[0]?.id ?? null));
    } catch (e) { if (request === botsRequest.current) setLoadError(errorText(e)); }
    finally { botsInFlight.current--; }
  }, []);
  const loadTail = useCallback(async (botId: string) => {
    const request = (tailRequest.current[botId] ?? 0) + 1;
    tailRequest.current[botId] = request;
    const page = await call<MessagePage>('messages', { botId }).catch(() => null);
    if (!page || tailRequest.current[botId] !== request) return;
    setPages(p => ({ ...p, [botId]: mergeTail(p[botId], page) }));
  }, []);
  const loadMore = async (botId: string) => {
    const oldest = pages[botId]?.messages[0];
    if (!oldest) return;
    const page = await call<MessagePage>('messages', { botId, before: oldest.seq });
    setPages(p => {
      const next = mergeOlder(p[botId], oldest.id, page);
      return next ? { ...p, [botId]: next } : p;
    });
  };
  useEffect(() => {
    if (shownUser.current === userId) return;
    if (shownUser.current) {
      clearTimelines(shownUser.current);
      setPages({});
      savedPages.current = {};
      setBots([]);
      setBotsLoaded(false);
    }
    shownUser.current = userId;
    if (userId) {
      const cachedBots = readBots(userId);
      if (cachedBots?.length) {
        const ordered = orderBots(cachedBots);
        setBots(ordered);
        setSelected(s => (s && ordered.some(b => b.id === s) ? s : ordered[0]?.id ?? null));
      }
    }
  }, [userId]);
  useEffect(() => {
    if (!userId) return;
    const timer = setTimeout(() => {
      for (const [id, page] of Object.entries(pages)) {
        if (savedPages.current[id] === page) continue;
        writeTimeline(userId, id, page);
        savedPages.current[id] = page;
      }
    }, 1000);
    return () => clearTimeout(timer);
  }, [pages, userId]);

  useEffect(() => {
    let disposed = false;
    const loadStatus = () => {
      void call<AccountState & { activities: LocalActivity[] }>('status').then(s => {
        if (disposed) return;
        setService(true); setAccount(s);
        setActivities(Object.fromEntries(s.activities.map(a => [a.botId, a])));
      }).catch(() => { /* A later connection event retries if the service is not ready. */ });
    };
    const unsubscribe = bridge.subscribe((event: AppEvent) => {
      if (event.type === 'service.status') { setService(event.connected); if (event.connected) loadStatus(); }
      else if (event.type === 'account') setAccount(event.state);
      else if (event.type === 'bots') { void loadBots(); void syncSkinFromServer().catch(() => {}); }
      else if (event.type === 'bot') { void loadBots(); if (event.bot_id === selectedRef.current) void loadTail(event.bot_id); }
      else if(event.type==='stream') setPages(p=>{const page=applyStream(p[event.bot_id],event);return page?{...p,[event.bot_id]:page}:p;});
      else if (event.type === 'delta') setPages(p => {
        const page = p[event.bot_id];
        if (!page) return p;
        return { ...p, [event.bot_id]: { ...page, messages: page.messages.map(m => (m.id === event.message_id && m.status === 'running' && m.stream_seq===undefined ? { ...m, content: event.content } : m)) } };
      });
      else if (event.type === 'activity') setActivities(a => { const next = { ...a }; if (event.activity) next[event.botId] = event.activity; else delete next[event.botId]; return next; });
      else if (event.type === 'meeting_capture') {
        const server = accountRef.current?.serverUrl;
        if (server) void startMeetingCapture(server, event.ticket, (message) => showNotice(message)).catch((error) => showNotice(errorText(error)));
      }
    });
    // The service may connect before the renderer subscribes to its events.
    loadStatus();
    return () => { disposed = true; unsubscribe(); };
  }, [loadBots, loadTail]);
  useEffect(() => {
    if (!online) return;
    void loadBots();
    void call<ModelOption[]>('models').then(setModels).catch(() => {});
    void syncSkinFromServer().catch(() => {});
  }, [online, loadBots]);
  useEffect(() => {
    if (!selected) return;
    localStorage.setItem('pi-bot.selected', selected);
    const cached = userId ? readTimeline(userId, selected) : null;
    if (cached) setPages(p => {
      if (p[selected]) return p;
      savedPages.current[selected] = cached;
      return { ...p, [selected]: cached };
    });
    if (online) void loadTail(selected);
  }, [selected, online, userId, loadTail]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 3000); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!online) return;
    const refresh = () => { void loadBots(); const id = selectedRef.current; if (id) void loadTail(id); };
    // A missed start notification leaves the cached state idle. Always reconcile.
    const poll = setInterval(() => { if (document.visibilityState === 'visible' && !botsInFlight.current) refresh(); }, 5000);
    const visible = () => { if (document.visibilityState === 'visible') refresh(); };
    window.addEventListener('focus', refresh); document.addEventListener('visibilitychange', visible);
    return () => { clearInterval(poll); window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', visible); };
  }, [online, loadBots, loadTail]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && searchRef.current) {
        event.preventDefault(); searchRef.current.focus(); searchRef.current.select();
      }
      if (event.key === 'Escape') { setMenu(null); setInspector(false); }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  if (!account) return <div className="splash"><PiBot avatar={ORANGE} mood="sleeping" size={110} /><p className="muted">正在连接本地服务…</p></div>;
  if (account.connection === 'signed_out' || account.connection === 'revoked') return <Login state={account} />;
  const bot = bots.find(b => b.id === selected) ?? null;
  const page = bot ? pages[bot.id] : undefined;
  const matchingBots = bots.filter(b => `${b.name} ${b.last_message?.preview ?? ''}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return (
    <div className={`shell${phoneTarget || liveDesktopOpen ? ' with-phone' : ''}${inspector && bot ? ' with-inspector' : ''}`}>
      <aside className="sidebar">
        <div className="titlebar">
          <span className="brand">Pi Bot</span>
          <span className={`pill ${account.connection}`}>{online ? '电脑在线' : account.connection === 'connecting' ? '连接中…' : '离线 · 重连中'}</span>
        </div>
        <div className="sidebar-tools">
          <div className="bot-search"><Icon name="search" size={17} /><input ref={searchRef} aria-label="搜索 Bot" placeholder="搜索 Bot" value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') { setQuery(''); event.currentTarget.blur(); } }} />{query && <button type="button" className="ghost icon-button" aria-label="清除搜索" onClick={() => { setQuery(''); searchRef.current?.focus(); }}><Icon name="close" size={14} /></button>}</div>
          <button type="button" className="icon-button new-bot" title="新建 Bot" aria-label="新建 Bot" disabled={!online} onClick={() => setEditor('new')}><Icon name="plus" /></button>
        </div>
        <div className="list-label">你的智能体<span>{bots.length}</span></div>
        <div className="bot-list">
          {matchingBots.map(b => {
            const mood = botMood(b, activities[b.id], now);
            return (
              <BotListItem
                key={b.id}
                bot={b}
                mood={mood}
                summary={b.is_main && !b.latest_run && !b.last_message ? '主智能体 · 有什么想做的，告诉我' : statusLine(b, mood, now)}
                selected={b.id === selected}
                onSelect={() => setSelected(b.id)}
                onContextMenu={(event: MouseEvent<HTMLButtonElement>) => setMenu({ bot: b, x: Math.min(event.clientX, window.innerWidth - 160), y: Math.min(event.clientY, window.innerHeight - 88) })}
              />
            );
          })}
          {!bots.length && online && !loadError && <p className="muted small empty-list">还没有 Bot</p>}
          {!!bots.length && !matchingBots.length && <p className="muted small empty-list">没有找到匹配的 Bot</p>}
          {loadError && <p className="error small empty-list">{loadError}</p>}
        </div>
        <div className="sidebar-footer">
          <button className="me" onClick={() => setSettings(true)}>
            <span className="avatar-letter">{(account.user?.display_name ?? '?').slice(0, 1).toUpperCase()}</span>
            <span>{account.user?.display_name}</span>
            <Icon name="settings" size={17} />
          </button>
          <ThemeToggle compact />
        </div>
      </aside>
      <main>
        {account.notice && <div className="banner" role="status">{account.notice}</div>}
        {!online && <div className="banner">{account.connection === 'connecting' ? '正在连接服务器…' : '与服务器的连接已断开，正在自动重连。断开期间 Bot 无法在这台电脑上工作。'}</div>}
        {bot ? (
          <>
            <header className="bot-head">
              <button type="button" className="bot-identity" aria-expanded={inspector} onClick={() => setInspector(open => !open)}>
                <PiBot botId={bot.id} avatar={bot.avatar} mood={botMood(bot, activities[bot.id], now)} size={52} followPointer />
                <span className="bot-title">
                  <h1>{bot.name}</h1>
                  <span className="muted small">{`${bot.is_main ? '主智能体 · ' : ''}${models.find(m => m.id === bot.model_id)?.name ?? '默认模型'}`}</span>
                </span>
              </button>
              {capturing && <button type="button" className="ghost" onClick={stopMeetingCapture}>结束收听</button>}
              <button
                type="button"
                className={`ghost icon-button${voiceBotId === bot.id ? ' selected' : ''}`}
                title={voiceBotId === bot.id ? '挂断语音通话' : '发起语音通话'}
                aria-label={voiceBotId === bot.id ? '挂断语音通话' : '发起语音通话'}
                disabled={!online || !account.serverUrl}
                onClick={() => {
                  if (voiceBotId === bot.id) {
                    voiceRef.current?.hangup();
                    setVoiceBotId(null);
                  } else {
                    setVoiceBotId(bot.id);
                  }
                }}
              >
                <Icon name="call" />
              </button>
              <button
                type="button"
                className={`ghost icon-button${liveDesktopOpen ? ' selected' : ''}`}
                title={liveDesktopOpen ? '收起实时桌面助手' : '打开实时桌面助手'}
                aria-label={liveDesktopOpen ? '收起实时桌面助手' : '打开实时桌面助手'}
                onClick={() => setLiveDesktopOpen((open) => !open)}
              >
                <Icon name="desktop" />
              </button>
              <button type="button" className="ghost icon-button" title="打开手机预览" aria-label="打开手机预览" onClick={() => setPhoneTarget({ botId: bot.id, deviceId: null })}><Icon name="phone" /></button>
              <button type="button" className={`ghost icon-button${inspector ? ' selected' : ''}`} title={inspector ? '收起资料面板' : '打开目标和资料库'} aria-label={inspector ? '收起资料面板' : '打开目标和资料库'} aria-expanded={inspector} onClick={() => setInspector(open => !open)}><Icon name="panel" /></button>
            </header>
            <Timeline
              bot={bot}
              messages={page?.messages ?? []}
              hasMore={page?.hasMore ?? false}
              loading={page === undefined && online}
              mood={botMood(bot, activities[bot.id], now)}
              online={online}
              onLoadMore={() => loadMore(bot.id)}
              onOpenBot={id => { if (bots.some(b => b.id === id)) setSelected(id); }}
              onOptimistic={(botId, pending) => {
                setPages(p => ({ ...p, [botId]: appendOptimistic(p[botId], pending) }));
              }}
              onSent={(sent, removeIds) => {
                setPages(p => ({ ...p, [bot.id]: settleOptimistic(p[bot.id], removeIds ?? [], sent.messages, sent.has_more) }));
              }}
              onSendFailed={(botId, removeIds) => {
                setPages(p => ({ ...p, [botId]: settleOptimistic(p[botId], removeIds) }));
              }}
            />
          </>
        ) : (
          <div className="empty">
            <PiBot avatar={ORANGE} mood={online && botsLoaded ? 'celebrate' : 'sleeping'} size={180} followPointer />
            {!online ? (
              <>
                <h2>正在连接服务器</h2>
                <p className="muted">连上之后这里会出现你的 Bot。资料库里的文件一直在文件管理器里：{account.libraryRoot ?? '~/pi-bot'}</p>
              </>
            ) : !botsLoaded ? (
              <>
                <h2>正在加载智能体…</h2>
                <p className="muted">正在从服务器同步你的 Bot 列表，请稍候。</p>
              </>
            ) : (
              <>
                <h2>创建你的第一个 Bot</h2>
                <p className="muted">每个 Bot 有自己的性格、长期记忆和资料库。它们会在这台电脑上帮你整理资料、写文件、跑命令。</p>
                <button className="primary" onClick={() => setEditor('new')}>新建 Bot</button>
              </>
            )}
          </div>
        )}
      </main>
      {inspector && bot && <Inspector key={bot.id} bot={bot} currentDeviceId={account.deviceId ?? null} onClose={() => setInspector(false)} onOpenLibrary={() => bridge.openLibrary(bot.id).catch(e => showNotice(errorText(e)))} />}
      {menu && <>
        <button type="button" className="menu-backdrop" aria-label="关闭菜单" onClick={() => setMenu(null)} />
        <div className="bot-menu" style={{ left: menu.x, top: menu.y }}>
          <button type="button" onClick={() => { setEditor(menu.bot); setMenu(null); }}>编辑</button>
          {!menu.bot.is_main && <button type="button" className="danger" onClick={async () => {
            const target = menu.bot; setMenu(null);
            if (!await confirmAction(`删除「${target.name}」？对话会归档，资料库文件保留。`)) return;
            void call('botDelete', { id: target.id }).then(() => { if (target.id === selected) setInspector(false); void loadBots(); }).catch(e => showNotice(errorText(e)));
          }}>删除</button>}
        </div>
      </>}
      {phoneTarget && <PhoneDock key={phoneAssociationKey(account.serverUrl, account.user?.id ?? null)} associationKey={phoneAssociationKey(account.serverUrl, account.user?.id ?? null)} botId={phoneTarget.botId ? bot?.id ?? phoneTarget.botId : null} pinnedDeviceId={phoneTarget.deviceId} devices={devices} executionDeviceId={null} onClose={() => setPhoneTarget(null)} />}
      {liveDesktopOpen && !phoneTarget && <LiveDesktopPanel devices={devices} currentDeviceId={account.deviceId ?? null} onClose={() => setLiveDesktopOpen(false)} />}
      {voiceBotId && bot && voiceBotId === bot.id && account.serverUrl && (
        <VoiceCall
          ref={voiceRef}
          bot={bot}
          mood={botMood(bot, activities[bot.id], now)}
          serverUrl={account.serverUrl}
          onMuted={() => {}}
          onEnded={() => setVoiceBotId(null)}
        />
      )}
      {editor && <BotEditor bot={editor === 'new' ? undefined : editor} models={models} onClose={() => setEditor(null)} onSaved={b => { setEditor(null); setSelected(b.id); void loadBots(); }} />}
      {settings && <Settings state={account} cloud={cloud} onClose={() => setSettings(false)} onOpenPhone={device => { setSettings(false); setPhoneTarget({ botId: null, deviceId: device.id }); }} onPreviewIntro={() => { setSettings(false); setIntroKey(k => (k ?? 0) + 1); }} />}
      {introKey !== null && <IronManIntro key={introKey} onDone={finishIntro} />}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
