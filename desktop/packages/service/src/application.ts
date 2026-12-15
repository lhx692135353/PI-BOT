import type { Mood } from '@pi-bot/bot-face';
import { errorInfo, httpErrorInfo, NODE_PROTOCOL_VERSION, RuntimeError } from '@pi-bot/runtime-contracts';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AccountState,
  AppEvent,
  Bot,
  Connection,
  LocalActivity,
  MessagePage,
  Method,
  ModelOption,
} from '../../protocol/src/index.js';
import { scanCliProfiles } from './cli-profiles.js';
import {
  checkServerUrl,
  cloudFetch,
  CloudHttpError,
  CloudSocket,
  identityFromPrivateKey,
  newIdentity,
  signer,
  type Signer,
} from './cloud.js';
import { hardwareFingerprint } from './hardware-identity.js';
import type { Credentials } from './keychain.js';
import type { LogEvent } from './log.js';
import { NodeDaemon } from './node-daemon.js';
import { PhoneController } from './phone.js';

interface Account {
  serverUrl: string;
  deviceId: string;
  deviceLabel: string;
  user: { id: string; username: string; display_name: string };
}

export interface ApplicationOptions {
  dataDir: string;
  libraryRoot: string;
  credentials: Credentials;
  emit(event: AppEvent): void;
  log?(event: LogEvent, detail?: Record<string, string>): void;
  hardwareFingerprint?: () => Promise<string | undefined>;
  backoff?: { baseMs: number; maxMs: number };
}

/**
 * The Thin Computer Node Application: binds this computer to a Pi Bot account,
 * maintains the `/ws/device` node connection for cloud-orchestrated tool actions,
 * and proxies signed UI calls to the server. No local Agent SDK or LLM tokens live here.
 */
export class Application {
  private account: Account | null = null;
  private sign: Signer | null = null;
  private socket: CloudSocket | null = null;
  private connectionGeneration = 0;
  private daemon: NodeDaemon | null = null;
  private connection: Connection = 'signed_out';
  private activities = new Map<string, LocalActivity>();
  private afterglow = new Map<string, NodeJS.Timeout>();
  private phone: PhoneController;
  private identityNotice?: string;

  constructor(private o: ApplicationOptions) {
    this.phone = new PhoneController(join(o.dataDir, 'phone.json'), {
      acquired: async () => {
        this.daemon?.suspendPhoneCommands();
      },
      released: () => {
        this.daemon?.resumePhoneCommands();
      },
    });
  }

  private get accountFile() {
    return join(this.o.dataDir, 'account.json');
  }

  async start() {
    if (!existsSync(this.accountFile)) return;
    try {
      const account = JSON.parse(readFileSync(this.accountFile, 'utf8')) as Account;
      const key = await this.o.credentials.get(account.deviceId);
      if (!key) throw new Error('missing key');
      this.connect(account, key);
    } catch {
      this.setConnection('signed_out');
    }
  }

  state(): AccountState {
    return {
      notice: this.identityNotice,
      connection: this.connection,
      serverUrl: this.account?.serverUrl ?? null,
      user: this.account?.user ?? null,
      deviceId: this.account?.deviceId ?? null,
      deviceLabel: this.account?.deviceLabel ?? null,
      libraryRoot: this.o.libraryRoot,
    };
  }

  private setConnection(connection: Connection) {
    if (this.connection === connection) return;
    this.connection = connection;
    this.o.emit({ type: 'account', state: this.state() });
  }

