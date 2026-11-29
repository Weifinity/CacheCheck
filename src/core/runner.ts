import { analyze } from "./analyze.ts";
import { postJson, redact, type HttpOutcome } from "./http.ts";
import { buildPlan, type PlannedRequest, type PromptPlan } from "./prompt.ts";
import { ADAPTERS, defaultCompat, errorMessage, hostOf, joinUrl, type Adapter } from "./protocols.ts";
import type { CheckConfig, CompatState, ProgressEvent, Report, RequestResult } from "./types.ts";
import { randomHex } from "./words.ts";

export const VERSION = "0.1.0";

export interface RunOptions extends CheckConfig {
  onProgress?: (event: ProgressEvent) => void;
  signal?: AbortSignal;
}

export class FatalCheckError extends Error {
  readonly httpStatus: number | null;
  constructor(message: string, httpStatus: number | null) {
    super(message);
    this.httpStatus = httpStatus;
  }
}

const MAX_ATTEMPTS = 4;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

function fatalFor(status: number, message: string): FatalCheckError | null {
  if (status === 401 || status === 403) return new FatalCheckError(`Key 无效或没有权限（HTTP ${status}）：${message}`, status);
  if (status === 404) return new FatalCheckError(`接口不存在（HTTP 404），这个站点可能不支持该协议，或地址填错了：${message}`, status);
  return null;
}

interface Attempt {
  outcome: HttpOutcome;
  result: RequestResult;
}

async function sendOnce(
  options: RunOptions,
  adapter: Adapter,
  planned: PlannedRequest,
  plan: PromptPlan,
  compat: CompatState,
  cacheKey: string,
): Promise<Attempt> {
  const prefix = planned.prefix === "A" ? plan.prefixA : plan.prefixB;
  const url = joinUrl(options.baseUrl, adapter.path);
  const body = adapter.body(options.model, { prefix, question: planned.question, cacheKey, compat });
  const outcome = await postJson(url, adapter.headers(options.apiKey, options.auth, options.baseUrl), body, {
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    isContentEvent: (event) => adapter.isContentEvent(event),
  });
  const result: RequestResult = {
    id: planned.id,
    role: planned.role,
    prefix: planned.prefix,
    prefixWords: planned.prefix === "A" ? plan.words.A : plan.words.B,
    ok: false,
    httpStatus: outcome.status,
    error: null,
    errorKind: null,
    usage: null,
    ttftMs: outcome.ttftMs,
    totalMs: outcome.totalMs,
    notes: [],
  };
  if (outcome.errorKind) {
    result.errorKind = outcome.errorKind;
    result.error = redact(outcome.error ?? "请求失败", options.apiKey);
    return { outcome, result };
  }
  const status = outcome.status ?? 0;
  if (status < 200 || status >= 300) {
    result.errorKind = "http";
    result.error = redact(`HTTP ${status}：${errorMessage(outcome.json, outcome.text)}`, options.apiKey);
    return { outcome, result };
  }
  const streamError = outcome.events ? adapter.streamError(outcome.events) : null;
  if (streamError) {
    result.errorKind = "http";
    result.error = redact(`流式响应报错：${streamError}`, options.apiKey);
    return { outcome, result };
  }
  const normalized = outcome.events ? adapter.usageFromEvents(outcome.events) : adapter.usageFromJson(outcome.json);
  if (!normalized || normalized.usage.totalInputTokens === null) {
    result.errorKind = "usage";
    result.error = "响应里没有用量数据（usage）";
    return { outcome, result };
  }
  result.ok = true;
  result.usage = normalized.usage;
  if (normalized.note) result.notes.push(normalized.note);
  if (outcome.events && result.ttftMs === null) result.notes.push("流式响应里没有找到正文增量，首字延迟未知");
  return { outcome, result };
}

// runCheck performs one full detection. It never sends the key anywhere except
// the base URL the caller provided.
export async function runCheck(options: RunOptions): Promise<Report> {
  const adapter = ADAPTERS[options.protocol];
  const extraWarm = options.protocol !== "anthropic";
  const startedAt = new Date().toISOString();
  const emit = (event: ProgressEvent) => options.onProgress?.(event);
  let compat = defaultCompat(options.stream);

  for (let pass = 0; pass < 2; pass++) {
    const plan = buildPlan(options.depth, extraWarm);
    const cacheKey = `cachecheck-${randomHex(8)}`;
    const results: RequestResult[] = [];
    emit({ type: "start", protocol: options.protocol, model: options.model, words: plan.words, requests: plan.requests.map((r) => r.id) });
    let restart: string | null = null;

    for (let index = 0; index < plan.requests.length; index++) {
      const planned = plan.requests[index];
      if (!planned) continue;
      if (index > 0) await sleep(options.delayMs, options.signal);
      if (options.signal?.aborted) throw new FatalCheckError("已取消", null);
      let attempt: Attempt | null = null;
      const notes: string[] = [];
      for (let tries = 1; tries <= MAX_ATTEMPTS; tries++) {
        emit({ type: "request", id: planned.id, role: planned.role, attempt: tries });
        attempt = await sendOnce(options, adapter, planned, plan, compat, cacheKey);
        const { result, outcome } = attempt;
        if (result.ok || result.errorKind === "aborted") break;
        if (result.errorKind === "http" && outcome.status !== null) {
          const message = errorMessage(outcome.json, outcome.text);
          const fatal = fatalFor(outcome.status, redact(message, options.apiKey));
          if (fatal) {
            emit({ type: "result", result });
            throw fatal;
          }
          if (outcome.status === 400 || outcome.status === 422) {
            // A rejected parameter fails before the upstream processes the
            // prompt, so retrying with a different shape keeps the cache state.
            const fix = adapter.compatFix(message, compat);
            if (fix) {
              compat = fix.compat;
              notes.push(fix.note);
              emit({ type: "note", message: fix.note });
              continue;
            }
          }
          if (outcome.status === 429 && tries < MAX_ATTEMPTS) {
            notes.push("站点限流（429），等待后重试");
            await sleep(5000, options.signal);
            continue;
          }
        }
        break;
      }
      if (!attempt) continue;
      attempt.result.notes.unshift(...notes);
      results.push(attempt.result);
      emit({ type: "result", result: attempt.result });

      // A stream that never reports usage cannot be measured. Start over
      // without streaming, using new prefixes so the cold request stays cold.
      if (planned.id === "R1" && attempt.result.errorKind === "usage" && compat.stream) {
        restart = "流式响应里没有用量数据，改用非流式请求重新检测";
        compat = { ...compat, stream: false };
        break;
      }
      if (planned.id === "R1" && !attempt.result.ok) break;
    }

    if (restart && pass === 0) {
      emit({ type: "restart", reason: restart });
      continue;
    }

    const analysis = analyze({
      protocol: options.protocol,
      words: plan.words,
      questionTokens: plan.questionTokens,
      requests: results,
    });
    return {
      schema: 1,
      tool: { name: "cachecheck", version: VERSION },
      startedAt,
      finishedAt: new Date().toISOString(),
      target: { host: hostOf(options.baseUrl), protocol: options.protocol, model: options.model },
      settings: { depth: options.depth, stream: compat.stream, words: plan.words, compat },
      requests: results,
      analysis,
    };
  }
  throw new FatalCheckError("检测没有完成", null);
}
