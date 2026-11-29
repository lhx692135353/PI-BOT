import type { Bot, Message, MessagePage } from '../../../packages/protocol/src/index.js';

export type TimelinePage = { messages: Message[]; hasMore: boolean };

const PREFIX = 'pi-bot.timeline.v1.';
const BOTS_PREFIX = 'pi-bot.bots.v1.';
export const PENDING_PREFIX = 'pending:';
/** Only the newest messages are kept on disk; older pages come from the server on scroll. */
const CACHE_LIMIT = 60;
const key = (userId: string, botId: string) => `${PREFIX}${userId}.${botId}`;
const botsKey = (userId: string) => `${BOTS_PREFIX}${userId}`;

export const isPendingMessage = (m: Message) => m.id.startsWith(PENDING_PREFIX);

export function readBots(userId: string): Bot[] | null {
  try {
    const raw = localStorage.getItem(botsKey(userId));
    if (!raw) return null;
    const list = JSON.parse(raw) as Bot[];
    return Array.isArray(list) && list.length ? list : null;
  } catch { return null; }
}

export function writeBots(userId: string, bots: Bot[]) {
  if (!bots.length) return;
  try { localStorage.setItem(botsKey(userId), JSON.stringify(bots)); }
  catch { /* Quota is shared with drafts; bot list is only a cache. */ }
}

export function readTimeline(userId: string, botId: string): TimelinePage | null {
  try {
    const raw = localStorage.getItem(key(userId, botId));
    if (!raw) return null;
    const page = JSON.parse(raw) as TimelinePage;
    if (!Array.isArray(page.messages) || !page.messages.length) return null;
    return { messages: page.messages, hasMore: page.hasMore === true };
  } catch { return null; }
}

export function writeTimeline(userId: string, botId: string, page: TimelinePage) {
  const settled = page.messages.filter(m => !isPendingMessage(m));
  const messages = settled.slice(-CACHE_LIMIT);
  if (!messages.length) return;
  const value = JSON.stringify({ messages, hasMore: page.hasMore || messages.length < settled.length });
  try { localStorage.setItem(key(userId, botId), value); }
  catch {
    // Quota is shared with drafts; history is only a cache.
    clearTimelines();
  }
}

export function clearTimelines(userId?: string) {
  const prefix = userId ? `${PREFIX}${userId}.` : PREFIX;
  const bPrefix = userId ? botsKey(userId) : BOTS_PREFIX;
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && (k.startsWith(prefix) || (userId ? k === bPrefix : k.startsWith(bPrefix)))) localStorage.removeItem(k);
    }
  } catch { /* Storage may be unavailable; nothing to clear then. */ }
}

const bySeq = (a: Message, b: Message) => a.seq - b.seq;

/** Merges the newest page into what is already shown. A page that does not reach the cached messages replaces them, so no gap is ever displayed. Pending optimistic messages are always preserved until settled. */
export function mergeTail(old: TimelinePage | undefined, page: MessagePage): TimelinePage {
  const pending = (old?.messages ?? []).filter(isPendingMessage);
  const settledOld = (old?.messages ?? []).filter(m => !isPendingMessage(m));
  const first = page.messages[0];
  const newest = settledOld.at(-1);
  if (!settledOld.length || (page.has_more && first && newest && first.seq > newest.seq)) {
    return { messages: [...page.messages, ...pending].sort(bySeq), hasMore: page.has_more };
  }
  const byId = new Map(settledOld.map(m => [m.id, m]));
  for (const m of page.messages) {const prev=byId.get(m.id);if(!prev || (m.stream_seq ?? -1)>=(prev.stream_seq ?? -1))byId.set(m.id,m);}
  for (const m of pending) byId.set(m.id, m);
  return { messages: [...byId.values()].sort(bySeq), hasMore: first && first.seq <= settledOld[0].seq ? page.has_more : (old?.hasMore ?? false) };
}

/** Appends or replaces an optimistic message while a send request is in flight. */
export function appendOptimistic(old: TimelinePage | undefined, messages: Message[]): TimelinePage {
  const byId = new Map((old?.messages ?? []).map(m => [m.id, m]));
  for (const m of messages) byId.set(m.id, m);
  return { messages: [...byId.values()].sort(bySeq), hasMore: old?.hasMore ?? false };
}

/** Replaces optimistic placeholder ids with confirmed messages (or removes them on error). */
export function settleOptimistic(old: TimelinePage | undefined, removeIds: string[], confirmed: Message[] = [], fallbackHasMore = false): TimelinePage {
  const drop = new Set(removeIds);
  const byId = new Map((old?.messages ?? []).filter(m => !drop.has(m.id)).map(m => [m.id, m]));
  for (const m of confirmed) {
    const prev = byId.get(m.id);
    if (!prev || (m.stream_seq ?? -1) >= (prev.stream_seq ?? -1)) byId.set(m.id, m);
  }
  return { messages: [...byId.values()].sort(bySeq), hasMore: old?.hasMore ?? fallbackHasMore };
}

/** Prepends an older page; ignored when the timeline was replaced while it loaded. */
export function mergeOlder(old: TimelinePage | undefined, before: string, page: MessagePage): TimelinePage | undefined {
  if (!old || old.messages[0]?.id !== before) return old;
  const byId = new Map(page.messages.map(m => [m.id, m]));
  for (const m of old.messages) byId.set(m.id, m);
  return { messages: [...byId.values()].sort(bySeq), hasMore: page.has_more };
}

export type StreamFrame={type:'stream';bot_id:string;message_id:string;stream_id:string;seq:number;offset:number;reset:boolean;text:string;status:Message["status"];message:Message};
export function applyStream(old:TimelinePage|undefined,e:StreamFrame):TimelinePage|undefined {
 if(!e.reset || e.offset!==0 || !Number.isSafeInteger(e.seq) || e.seq<0 || e.message?.id!==e.message_id || e.message.role!=='assistant')return old;
 const prev=old?.messages.find(m=>m.id===e.message_id);
 if(prev && (prev.stream_seq ?? -1)>=e.seq)return old;
 if(prev && prev.status!=='running' && e.status==='running')return old;
 const message={...e.message,content:e.text,status:e.status,stream_seq:e.seq};
 const byId=new Map((old?.messages ?? []).map(m=>[m.id,m]));byId.set(message.id,message);
 return {messages:[...byId.values()].sort(bySeq),hasMore:old?.hasMore ?? true};
}
export function liveReplySegments(message:Message) {
 const segments=message.reply_segments ?? [];
 if(message.status!=='running' || !message.content.trim())return segments;
 const answer=[...segments].reverse().find(s=>s.phase==='answer');
 return answer?segments.map(s=>s.id===answer.id?{...s,text:message.content}:s):[...segments,{id:`${message.id}:stream`,phase:'answer' as const,text:message.content,created_at:message.created_at,generated_at:message.created_at}];
}