  private connect(account: Account, privateKey: string) {
    checkServerUrl(account.serverUrl);
    const generation = ++this.connectionGeneration;
    this.account = account;
    this.sign = signer(account.deviceId, privateKey);

    if (!this.daemon) {
      this.daemon = new NodeDaemon({
        dataDir: this.o.dataDir,
        libraryRoot: this.o.libraryRoot,
        phoneConfigPath: join(this.o.dataDir, 'phone.json'),
        send: (m) => {
          this.socket?.send(m);
        },
        uploadMirror: async (payload) => {
          await this.cloud('POST', '/device/library/files', payload);
        },
        onGuiStateChange: (s) => {
          this.o.emit({
            type: 'node.takeover',
            active: s.takeover,
            guiActive: s.active,
            reason: s.reason,
          });
        },
      });
    }

    const daemon = this.daemon;
    this.socket = new CloudSocket(
      account.serverUrl,
      this.sign,
      {
        diagnostics: (event, detail) => {
          if (generation === this.connectionGeneration) this.o.log?.(event, { ...detail });
        },
        hello: async () => {
          if (generation !== this.connectionGeneration || !this.daemon) return;
          const phoneAvailable = await this.phone
            .call('phone.status', {})
            .then((s: any) => Boolean(s?.available))
            .catch(() => false);
          const hello = await daemon.buildHello(phoneAvailable ? ['phone'] : []);
          this.socket?.send(hello);
          if (daemon.takeoverActive) {
            this.socket?.send({ type: 'node_takeover', active: true });
          }
        },
        open: () => {
          if (generation !== this.connectionGeneration) return;
          this.o.log?.('cloud.online');
          this.setConnection('online');
          this.o.emit({ type: 'bots' });
        },
        close: (authFailed) => {
          if (generation !== this.connectionGeneration) return;
          this.o.log?.(authFailed ? 'cloud.revoked' : 'cloud.offline');
          this.phone.release();
          if (authFailed) {
            void this.daemon?.shutdown();
            this.socket?.stop();
            this.setConnection('revoked');
          } else {
            // Note: running shell sessions in `this.daemon.shell` intentionally survive
            // transient Wi-Fi blips so the Cloud Agent can resume polling on reconnect!
            this.setConnection('offline');
          }
        },
        message: (m) => {
          if (generation === this.connectionGeneration) void this.onMessage(m, generation).catch(() => {});
        },
      },
      this.o.backoff,
    );
    this.setConnection('connecting');
    this.socket.start();
  }

  private applyCloudActivity(event: {
    bot_id: string;
    run_id: string;
    tool: string | null;
    mood: string | null;
  }) {
    const mood = (event.mood as Mood | null) ?? null;
    clearTimeout(this.afterglow.get(event.bot_id));
    this.afterglow.delete(event.bot_id);
    const activity = mood ? { botId: event.bot_id, runId: event.run_id, tool: event.tool, mood } : null;
    if (activity && mood !== 'celebrate' && mood !== 'error') {
      this.activities.set(event.run_id, activity);
    } else {
      this.activities.delete(event.run_id);
    }
    const others = [...this.activities.values()].filter((a) => a.botId === event.bot_id);
    const aggregate =
      others.find((a) => a.mood === 'waiting') ??
      others.find((a) => a.tool) ??
      others.at(-1) ??
      activity;
    this.o.emit({ type: 'activity', botId: event.bot_id, activity: aggregate });
    this.o.emit({ type: 'bot.mood', bot_id: event.bot_id, name: '', mood: aggregate?.mood ?? 'idle' });
    if (!others.length && (mood === 'celebrate' || mood === 'error')) {
      this.afterglow.set(
        event.bot_id,
        setTimeout(() => {
          this.afterglow.delete(event.bot_id);
          this.o.emit({ type: 'activity', botId: event.bot_id, activity: null });
          this.o.emit({ type: 'bot.mood', bot_id: event.bot_id, name: '', mood: 'idle' });
        }, 6000),
      );
    }
  }

