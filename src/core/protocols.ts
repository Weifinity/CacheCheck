import type { SseEvent } from "./http.ts";
import type { AuthStyle, CompatState, Protocol, UsageSnapshot } from "./types.ts";

export const MAX_OUTPUT_TOKENS = 16;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function field(obj: unknown, ...path: string[]): unknown {
  let current: unknown = obj;
  for (const key of path) {
    if (!isObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

// joinUrl accepts both "https://host" and "https://host/v1" style base URLs,
// since Claude Code users usually omit /v1 and OpenAI users usually include it.
export function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (/\/v1$/.test(base) && path.startsWith("/v1/")) return base + path.slice(3);
  return base + path;
}

export function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

export interface NormalizedUsage {
  usage: UsageSnapshot;
  note: string | null;
}

export interface RequestShape {
  prefix: string;
  question: string;
  cacheKey: string;
  compat: CompatState;
}

export interface Adapter {
  protocol: Protocol;
  label: string;
  path: string;
  headers(apiKey: string, auth: AuthStyle, baseUrl: string): Record<string, string>;
  body(model: string, shape: RequestShape): Json;
  usageFromJson(json: unknown): NormalizedUsage | null;
  usageFromEvents(events: SseEvent[]): NormalizedUsage | null;
  streamError(events: SseEvent[]): string | null;
  isContentEvent(event: SseEvent): boolean;
  // compatFix returns an adjusted request shape when a 400 error says a
  // parameter is not accepted, or null when the error is not about the shape.
  compatFix(message: string, compat: CompatState): { compat: CompatState; note: string } | null;
}

function emptyUsage(raw: unknown): UsageSnapshot {
  return {
    inputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    outputTokens: null,
    totalInputTokens: null,
    cacheFieldPresent: false,
    raw,
  };
}

export function errorMessage(json: unknown, text: string | null): string {
  const candidates = [
    field(json, "error", "message"),
    field(json, "error"),
    field(json, "message"),
    field(json, "detail"),
    field(json, "msg"),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 400);
  }
  if (text && text.trim()) return text.trim().slice(0, 400);
  return "站点没有返回错误说明";
}

function sharedCompatFix(message: string, compat: CompatState): { compat: CompatState; note: string } | null {
  const lower = message.toLowerCase();
  if (compat.sendPromptCacheKey && lower.includes("prompt_cache_key")) {
    return { compat: { ...compat, sendPromptCacheKey: false }, note: "站点不接受 prompt_cache_key 参数，已去掉后重发" };
  }
  if (compat.sendStreamOptions && lower.includes("stream_options")) {
    return { compat: { ...compat, sendStreamOptions: false }, note: "站点不接受 stream_options 参数，已去掉后重发" };
  }
  return null;
}

// ---------------------------------------------------------------- Anthropic

function normalizeAnthropic(raw: unknown): NormalizedUsage {
  const usage = emptyUsage(raw);
  if (!isObject(raw)) return { usage, note: null };
  usage.inputTokens = num(raw.input_tokens);
  usage.outputTokens = num(raw.output_tokens);
  usage.cacheReadTokens = num(raw.cache_read_input_tokens);
  let write = num(raw.cache_creation_input_tokens);
  if (write === null && isObject(raw.cache_creation)) {
    const parts = Object.values(raw.cache_creation).map(num).filter((v): v is number => v !== null);
    if (parts.length > 0) write = parts.reduce((a, b) => a + b, 0);
  }
  usage.cacheWriteTokens = write;
  usage.cacheFieldPresent = usage.cacheReadTokens !== null || usage.cacheWriteTokens !== null;
  if (usage.inputTokens !== null) {
    usage.totalInputTokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  }
  return { usage, note: null };
}

function maxMerge(target: Json, source: unknown): void {
  if (!isObject(source)) return;
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "number") {
      const current = target[key];
      target[key] = typeof current === "number" ? Math.max(current, value) : value;
    } else if (isObject(value)) {
      const nested = isObject(target[key]) ? (target[key] as Json) : {};
      maxMerge(nested, value);
      target[key] = nested;
    } else if (!(key in target)) {
      target[key] = value;
    }
  }
}

