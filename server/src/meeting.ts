import { randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type WebSocket from "ws";
import { fail, type Database, type Row, type Tx } from "./db.js";
import type { Settings } from "./config.js";
import type { Hub } from "./hub.js";
import { ACTIVE, finishRun, insertRun, ownBot, resolveModel, setContent } from "./bots.js";
import { complete } from "./llm.js";
import { activeMeetingAsr, meetingSummaryPrompt, pairLines, type MeetingAsrProvider } from "./meeting-asr.js";
import { pcmToWav } from "./meeting-asr-tencent.js";
import { issueMeetingTicket, readMeetingTicket, Vault } from "./security.js";

const MAX_PCM = 80 * 1024 * 1024 - 44;

interface OpenMeeting {
  id: string;
  userId: string;
  botId: string;
  mode: "live" | "minutes";
  run: Row;
  provider: MeetingAsrProvider;
  model: Row;
  key: string;
}

export async function recordingMap(tx: Tx, ids: string[]) {
  const map = new Map<string, { id: string; mime: string; size: number }>();
  if (!ids.length) return map;
  const rows = await tx.rows("SELECT recording_id, message_id, mime, size FROM meeting_recordings WHERE message_id = ANY($1::uuid[])", [ids]);
  for (const row of rows) map.set(String(row.message_id), { id: String(row.recording_id), mime: String(row.mime), size: Number(row.size) });
  return map;
}

let bound: MeetingHub | undefined;
export function bindMeetings(hub: MeetingHub) { bound = hub; }
export function meetings(): MeetingHub {
  return bound ?? fail(503, "会议服务还没准备好");
}

export class MeetingHub {
  private sessions = new Map<string, MeetingSession>();
  constructor(private db: Database, private s: Settings, private hub: Hub) {}

  async start(tx: Tx, userId: string, botId: string, body: { mode: "live" | "minutes"; target: string; client?: string }, sourceDeviceId?: string) {
    const bot = await ownBot(tx, userId, botId, true);
    const provider = (await activeMeetingAsr(tx, this.s)) ?? fail(422, "尚未配置会议识别");
    const model = await resolveModel(tx, bot);
    if (!model) fail(503, "管理员尚未配置可用模型");
    if (await tx.one("SELECT 1 FROM bot_runs WHERE bot_id=$1 AND lane='conversation' AND status = ANY($2)", [botId, ACTIVE])) fail(409, "请等当前回复结束");
    let remote: string | null = null;
    if (body.target !== "local") {
      const device = await tx.one("SELECT * FROM devices WHERE device_id=$1 AND user_id=$2 AND revoked_at IS NULL", [body.target, userId]);
      if (!device) fail(404, "电脑不存在");
      if (!this.hub.device(userId, body.target)) fail(409, "这台电脑不在线");
      remote = body.target;
    }
    const client = body.client ?? (sourceDeviceId ? "desktop" : "legacy");
    const run = await insertRun(tx, {
      userId, botId, requestId: randomUUID(), computer: null, origin: "meeting",
      text: body.mode === "live" ? "实时翻译" : "开会",
      sourceClient: client, sourceDeviceId: client === "desktop" ? sourceDeviceId : undefined,
    });
    await tx.rows("UPDATE bot_runs SET status='running', lease_until=$2 WHERE run_id=$1", [run.run_id, new Date(Date.now() + 3 * 3600 * 1000)]);
    const key = new Vault(this.s.vaultFile).open(model.secret, model.model_id);
    const session = new MeetingSession(this.db, this.hub, {
      id: run.run_id, userId, botId, mode: body.mode, run, provider, model, key,
    }, () => this.sessions.delete(run.run_id));
    this.sessions.set(run.run_id, session);
    const ticket = await issueMeetingTicket(userId, run.run_id, this.s);
    const capture = body.target === "local" || remote === sourceDeviceId;
    if (remote && remote !== sourceDeviceId) {
      this.hub.publish(userId, { type: "meeting_capture", ticket, meeting_id: run.run_id, bot_id: botId, mode: body.mode, device_id: remote });
    }
    return { meeting_id: run.run_id, message_id: run.assistant_message_id, ticket, capture, expires_in: 60 };
  }

  async attach(ws: WebSocket, req: FastifyRequest) {
    const ticket = new URL(req.url, "http://x").searchParams.get("ticket") ?? fail(401, "需要认证");
    const claims = await readMeetingTicket(ticket, this.s);
    const session = this.sessions.get(claims.meetingId);
    if (!session || session.userId !== claims.userId) fail(404, "会议已结束");
    session!.attach(ws);
  }
}

class MeetingSession {
  readonly userId: string;
  private chunks: Buffer[] = [];
  private bytes = 0;
  private text = "";
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  private settled = false;
  private socket?: WebSocket;
  private live: ReturnType<MeetingAsrProvider["openLive"]> | undefined;

  constructor(private db: Database, private hub: Hub, private meeting: OpenMeeting, private done: () => void) {
    this.userId = meeting.userId;
    if (meeting.mode === "live") {
      this.live = meeting.provider.openLive();
      this.live.onSentence((english) => { this.chain = this.chain.then(() => this.addPair(english)); });
      this.live.onError((error) => { void this.fail(error.message); });
    }
  }

  attach(ws: WebSocket) {
    this.socket?.close(1000);
    this.socket = ws;
    ws.on("message", (raw, isBinary) => {
      if (this.closed || this.socket !== ws) return;
      if (isBinary) this.audio(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
      else this.control(raw.toString());
    });
    ws.on("close", () => { if (this.socket === ws) void this.finish(); });
  }

  private audio(chunk: Buffer) {
    if (!chunk.length) return;
    if (this.meeting.mode === "minutes" && this.bytes < MAX_PCM) {
      const piece = chunk.subarray(0, MAX_PCM - this.bytes);
      this.chunks.push(Buffer.from(piece));
      this.bytes += piece.length;
    }
    this.live?.send(chunk);
  }

  private control(raw: string) {
    let message: Row;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.type === "stop") void this.finish();
  }

  private async addPair(english: string) {
    if (this.closed) return;
    let chinese = "（翻译失败）";
    try {
      const result = await complete(this.meeting.model, this.meeting.key, [
        { role: "system", content: "把用户给出的英文译成简体中文。只输出译文。" },
        { role: "user", content: english },
      ], 400, 20000);
      if (result.text.trim()) chinese = result.text.trim();
    } catch { /* keep the placeholder line */ }
    this.text = this.text ? `${this.text}\n\n${pairLines(english, chinese)}` : pairLines(english, chinese);
    await this.db.tx((tx) => setContent(tx, this.meeting.run, this.text));
  }

  private async finish() {
    if (this.closed) return;
    this.closed = true;
    this.live?.finish();
    this.done();
    try {
      await this.chain;
      if (this.settled) return;
      this.settled = true;
      if (this.meeting.mode === "minutes") await this.minutes();
      else await this.db.tx((tx) => finishRun(tx, this.meeting.id, "completed", null, this.text || "没有识别到英文"));
    } catch (error) {
      await this.fail(error instanceof Error ? error.message : "会议没有完成");
    }
  }

  private async minutes() {
    const pcm = Buffer.concat(this.chunks);
    if (pcm.length < 3200) {
      await this.db.tx((tx) => finishRun(tx, this.meeting.id, "failed", "没有录到声音", "没有录到声音"));
      return;
    }
    const wav = pcmToWav(pcm);
    const transcript = await this.meeting.provider.transcribeFile(wav);
    const result = await complete(this.meeting.model, this.meeting.key, [
      { role: "user", content: meetingSummaryPrompt(transcript || "（没有识别到文字）") },
    ], 1200, 60000);
    const summary = result.text.trim() || "没有写出纪要";
    await this.db.tx(async (tx) => {
      await tx.rows(
        `INSERT INTO meeting_recordings(recording_id,user_id,bot_id,message_id,mime,size,body)
         VALUES($1,$2,$3,$4,'audio/wav',$5,$6)`,
        [randomUUID(), this.meeting.userId, this.meeting.botId, this.meeting.run.assistant_message_id, wav.length, wav],
      );
      await finishRun(tx, this.meeting.id, "completed", null, summary);
    });
  }

  private async fail(message: string) {
    if (this.settled) return;
    this.closed = true;
    this.settled = true;
    this.live?.finish();
    this.done();
    await this.db.tx((tx) => finishRun(tx, this.meeting.id, "failed", message, message)).catch(() => {});
  }
}
