import tokenPlanCatalog from "./provider-catalogs/token-plan.json" with { type: "json" };
import { DEFAULT_MODEL_CAPABILITIES, type ModelCapabilities } from "@pi-bot/runtime-contracts";
import { fail, HttpError } from "./db.js";

export type Provider = "xai" | "bailian" | "custom";

export interface CatalogModel {
  id: string;
  context_window: number | null;
  max_tokens: number | null;
  capabilities?: Partial<ModelCapabilities>;
}

/** Server-side search tools for the search backend's own request; xAI re-sends results on every server-side turn. */
export function providerSearchTools(provider: string): { type: string }[] {
  if (provider === "xai") return [{ type: "web_search" }, { type: "x_search" }];
  if (provider === "bailian" || provider === "custom") return [{ type: "web_search" }];
  return [];
}

type ReasoningModel = {
  provider?: string | null;
  provider_model?: string | null;
  capabilities?: Partial<ModelCapabilities> | null;
};

const FAST_CHAT_MODELS = new Set(["qwen3.8-max", "qwen3.8-flash"]);

/** Runtime defaults cover old rows without overwriting administrator settings. */
export function effectiveModelCapabilities(model: ReasoningModel): ModelCapabilities {
  const capabilities = { ...DEFAULT_MODEL_CAPABILITIES, ...model.capabilities };
  if (model.provider === "bailian" && FAST_CHAT_MODELS.has(model.provider_model ?? "")
    && (capabilities.reasoning === "unknown" || capabilities.reasoning === "configurable")) {
    return {
      ...capabilities,
      reasoning: "configurable",
      reasoning_off: capabilities.reasoning_off ?? { reasoning: { effort: "none" } },
    };
  }
  return capabilities;
}

export type ReasoningSource = "request" | "model_config" | "provider_preset" | "provider_default";
export interface ReasoningTelemetry {
  source: ReasoningSource;
  effort?: string;
  flatEffort?: string;
  enabled?: boolean;
  budget?: number;
}

/** Only allowlisted scalar controls are recorded; never copy arbitrary provider parameters. */
export function reasoningTelemetry(payload: Record<string, unknown>, source: ReasoningSource): ReasoningTelemetry {
  const effort = (payload.reasoning as { effort?: unknown } | null)?.effort;
  const flatEffort = payload.reasoning_effort;
  const supported = (value: unknown): value is string => typeof value === "string" && ["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value);
  return {
    source,
    ...(supported(effort) ? { effort } : {}),
    ...(supported(flatEffort) ? { flatEffort } : {}),
    ...(typeof payload.enable_thinking === "boolean" ? { enabled: payload.enable_thinking } : {}),
    ...(typeof payload.thinking_budget === "number" && Number.isSafeInteger(payload.thinking_budget) && payload.thinking_budget >= 0 ? { budget: payload.thinking_budget } : {}),
  };
}

/** Pi omits the off parameter; known Qwen models otherwise default to thinking. */
export function applyConversationReasoning(
  body: Record<string, unknown>,
  model: ReasoningModel,
  lane?: string | null,
): { payload: Record<string, unknown>; source: ReasoningSource } {
  if (["reasoning", "enable_thinking", "reasoning_effort", "thinking_budget"].some(key => body[key] !== undefined))
    return { payload: body, source: "request" };
  const capabilities = effectiveModelCapabilities(model);
  if (lane !== "conversation" || capabilities.reasoning !== "configurable"
    || !capabilities.reasoning_off || !Object.keys(capabilities.reasoning_off).length)
    return { payload: body, source: "provider_default" };
  return {
    payload: { ...body, ...capabilities.reasoning_off },
    source: model.capabilities?.reasoning_off !== undefined ? "model_config" : "provider_preset",
  };
}

export const TOKEN_PLAN_BASE = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
export const BAILIAN_VOICE_MODEL = "qwen-audio-3.0-realtime-plus";
export const XAI_VOICE_MODELS = ["grok-voice-latest"] as const;

const VOICE_MODEL_ID = /grok-voice|(?:^|[-_])realtime(?:$|[-_])|omni-.+realtime|realtime-(?:plus|flash)/i;
const NON_CHAT_MODEL_ID = /embed|rerank|tts|asr|whisper|image|imagine|video|wanx|cosyvoice|paraformer|sambert|translat/i;

/** Token Plan has no model-list API. These are the text and realtime models on that plan. */


export function providerBase(provider: string): string | null {
  if (provider === "xai") return "https://api.x.ai/v1";
  if (provider === "bailian") return TOKEN_PLAN_BASE;
  return null;
}

export function inferProvider(baseUrl: string): Provider {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === "api.x.ai" || host.endsWith(".x.ai")) return "xai";
    if (host === "dashscope.aliyuncs.com" || host === "dashscope-intl.aliyuncs.com" || host.endsWith(".dashscope.aliyuncs.com")) return "bailian";
    if (host === "token-plan.cn-beijing.maas.aliyuncs.com" || host.startsWith("token-plan.")) return "bailian";
  } catch { /* not a URL */ }
  return "custom";
}