const anthropic: Adapter = {
  protocol: "anthropic",
  label: "Claude（/v1/messages）",
  path: "/v1/messages",
  headers(apiKey, auth, baseUrl) {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
    };
    if (auth === "bearer") headers.authorization = `Bearer ${apiKey}`;
    else headers["x-api-key"] = apiKey;
    // Only Anthropic's own API needs this header for browser calls; relays may
    // reject unknown headers in their CORS preflight, so it is not sent to them.
    if (hostOf(baseUrl) === "api.anthropic.com") headers["anthropic-dangerous-direct-browser-access"] = "true";
    return headers;
  },
  body(model, shape) {
    const body: Json = {
      model,
      system: [{ type: "text", text: shape.prefix, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: shape.question }],
      stream: shape.compat.stream,
    };
    body.max_tokens = MAX_OUTPUT_TOKENS;
    return body;
  },
  usageFromJson(json) {
    const usage = field(json, "usage");
    return isObject(usage) ? normalizeAnthropic(usage) : null;
  },
  usageFromEvents(events) {
    const merged: Json = {};
    let seen = false;
    for (const { data } of events) {
      const start = field(data, "message", "usage");
      if (isObject(start)) {
        maxMerge(merged, start);
        seen = true;
      }
      if (field(data, "type") === "message_delta") {
        const delta = field(data, "usage");
        if (isObject(delta)) {
          maxMerge(merged, delta);
          seen = true;
        }
      }
    }
    return seen ? normalizeAnthropic(merged) : null;
  },
  streamError(events) {
    for (const { event, data } of events) {
      if (event === "error" || field(data, "type") === "error") return errorMessage(data, null);
    }
    return null;
  },
  isContentEvent(event) {
    return field(event.data, "type") === "content_block_delta";
  },
  compatFix(message, compat) {
    return sharedCompatFix(message, compat);
  },
};

// ---------------------------------------------------------------- OpenAI

function normalizeOpenAI(raw: unknown, inputKey: string, detailsKey: string): NormalizedUsage {
  const usage = emptyUsage(raw);
  if (!isObject(raw)) return { usage, note: null };
  usage.inputTokens = num(raw[inputKey]);
  usage.outputTokens = num(raw.output_tokens) ?? num(raw.completion_tokens);
  usage.cacheReadTokens =
    num(field(raw, detailsKey, "cached_tokens")) ??
    num(raw.prompt_cache_hit_tokens) ??
    num(raw.cache_read_input_tokens) ??
    num(raw.cached_tokens);
  usage.cacheWriteTokens =
    num(raw.cache_creation_input_tokens) ?? num(field(raw, detailsKey, "cache_creation_tokens"));
  usage.cacheFieldPresent = usage.cacheReadTokens !== null || usage.cacheWriteTokens !== null;
  let note: string | null = null;
  if (usage.inputTokens !== null) {
    const cached = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    if (cached > usage.inputTokens) {
      // OpenAI counts cached tokens inside the input total. A larger cache
      // count means this relay reports Anthropic-style exclusive numbers.
      usage.totalInputTokens = usage.inputTokens + cached;
      note = "站点按 Claude 口径返回用量（输入数不含缓存），已换算为总输入";
    } else {
      usage.totalInputTokens = usage.inputTokens;
    }
  }
  return { usage, note };
}

function maxTokensFix(message: string, compat: CompatState, param: string): { compat: CompatState; note: string } | null {
  const lower = message.toLowerCase();
  if (compat.maxTokensParam === "max_tokens" && lower.includes("max_completion_tokens")) {
    return { compat: { ...compat, maxTokensParam: "max_completion_tokens" }, note: "模型要求用 max_completion_tokens，已改用后重发" };
  }
  if (compat.sendMaxTokens && lower.includes(param) && /unsupported|not supported|unknown|unrecognized|not allowed|invalid/.test(lower)) {
    return { compat: { ...compat, sendMaxTokens: false }, note: `站点不接受 ${param}，已去掉输出上限后重发` };
  }
  return null;
}

