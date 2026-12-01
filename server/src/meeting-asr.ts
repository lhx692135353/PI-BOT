import type { Row, Tx } from "./db.js";
import type { Settings } from "./config.js";
import { Vault } from "./security.js";
import { createTencentMeetingAsr, type TencentCredentials } from "./meeting-asr-tencent.js";

/** One stable source sentence. Providers do not translate. */
export interface LiveTranscription {
  send(pcm: Buffer): void;
  finish(): void;
  onSentence(listener: (text: string) => void): void;
  onError(listener: (error: Error) => void): void;
}

/**
 * Meeting speech recognition. Sessions, capture and the chat model only see this.
 * A new vendor is another object plus an admin row.
 */
export interface MeetingAsrProvider {
  readonly id: string;
  openLive(): LiveTranscription;
  transcribeFile(wav: Buffer): Promise<string>;
}

export interface MeetingAsrConfig {
  provider: string;
  enabled: boolean;
  app_id: string;
  secret_id: string;
  configured: boolean;
}

const factories = new Map<string, (credentials: TencentCredentials) => MeetingAsrProvider>([
  ["tencent", (credentials) => createTencentMeetingAsr(credentials)],
]);

export function meetingProviders() {
  return [...factories.keys()];
}

export async function meetingAsrEnabled(tx: Tx) {
  const row = await tx.one("SELECT 1 FROM meeting_asr_providers WHERE enabled AND secret IS NOT NULL AND app_id<>'' AND secret_id<>''");
  return !!row;
}

export async function listMeetingAsr(tx: Tx): Promise<MeetingAsrConfig[]> {
  const rows = await tx.rows("SELECT * FROM meeting_asr_providers ORDER BY provider");
  const known = new Map(rows.map((row) => [row.provider, row]));
  return meetingProviders().map((provider) => {
    const row = known.get(provider);
    return {
      provider,
      enabled: row?.enabled === true,
      app_id: row?.app_id ?? "",
      secret_id: row?.secret_id ?? "",
      configured: !!row?.secret,
    };
  });
}

export async function saveMeetingAsr(tx: Tx, s: Settings, body: { provider: string; enabled: boolean; app_id: string; secret_id: string; secret_key?: string }) {
  if (!factories.has(body.provider)) throw new Error("未知的会议识别提供商");
  const current = await tx.one("SELECT * FROM meeting_asr_providers WHERE provider=$1", [body.provider]);
  const secret = body.secret_key?.trim()
    ? new Vault(s.vaultFile, "meeting-asr").seal(body.secret_key.trim(), body.provider)
    : current?.secret;
  if (body.enabled && (!secret || !body.app_id.trim() || !body.secret_id.trim())) throw new Error("启用前需要 AppId、SecretId 和 SecretKey");
  await tx.rows(
    `INSERT INTO meeting_asr_providers(provider,enabled,app_id,secret_id,secret,updated_at)
     VALUES($1,$2,$3,$4,$5,now())
     ON CONFLICT(provider) DO UPDATE SET enabled=$2, app_id=$3, secret_id=$4, secret=$5, updated_at=now()`,
    [body.provider, body.enabled, body.app_id.trim(), body.secret_id.trim(), secret ? JSON.stringify(secret) : null],
  );
  return listMeetingAsr(tx);
}

export async function activeMeetingAsr(tx: Tx, s: Settings): Promise<MeetingAsrProvider | null> {
  const row = await tx.one("SELECT * FROM meeting_asr_providers WHERE enabled AND secret IS NOT NULL ORDER BY provider LIMIT 1");
  if (!row) return null;
  const factory = factories.get(String(row.provider));
  if (!factory) return null;
  const secretKey = new Vault(s.vaultFile, "meeting-asr").open(row.secret, row.provider);
  return factory({ appId: String(row.app_id), secretId: String(row.secret_id), secretKey });
}

export function pairLines(english: string, chinese: string) {
  return `${english.trim()}\n\n${chinese.trim()}`;
}

export function meetingSummaryPrompt(transcript: string) {
  return `下面是一场会议的转写。请用中文写会议纪要，包含结论、决定和待办。不要编造转写里没有的内容。\n\n${transcript.slice(0, 100000)}`;
}

export type MeetingRow = Row;