export function parseCatalog(payload: unknown): CatalogModel[] {
  const root = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  const output = root?.output && typeof root.output === "object" && !Array.isArray(root.output) ? root.output as Record<string, unknown> : null;
  const rows = [
    ...(Array.isArray(payload) ? payload : []),
    ...(Array.isArray(root?.data) ? root.data : []),
    ...(Array.isArray(root?.models) ? root.models : []),
    ...(Array.isArray(output?.models) ? output.models : []),
  ];
  const seen = new Set<string>();
  const out: CatalogModel[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    const info = record.model_info && typeof record.model_info === "object" && !Array.isArray(record.model_info) ? record.model_info as Record<string, unknown> : {};
    const flat = { ...info, ...record };
    const id = text(record.id) || text(record.model);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const context = positive(flat, ["context_window", "context_length"]);
    let max = positive(flat, ["max_output_tokens", "max_completion_tokens", "max_tokens"]);
    const contextWindow = context !== null && context >= 1024 && context <= 4_000_000 ? context : null;
    if (contextWindow && max !== null && max >= contextWindow) max = contextWindow - 1;
    const maxTokens = max !== null && max >= 16 && max <= 1_000_000 && (contextWindow === null || max < contextWindow) ? max : null;
    out.push({ id, context_window: contextWindow, max_tokens: maxTokens, capabilities: flat.capabilities && typeof flat.capabilities === "object" ? flat.capabilities as Partial<ModelCapabilities> : undefined });
  }
  return out;
}

export function classifyModels(models: CatalogModel[]) {
  const chat: CatalogModel[] = [];
  const voice: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const model of models) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    const explicitVoice = model.capabilities?.voice;
    const explicitChat = model.capabilities?.chat;
    const isVoice = explicitVoice === true || (explicitVoice === undefined && VOICE_MODEL_ID.test(model.id));
    const isChat = explicitChat !== undefined
      ? explicitChat !== false
      : !isVoice && !NON_CHAT_MODEL_ID.test(model.id);
    if (isVoice) voice.push(model);
    if (isChat) chat.push(model);
  }
  return { chat, voice };
}

export async function listCatalog(provider: "xai" | "bailian", key: string) {
  if (provider === "xai") {
    const language = await readJson("https://api.x.ai/v1/language-models", key).catch((error: unknown) => {
      if (error instanceof HttpError && error.status === 422) throw error;
      return null;
    });
    const all = await readJson("https://api.x.ai/v1/models", key);
    const parsed = [...parseCatalog(language), ...parseCatalog(all)];
    const classified = classifyModels(parsed);
    for (const id of XAI_VOICE_MODELS) {
      if (!classified.voice.some((item) => item.id === id)) {
        classified.voice.push({ id, context_window: null, max_tokens: null, capabilities: { chat: false, voice: true } });
      }
    }
    return classified;
  }
  return classifyModels(tokenPlanCatalog.models.map(model => ({
    ...model,
    capabilities: effectiveModelCapabilities({ provider: "bailian", provider_model: model.id, capabilities: model.capabilities }),
  })));
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function positive(record: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = Number(record[key]);
    if (Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return null;
}

async function readJson(url: string, key: string) {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(20000),
    redirect: "error",
  }).catch(() => fail(502, "无法连接模型服务"));
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    // 401 here is the provider rejecting the key. Forwarding it logs the admin out.
    if (response.status === 401 || response.status === 403) fail(422, "API Key 无效或没有模型权限");
    fail(502, `无法拉取模型列表（HTTP ${response.status}）`);
  }
  return response.json() as Promise<unknown>;
}
