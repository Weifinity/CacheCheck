export type Protocol = "anthropic" | "responses" | "chat";
export type AuthStyle = "x-api-key" | "bearer";
export type Depth = "standard" | "deep";

export type RequestId = "R1" | "R2" | "R3" | "R4" | "R5";
export type RequestRole = "cold" | "warm" | "control";

// Usage as one response reported it, normalized across protocols.
export interface UsageSnapshot {
  // Fields exactly as the protocol defines them (null when absent).
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  // Every prompt token of the request, cached or not. Anthropic reports
  // input_tokens without cache tokens; OpenAI includes cached tokens in it.
  totalInputTokens: number | null;
  // Whether the response carried any cache field at all.
  cacheFieldPresent: boolean;
  raw: unknown;
}

export interface RequestResult {
  id: RequestId;
  role: RequestRole;
  prefix: "A" | "B";
  prefixWords: number;
  ok: boolean;
  httpStatus: number | null;
  error: string | null;
  errorKind: "network" | "http" | "parse" | "timeout" | "aborted" | "usage" | null;
  usage: UsageSnapshot | null;
  ttftMs: number | null;
  totalMs: number | null;
  notes: string[];
}

export interface CheckConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  protocol: Protocol;
  auth: AuthStyle;
  depth: Depth;
  stream: boolean;
  timeoutMs: number;
  delayMs: number;
}

export type CheckStatus = "pass" | "warn" | "fail" | "info" | "skip";

export interface CheckItem {
  id: "fields" | "cold" | "control" | "warm" | "injection" | "consistency" | "latency";
  status: CheckStatus;
  title: string;
  detail: string;
}

export type Verdict = "pass" | "unstable" | "no_cache" | "fabricated" | "inconclusive";

export interface Analysis {
  verdict: Verdict;
  // Share of this run's own prefix that warm requests read from cache (0..1).
  hitRate: number | null;
  ownHits: Partial<Record<RequestId, number>>;
  ownPrefixTokens: number | null;
  tokensPerWord: number | null;
  fixedTokens: number | null;
  expectedFixedTokens: number;
  injectedTokens: number | null;
  injectedCachedTokens: number | null;
  injectionDetected: boolean;
  checks: CheckItem[];
}

export interface Report {
  schema: 1;
  tool: { name: "cachecheck"; version: string };
  startedAt: string;
  finishedAt: string;
  target: { host: string; protocol: Protocol; model: string };
  settings: {
    depth: Depth;
    stream: boolean;
    words: { A: number; B: number };
    compat: CompatState;
  };
  requests: RequestResult[];
  analysis: Analysis;
}

// Request-shape fallbacks learned from the relay's 400 responses.
export interface CompatState {
  maxTokensParam: "max_tokens" | "max_completion_tokens";
  sendMaxTokens: boolean;
  sendPromptCacheKey: boolean;
  sendStreamOptions: boolean;
  stream: boolean;
}

export type ProgressEvent =
  | { type: "start"; protocol: Protocol; model: string; words: { A: number; B: number }; requests: RequestId[] }
  | { type: "request"; id: RequestId; role: RequestRole; attempt: number }
  | { type: "result"; result: RequestResult }
  | { type: "note"; message: string }
  | { type: "restart"; reason: string };
