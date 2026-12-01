import { createHmac, randomBytes, randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { LiveTranscription, MeetingAsrProvider } from "./meeting-asr.js";

export interface TencentCredentials {
  appId: string;
  secretId: string;
  secretKey: string;
}

/** HMAC-SHA1 then base64. The signed text is exactly the query the request sends. */
export function tencentSign(secretKey: string, source: string) {
  return createHmac("sha1", secretKey).update(source).digest("base64");
}

export function tencentQuery(params: Record<string, string | number>) {
  return Object.keys(params).sort().map((key) => `${key}=${encodeURIComponent(String(params[key]))}`).join("&");
}

export function tencentRealtimeUrl(credentials: TencentCredentials, voiceId = randomUUID()) {
  const now = Math.floor(Date.now() / 1000);
  const query = tencentQuery({
    engine_model_type: "16k_en",
    expired: now + 86400,
    filter_empty_result: 1,
    needvad: 1,
    nonce: randomBytes(4).readUInt32BE(0),
    secretid: credentials.secretId,
    timestamp: now,
    vad_silence_time: 800,
    voice_format: 1,
    voice_id: voiceId,
  });
  const plain = `asr.cloud.tencent.com/asr/v2/${credentials.appId}?${query}`;
  const signature = encodeURIComponent(tencentSign(credentials.secretKey, plain));
  return `wss://${plain}&signature=${signature}`;
}

export function tencentFlashRequest(credentials: TencentCredentials) {
  const query = tencentQuery({
    engine_type: "16k_en",
    secretid: credentials.secretId,
    timestamp: Math.floor(Date.now() / 1000),
    voice_format: "wav",
  });
  const path = `asr.cloud.tencent.com/asr/flash/v1/${credentials.appId}`;
  return {
    url: `https://${path}?${query}`,
    authorization: tencentSign(credentials.secretKey, `POST${path}?${query}`),
  };
}

export function pcmToWav(pcm: Buffer, rate = 16000) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function createTencentMeetingAsr(credentials: TencentCredentials): MeetingAsrProvider {
  return {
    id: "tencent",
    openLive() {
      const sentences = new Set<(text: string) => void>();
      const errors = new Set<(error: Error) => void>();
      let socket: WebSocket | undefined;
      let opened = false;
      const pending: Buffer[] = [];
      const fail = (error: Error) => { for (const listener of errors) listener(error); };
      const live: LiveTranscription = {
        send(pcm) {
          if (!pcm.length) return;
          if (socket?.readyState === WebSocket.OPEN) socket.send(pcm);
          else pending.push(pcm);
        },
        finish() {
          if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "end" }));
          else socket?.close();
        },
        onSentence(listener) { sentences.add(listener); },
        onError(listener) { errors.add(listener); },
      };
      socket = new WebSocket(tencentRealtimeUrl(credentials));
      socket.on("open", () => {
        opened = true;
        for (const chunk of pending.splice(0)) socket?.send(chunk);
      });
      socket.on("message", (data) => {
        let event: { code?: number; message?: string; result?: { slice_type?: number; voice_text_str?: string } };
        try { event = JSON.parse(data.toString()); } catch { return; }
        if (event.code && event.code !== 0) { fail(new Error(event.message || "实时识别失败")); return; }
        const text = event.result?.slice_type === 2 ? event.result.voice_text_str?.trim() : "";
        if (text) for (const listener of sentences) listener(text);
      });
      socket.on("error", () => { if (!opened) fail(new Error("实时识别没有接通")); });
      socket.on("close", () => { socket = undefined; });
      return live;
    },
    async transcribeFile(wav) {
      const request = tencentFlashRequest(credentials);
      const response = await fetch(request.url, {
        method: "POST",
        headers: { authorization: request.authorization, "content-type": "application/octet-stream" },
        body: new Uint8Array(wav),
        signal: AbortSignal.timeout(120000),
      });
      const payload = await response.json().catch(() => null) as { code?: number; message?: string; flash_result?: { text?: string }[] } | null;
      if (!response.ok || !payload || payload.code !== 0) throw new Error(payload?.message || "离线识别失败");
      return (payload.flash_result ?? []).map((item) => item.text?.trim() ?? "").filter(Boolean).join("\n");
    },
  };
}