  private async onMessage(m: Record<string, any>, generation = this.connectionGeneration) {
    if (generation !== this.connectionGeneration) return;
    const socket = this.socket;
    const daemon = this.daemon;
    if (!daemon) return;

    switch (m.type) {
      case 'protocol_outdated':
        this.identityNotice = typeof m.message === 'string' ? m.message : '客户端版本过旧，请更新客户端';
        this.o.emit({ type: 'account', state: this.state() });
        return;
      case 'node_rpc':
        await daemon.handleNodeRpc(m);
        return;
      case 'node_cancel':
        daemon.cancelOperation(String(m.operation_id ?? m.id ?? ''));
        return;
      case 'rpc': {
        try {
          const p = m.params ?? {};
          const result =
            typeof m.method === 'string' && m.method.startsWith('phone.')
              ? await this.phone.call(m.method, p)
              : typeof m.method === 'string' && m.method.startsWith('live_desktop.')
                ? await daemon.handleLiveDesktopRpc(m.method, p)
                : await daemon.handlePreviewRpc(String(m.method), p);
          if (generation === this.connectionGeneration && socket === this.socket) {
            socket?.send({ type: 'rpc_result', id: m.id, ok: true, result });
          }
        } catch (e) {
          const missing = (e as NodeJS.ErrnoException).code === 'ENOENT';
          if (generation === this.connectionGeneration && socket === this.socket) {
            socket?.send({
              type: 'rpc_result',
              id: m.id,
              ok: false,
              error: missing ? '文件不存在' : e instanceof Error ? e.message : '读取失败',
              error_info:
                errorInfo(e) ??
                httpErrorInfo(missing ? 404 : 500, e instanceof Error ? e.message : '读取失败', 'device'),
            });
          }
        }
        return;
      }
      case 'event': {
        const e = m.event ?? {};
        if (e.type === 'presence') {
          this.o.emit({ type: 'bots' });
          return;
        }
        if (e.type === 'activity' && typeof e.bot_id === 'string' && typeof e.run_id === 'string') {
          this.applyCloudActivity(e);
          return;
        }
        if (e.type === 'meeting_capture' && e.device_id === this.account?.deviceId) {
          this.o.emit(e as AppEvent);
          return;
        }
        if (e.type === 'bot' || e.type === 'delta' || e.type === 'stream' || e.type === 'bots') {
          this.o.emit(e as AppEvent);
        }
        return;
      }
    }
  }

  private cloud<T>(method: string, path: string, body?: unknown) {
    if (!this.account || !this.sign) throw new Error('请先登录');
    const generation = this.connectionGeneration;
    return cloudFetch<T>(this.account.serverUrl, method, path, { body, signer: this.sign }).catch((error) => {
      if (generation === this.connectionGeneration && error instanceof CloudHttpError && error.status === 401) {
        this.socket?.stop();
        this.setConnection('revoked');
      }
      throw error;
    });
  }

  async login(input: { serverUrl: string; username: string; password: string; label: string }) {
    const serverUrl = checkServerUrl(input.serverUrl);
    const auth = await cloudFetch<{ access_token: string; user: Account['user'] }>(serverUrl, 'POST', '/auth/login', {
      body: { username: input.username, password: input.password },
    });
    const savedKey =
      this.account?.serverUrl === serverUrl && this.account?.user.id === auth.user.id
        ? await this.o.credentials.get(this.account.deviceId)
        : null;
    const identity = savedKey ? identityFromPrivateKey(savedKey) : newIdentity();
    const reg = await cloudFetch<{ device: { id: string }; notice?: string }>(serverUrl, 'POST', '/devices/register', {
      body: {
        hardware_fingerprint: await (this.o.hardwareFingerprint ?? hardwareFingerprint)(),
        public_key: identity.publicKey,
        label: input.label,
        platform: process.platform,
      },
      headers: { authorization: `Bearer ${auth.access_token}` },
    });
    await this.logout(false);
    const account: Account = {
      serverUrl,
      deviceId: reg.device.id,
      deviceLabel: input.label,
      user: { id: auth.user.id, username: auth.user.username, display_name: auth.user.display_name },
    };
    await this.o.credentials.set(account.deviceId, identity.privateKey);
    mkdirSync(this.o.dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.accountFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(account), { mode: 0o600 });
    renameSync(tmp, this.accountFile);
    this.identityNotice = reg.notice;
    this.connect(account, identity.privateKey);
    return { ...this.state(), notice: reg.notice };
  }

  async logout(revoke = true) {
    const account = this.account,
      sign = this.sign;
    this.connectionGeneration++;
    this.phone.release();
    await this.daemon?.shutdown();
    this.socket?.stop();
    if (this.account) await this.o.credentials.delete(this.account.deviceId).catch(() => {});
    rmSync(this.accountFile, { force: true });
    this.account = null;
    this.sign = null;
    this.socket = null;
    this.daemon = null;
    this.activities.clear();
    for (const timer of this.afterglow.values()) clearTimeout(timer);
    this.afterglow.clear();
    this.setConnection('signed_out');
    if (revoke && account && sign) {
      try {
        await cloudFetch(account.serverUrl, 'POST', `/devices/${account.deviceId}/revoke`, {
          signer: sign,
          timeoutMs: 3000,
        });
      } catch {
        /* Remote unbinding is best effort; local credentials are gone. */
      }
    }
    return this.state();
  }