const responses: Adapter = {
  protocol: "responses",
  label: "OpenAI Responses（/v1/responses）",
  path: "/v1/responses",
  headers(apiKey) {
    return { "content-type": "application/json", authorization: `Bearer ${apiKey}` };
  },
  body(model, shape) {
    // The prefix goes in a developer message, the same place Codex CLI sends
    // its project context, which relays built for Codex traffic accept.
    const body: Json = {
      model,
      input: [
        { role: "developer", content: [{ type: "input_text", text: shape.prefix }] },
        { role: "user", content: [{ type: "input_text", text: shape.question }] },
      ],
      store: false,
      stream: shape.compat.stream,
    };
    if (sendsMaxTokens(shape.compat)) body.max_output_tokens = MAX_OUTPUT_TOKENS;
    if (shape.compat.sendPromptCacheKey) body.prompt_cache_key = shape.cacheKey;
    return body;
  },
  usageFromJson(json) {
    const usage = field(json, "usage") ?? field(json, "response", "usage");
    return isObject(usage) ? normalizeOpenAI(usage, "input_tokens", "input_tokens_details") : null;
  },
  usageFromEvents(events) {
    for (let i = events.length - 1; i >= 0; i--) {
      const data = events[i]?.data;
      const usage = field(data, "response", "usage") ?? field(data, "usage");
      if (isObject(usage)) return normalizeOpenAI(usage, "input_tokens", "input_tokens_details");
    }
    return null;
  },
  streamError(events) {
    for (const { event, data } of events) {
      const type = field(data, "type");
      if (event === "error" || type === "error") return errorMessage(data, null);
      if (type === "response.failed") {
        const message = field(data, "response", "error", "message");
        return typeof message === "string" ? message : "响应失败";
      }
    }
    return null;
  },
  isContentEvent(event) {
    const type = field(event.data, "type");
    return type === "response.output_text.delta" || (typeof type === "string" && type.endsWith(".delta"));
  },
  compatFix(message, compat) {
    return sharedCompatFix(message, compat) ?? maxTokensFix(message, compat, "max_output_tokens");
  },
};

const chat: Adapter = {
  protocol: "chat",
  label: "OpenAI Chat（/v1/chat/completions）",
  path: "/v1/chat/completions",
  headers(apiKey) {
    return { "content-type": "application/json", authorization: `Bearer ${apiKey}` };
  },
  body(model, shape) {
    const body: Json = {
      model,
      messages: [
        { role: "system", content: shape.prefix },
        { role: "user", content: shape.question },
      ],
      stream: shape.compat.stream,
    };
    if (sendsMaxTokens(shape.compat)) body[shape.compat.maxTokensParam] = MAX_OUTPUT_TOKENS;
    if (shape.compat.stream && shape.compat.sendStreamOptions) body.stream_options = { include_usage: true };
    if (shape.compat.sendPromptCacheKey) body.prompt_cache_key = shape.cacheKey;
    return body;
  },
  usageFromJson(json) {
    const usage = field(json, "usage");
    return isObject(usage) ? normalizeOpenAI(usage, "prompt_tokens", "prompt_tokens_details") : null;
  },
  usageFromEvents(events) {
    for (let i = events.length - 1; i >= 0; i--) {
      const usage = field(events[i]?.data, "usage");
      if (isObject(usage)) return normalizeOpenAI(usage, "prompt_tokens", "prompt_tokens_details");
    }
    return null;
  },
  streamError(events) {
    for (const { data } of events) {
      if (isObject(data) && data.error !== undefined) return errorMessage(data, null);
    }
    return null;
  },
  isContentEvent(event) {
    const choices = field(event.data, "choices");
    const delta = field(Array.isArray(choices) ? choices[0] : undefined, "delta");
    const content = field(delta, "content");
    const reasoning = field(delta, "reasoning_content");
    return (typeof content === "string" && content.length > 0) || (typeof reasoning === "string" && reasoning.length > 0);
  },
  compatFix(message, compat) {
    return sharedCompatFix(message, compat) ?? maxTokensFix(message, compat, compat.maxTokensParam);
  },
};

function sendsMaxTokens(compat: CompatState): boolean {
  return compat.sendMaxTokens;
}

export const ADAPTERS: Record<Protocol, Adapter> = { anthropic, responses, chat };

// guessProtocol picks the protocol most clients use for a model family.
export function guessProtocol(model: string): Protocol {
  const name = model.toLowerCase();
  if (name.includes("claude")) return "anthropic";
  if (/^(gpt|o\d|codex|chatgpt)/.test(name) || name.includes("codex")) return "responses";
  return "chat";
}

export function defaultCompat(stream: boolean): CompatState {
  return { maxTokensParam: "max_tokens", sendMaxTokens: true, sendPromptCacheKey: true, sendStreamOptions: true, stream };
}
