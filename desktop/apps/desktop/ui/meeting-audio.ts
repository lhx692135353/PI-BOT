const RATE = 16000;
let current: { stop: () => void } | null = null;
const listeners = new Set<(active: boolean) => void>();

export function meetingActive() { return !!current; }
export function onMeetingActivity(listener: (active: boolean) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function meetingSocketUrl(serverUrl: string, ticket: string) {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/$/, '')}/ws/meeting`;
  url.search = '';
  url.hash = '';
  url.searchParams.set('ticket', ticket);
  return url.toString();
}

/** Mix this computer's microphone with system loopback and send 16 kHz PCM. */
export async function startMeetingCapture(serverUrl: string, ticket: string, onError: (message: string) => void) {
  current?.stop();
  const socket = new WebSocket(meetingSocketUrl(serverUrl, ticket));
  socket.binaryType = 'arraybuffer';
  let mic: MediaStream | null = null;
  let system: MediaStream | null = null;
  let context: AudioContext | null = null;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (current?.stop === stop) current = null;
    for (const listener of listeners) listener(false);
    try { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'stop' })); } catch { /* already gone */ }
    socket.close();
    mic?.getTracks().forEach((track) => track.stop());
    system?.getTracks().forEach((track) => track.stop());
    void context?.close();
  };
  current = { stop };
  for (const listener of listeners) listener(true);
  socket.onerror = () => onError('会议连接中断');
  let opened = false;
  socket.onclose = () => {
    if (!opened) return;
    if (!stopped) stop();
  };
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => { opened = true; resolve(); };
    const fail = () => { if (!opened) reject(new Error('会议没有接通')); };
    socket.addEventListener('close', fail, { once: true });
  }).catch((error: Error) => { stop(); throw error; });
  try {
    mic = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false });
  } catch {
    onError('无法打开麦克风');
    stop();
    return stop;
  }
  try {
    system = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
  } catch {
    onError('没有拿到系统声音，这次只收录麦克风');
  }
  if (stopped) return stop;
  context = new AudioContext();
  const mix = context.createGain();
  const processor = context.createScriptProcessor(2048, 1, 1);
  const sink = context.createGain();
  sink.gain.value = 0;
  context.createMediaStreamSource(mic).connect(mix);
  if (system?.getAudioTracks().length) context.createMediaStreamSource(system).connect(mix);
  const inputRate = context.sampleRate;
  processor.onaudioprocess = (event) => {
    if (stopped || socket.readyState !== WebSocket.OPEN) return;
    const pcm = downsample(event.inputBuffer.getChannelData(0), inputRate, RATE);
    if (pcm.byteLength) socket.send(pcm.buffer);
  };
  mix.connect(processor);
  processor.connect(sink);
  sink.connect(context.destination);
  return stop;
}

export function stopMeetingCapture() { current?.stop(); }

function downsample(input: Float32Array, from: number, to: number) {
  const ratio = from / to;
  const length = from === to ? input.length : Math.floor(input.length / ratio);
  const out = new Int16Array(length);
  if (from === to) {
    for (let i = 0; i < input.length; i++) out[i] = clamp(input[i] ?? 0);
    return out;
  }
  let offset = 0;
  for (let i = 0; i < length; i++) {
    const next = Math.min(input.length, Math.round((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = offset; j < next; j++) { sum += input[j] ?? 0; count += 1; }
    out[i] = clamp(count ? sum / count : 0);
    offset = next;
  }
  return out;
}

function clamp(sample: number) {
  return Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
}