  async call(method: Method, input: any): Promise<unknown> {
    switch (method) {
      case 'setTakeover':
        this.daemon?.setTakeover(Boolean(input.active), input.reason);
        return { active: this.daemon?.takeoverActive ?? false, protocol: NODE_PROTOCOL_VERSION };
      case 'phoneStatus':
        return this.cloud('POST', `/devices/${input.deviceId}/phone/status`, {});
      case 'phonePreview':
        return this.cloud('POST', `/devices/${input.deviceId}/phone/preview`, {});
      case 'phoneAcquire':
        return this.cloud('POST', `/devices/${input.deviceId}/phone/acquire`, {});
      case 'phoneFrame':
        return this.cloud('POST', `/devices/${input.deviceId}/phone/frame`, { sessionId: input.sessionId });
      case 'phoneInput':
        return this.cloud('POST', `/devices/${input.deviceId}/phone/input`, {
          sessionId: input.sessionId,
          event: input.event,
        });
      case 'phoneRelease':
        return this.cloud('POST', `/devices/${input.deviceId}/phone/release`, { sessionId: input.sessionId });
      case 'preferences':
        return this.cloud('GET', '/me/preferences');
      case 'setPreferences':
        return this.cloud('PATCH', '/me/preferences', input);
      case 'documentCapabilities':
        return this.cloud('GET', '/documents/capabilities');
      case 'documentUploadBegin':
        return this.cloud('POST', `/bots/${input.botId}/documents/uploads`, {
          request_id: input.request_id,
          name: input.name,
          size: input.size,
        });
      case 'documentUploadChunk':
        return this.cloud('POST', `/documents/uploads/${input.id}/chunks`, { part: input.part, data: input.data });
      case 'documentUploadComplete':
        return this.cloud('POST', `/documents/uploads/${input.id}/complete`, { sha256: input.sha256 });
      case 'documentUploadCancel':
        return this.cloud('DELETE', `/documents/uploads/${input.id}`);
      case 'reportOpen': {
        const result = await this.cloud<{ url: string }>('POST', `/reports/${input.id}/open`, {});
        return { url: this.account!.serverUrl.replace(/\/$/, '') + result.url };
      }
      case 'artifactImage':
        return this.cloud(
          'GET',
          `/bots/${input.botId}/messages/${input.messageId}/artifacts/${input.artifactId}/image?variant=${input.variant}&encoding=base64`,
        );
      case 'remoteArtifact': {
        const result = await this.cloud<{ url: string }>('POST', `/remote/artifacts/${input.id}/open`, {});
        return { url: this.account!.serverUrl.replace(/\/+$/, '') + result.url };
      }
      case 'remoteDesktop': {
        const result = await this.cloud<{ url: string }>('POST', '/remote/desktop/open', { bot_id: input.botId });
        return { url: this.account!.serverUrl.replace(/\/+$/, '') + result.url };
      }
      case 'connection.check':
        this.socket?.reconnectNow();
        return this.state();
      case 'status':
        return {
          ...this.state(),
          takeover: this.daemon?.takeoverActive ?? false,
          activities: [...this.activities.values()],
        };
      case 'login':
        return this.login(input);
      case 'logout':
        return this.logout();
      case 'models':
        return this.cloud<ModelOption[]>('GET', '/models');
      case 'devices':
        return this.cloud('GET', '/devices');
      case 'deviceRevoke':
        return this.cloud('POST', `/devices/${input.id}/revoke`);
      case 'openLibrary': {
        const bot = await this.cloud<Bot>('GET', `/bots/${input.id}`);
        return { slug: bot.slug };
      }
      case 'goals':
        return this.cloud('GET', `/bots/${input.id}/goals`);
      case 'librarySources':
        return this.cloud('GET', `/bots/${input.id}/files/sources`);
      case 'library':
        return this.cloud(
          'GET',
          `/bots/${input.id}/files?path=${encodeURIComponent(input.path ?? '')}${input.target ? '&target=' + encodeURIComponent(input.target) : ''}`,
        );
      case 'libraryRead':
        return this.cloud(
          'GET',
          `/bots/${input.id}/files/content?path=${encodeURIComponent(input.path)}${input.target ? '&target=' + encodeURIComponent(input.target) : ''}`,
        );
      case 'bots':
        return this.cloud<{ bots: Bot[] }>('GET', '/bots');
      case 'botCreate':
        return this.cloud<Bot>('POST', '/bots', input);
      case 'botUpdate': {
        const { id, ...patch } = input;
        return this.cloud<Bot>('PATCH', `/bots/${id}`, patch);
      }
      case 'botDelete':
        return this.cloud('DELETE', `/bots/${input.id}`);
      case 'taskConversation':
        return this.cloud('GET', `/bots/${input.botId}/tasks/${input.taskId}/conversation?after=${input.after ?? 0}`);
      case 'markRead':
        return this.cloud('POST', `/bots/${input.botId}/read`, { seq: input.seq });
      case 'messages':
        return this.cloud<MessagePage>(
          'GET',
          `/bots/${input.botId}/messages?limit=30${input.before ? `&before=${input.before}` : ''}`,
        );
      case 'send':
        return this.cloud('POST', `/bots/${input.botId}/messages`, {
          client: 'desktop',
          text: input.text,
          images: input.images,
          document_ids: input.document_ids,
          request_id: input.request_id ?? randomUUID(),
        });
      case 'image':
        return this.cloud('GET', `/bots/${input.botId}/messages/${input.messageId}/images/${input.imageId}`);
      case 'voiceTicket':
        return this.cloud('POST', `/bots/${input.botId}/voice/ticket`, { client: 'desktop' });
      case 'meetingInfo': {
        const me = await this.cloud<{
          meeting_asr?: boolean;
          devices?: { id: string; label: string; platform: string; online: boolean; revoked_at: string | null }[];
        }>('GET', '/me');
        return { meeting_asr: me.meeting_asr === true, device_id: this.account?.deviceId ?? null, devices: me.devices ?? [] };
      }
      case 'meetingStart':
        return this.cloud('POST', `/bots/${input.botId}/meetings`, {
          mode: input.mode,
          target: input.target,
          client: 'desktop',
        });
      case 'meetingRecording': {
        const result = await this.cloud<{ ticket: string }>(
          'POST',
          `/bots/${input.botId}/messages/${input.messageId}/recording/ticket`,
          {},
        );
        return {
          url: `${this.account!.serverUrl.replace(/\/$/, '')}/meeting-recordings?ticket=${encodeURIComponent(result.ticket)}`,
        };
      }
      case 'uiState':
        return this.cloud('POST', `/bots/${input.botId}/messages/${input.messageId}/ui-state`, {
          revision: input.revision,
          states: input.states,
        });
      case 'uiAction':
        return this.cloud('POST', `/bots/${input.botId}/messages/${input.messageId}/ui-actions`, {
          client: 'desktop',
          revision: input.revision,
          states: input.states,
          action: input.action,
          request_id: input.request_id,
        });
      case 'cancel':
        return this.cloud('POST', `/runs/${input.runId}/cancel`);
      case 'decide':
        return this.cloud('POST', `/approvals/${input.approvalId}`, { decision: input.decision });
      case 'cliProfiles':
        return scanCliProfiles(this.o.dataDir);
      case 'authorizations':
        return this.cloud('GET', '/authorizations');
      case 'authorizationRevoke':
        return this.cloud('DELETE', `/authorizations/${input.id}`);
      case 'authorizationLogs':
        return this.cloud('GET', '/authorizations/logs');
      case 'liveDesktopStatus':
        return this.cloud('POST', `/devices/${input.deviceId}/live-desktop/status`, {});
      case 'liveDesktopObserve': {
        const { deviceId, ...body } = input;
        return this.cloud('POST', `/devices/${deviceId}/live-desktop/observe`, body);
      }
      case 'liveDesktopSession': {
        const { deviceId, ...body } = input;
        return this.cloud('POST', `/devices/${deviceId}/live-desktop/session`, body);
      }
      case 'liveDesktopAct': {
        const { deviceId, ...body } = input;
        return this.cloud('POST', `/devices/${deviceId}/live-desktop/act`, body);
      }
    }
    throw new RuntimeError(httpErrorInfo(501, '未知方法', 'local-service'));
  }

  async shutdown() {
    this.connectionGeneration++;
    this.phone.close();
    const stopped = this.daemon?.shutdown();
    this.socket?.stop();
    for (const timer of this.afterglow.values()) clearTimeout(timer);
    this.afterglow.clear();
    await stopped;
  }
}
