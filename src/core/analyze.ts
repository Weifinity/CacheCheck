import type { Analysis, CheckItem, Protocol, RequestId, RequestResult, Verdict } from "./types.ts";

// Thresholds are deliberately generous until they are calibrated against the
// official Anthropic and OpenAI APIs; see docs/calibration.md.
export const THRESHOLDS = {
  // Formatting tokens a protocol may add beyond the question itself.
  fixedTokensNormal: 40,
  // Unexplained fixed tokens above this are reported as injected content.
  injectionTokens: 150,
  // Cache reads this small on a fresh prefix are ignored.
  coldReadTolerance: 32,
  // A warm request counts as a hit when it reads this share of its own prefix.
  ownHitPass: { anthropic: 0.8, responses: 0.5, chat: 0.5 } as Record<Protocol, number>,
  // Below this share a warm request counts as a miss.
  ownHitNone: 0.1,
  consistencyAbs: 32,
  consistencyRel: 0.01,
  slopeMin: 0.5,
  slopeMax: 2,
};

// Rough formatting tokens each protocol wraps around the messages.
export const PROTOCOL_OVERHEAD: Record<Protocol, number> = { anthropic: 12, responses: 16, chat: 12 };

export interface AnalyzeInput {
  protocol: Protocol;
  words: { A: number; B: number };
  questionTokens: number;
  requests: RequestResult[];
}

function okWithUsage(result: RequestResult | undefined): result is RequestResult & { usage: NonNullable<RequestResult["usage"]> } {
  return !!result && result.ok && !!result.usage;
}

function round(value: number): number {
  return Math.round(value);
}

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function avg(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

export function analyze(input: AnalyzeInput): Analysis {
  const byId = new Map<RequestId, RequestResult>(input.requests.map((r) => [r.id, r]));
  const r1 = byId.get("R1");
  const r3 = byId.get("R3");
  const warmIds: RequestId[] = input.requests.filter((r) => r.role === "warm").map((r) => r.id);
  const warm = warmIds.map((id) => byId.get(id)).filter(okWithUsage);
  const checks: CheckItem[] = [];
  const expectedFixedTokens = input.questionTokens + PROTOCOL_OVERHEAD[input.protocol];

  const base: Analysis = {
    verdict: "inconclusive",
    hitRate: null,
    ownHits: {},
    ownPrefixTokens: null,
    tokensPerWord: null,
    fixedTokens: null,
    expectedFixedTokens,
    injectedTokens: null,
    injectedCachedTokens: null,
    injectionDetected: false,
    checks,
  };

  if (!okWithUsage(r1)) {
    checks.push({
      id: "cold",
      status: "skip",
      title: "第一次请求没有成功",
      detail: r1?.error ?? "没有拿到用量数据，无法判断",
    });
    return base;
  }

  // ---- token accounting: total = slope * words + fixed
  const t1 = r1.usage.totalInputTokens;
  const t3 = okWithUsage(r3) ? r3.usage.totalInputTokens : null;
  let slope: number | null = null;
  let fixed: number | null = null;
  let slopeEstimated = false;
  if (t1 !== null && t3 !== null && input.words.A !== input.words.B) {
    slope = (t1 - t3) / (input.words.A - input.words.B);
    fixed = t1 - slope * input.words.A;
  } else if (t1 !== null) {
    slope = 1;
    fixed = t1 - input.words.A;
    slopeEstimated = true;
  }
  const slopeSane = slope !== null && slope >= THRESHOLDS.slopeMin && slope <= THRESHOLDS.slopeMax;
  base.tokensPerWord = slope === null ? null : Math.round(slope * 1000) / 1000;
  base.fixedTokens = fixed === null ? null : round(fixed);
  const ownPrefixTokens = slopeSane && slope !== null ? slope * input.words.A : input.words.A;
  base.ownPrefixTokens = round(ownPrefixTokens);

  const unexplained = fixed === null ? null : fixed - expectedFixedTokens;
  const injected = slopeSane && unexplained !== null && unexplained > THRESHOLDS.injectionTokens ? round(unexplained) : 0;

  // ---- fields present at all?
  const anyField = [r1, ...(okWithUsage(r3) ? [r3] : []), ...warm].some((r) => r.usage.cacheFieldPresent);
  checks.push(
    anyField
      ? { id: "fields", status: "pass", title: "返回了缓存用量字段", detail: "响应里带有缓存读取或写入的数字。" }
      : {
          id: "fields",
          status: "fail",
          title: "没有返回任何缓存字段",
          detail: "所有请求的用量里都没有缓存读取或写入的数字，看不出缓存有没有生效；按惯例这类站点按全价计费。",
        },
  );

  // ---- cold request on a fresh prefix
  const readR1 = r1.usage.cacheReadTokens ?? 0;
  let fabricated = false;
  if (readR1 <= THRESHOLDS.coldReadTolerance) {
    checks.push({ id: "cold", status: "pass", title: "第一次请求没有凭空命中", detail: `全新前缀的缓存读取为 ${readR1} token，符合预期。` });
  } else if (injected > 0 && injected >= readR1 - THRESHOLDS.coldReadTolerance) {
    base.injectedCachedTokens = Math.min(readR1, injected);
    checks.push({
      id: "cold",
      status: "warn",
      title: "第一次请求就读到了缓存，但读的不是你的内容",
      detail: `全新前缀不可能被缓存过，却读到 ${readR1} token 缓存；同时每次请求都多出约 ${injected} token 你没发过的内容。说明站点或它的上游在请求前面固定加了一段内容，被缓存的是那一段。`,
    });
  } else {
    fabricated = true;
    checks.push({
      id: "cold",
      status: "fail",
      title: "全新前缀显示命中缓存",
      detail: `这段前缀是本次随机生成的，不可能被缓存过，却显示读取了 ${readR1} token 缓存，而且输入里没有多出能解释它的内容。缓存数字疑似伪造。`,
    });
  }

  // ---- control request on another fresh prefix
  if (okWithUsage(r3)) {
    const readR3 = r3.usage.cacheReadTokens ?? 0;
    const allowance = Math.max(THRESHOLDS.coldReadTolerance, 0.05 * input.words.B * (slopeSane && slope ? slope : 1));
    if (readR3 - Math.max(readR1, 0) <= allowance) {
      checks.push({ id: "control", status: "pass", title: "换一段新前缀后不再命中", detail: `对照请求的缓存读取为 ${readR3} token，符合预期。` });
    } else {
      fabricated = true;
      checks.push({
        id: "control",
        status: "fail",
        title: "换了全新前缀依然显示命中",
        detail: `对照请求用的是另一段从没发过的前缀，却显示读取了 ${readR3} token 缓存。缓存数字疑似伪造。`,
      });
    }
  } else {
    checks.push({ id: "control", status: "skip", title: "对照请求没有成功", detail: r3?.error ?? "没有拿到用量数据" });
  }

  // ---- warm requests: how much of the run's own prefix came from cache
  const passLine = THRESHOLDS.ownHitPass[input.protocol];
  const hits: number[] = [];
  let hitCount = 0;
  let partialCount = 0;
  for (const result of warm) {
    const read = result.usage.cacheReadTokens ?? 0;
    const own = Math.max(0, Math.min(1, (read - readR1) / ownPrefixTokens));
    base.ownHits[result.id] = Math.round(own * 1000) / 1000;
    hits.push(own);
    if (own >= passLine) hitCount++;
    else if (own >= THRESHOLDS.ownHitNone) partialCount++;
  }
  base.hitRate = avg(hits) === null ? null : Math.round((avg(hits) ?? 0) * 1000) / 1000;
  const hitList = warm.map((r) => `${r.id} ${pct(base.ownHits[r.id] ?? 0)}`).join("，");
  const needForPass = input.protocol === "anthropic" ? warm.length : Math.min(2, warm.length);
  let warmStatus: "pass" | "warn" | "fail" | "skip";
  if (warm.length === 0) {
    warmStatus = "skip";
    checks.push({ id: "warm", status: "skip", title: "重复请求都没有成功", detail: "没有可用的预热请求结果。" });
  } else if (hitCount >= needForPass && hitCount > 0) {
    warmStatus = "pass";
    const single = warm.length === 1 ? "（只有一次重复请求成功，稳定性无法判断）" : "";
    checks.push({ id: "warm", status: "pass", title: "重复请求命中了你自己的内容", detail: `你的前缀约 ${round(ownPrefixTokens)} token，命中比例：${hitList}${single}。` });
  } else if (hitCount > 0 || partialCount > 0) {
    warmStatus = "warn";
    const reason =
      hitCount > 0
        ? "有的重复请求命中、有的没有。常见原因是站点在多个上游账号之间轮流转发，缓存只在同一个账号里有效。"
        : "重复请求只命中了前缀的一部分，可能是站点在前缀中间插入了会变化的内容。";
    checks.push({ id: "warm", status: "warn", title: "缓存命中不稳定", detail: `命中比例：${hitList}。${reason}` });
  } else {
    warmStatus = "fail";
    checks.push({
      id: "warm",
      status: "fail",
      title: "重复请求没有命中缓存",
      detail: `同一段前缀连续发送，命中比例：${hitList}。缓存没有透传到上游，或者站点改掉了缓存标记。`,
    });
  }

  // ---- token accounting result
  if (fixed === null || unexplained === null) {
    checks.push({ id: "injection", status: "skip", title: "无法核对输入 token", detail: "第一次请求没有返回输入 token 数。" });
  } else if (!slopeSane) {
    checks.push({
      id: "injection",
      status: "info",
      title: "输入 token 的规律和预期不符，跳过注入核对",
      detail: `按两段前缀推算，每个词约 ${base.tokensPerWord} 个 token，超出正常范围，可能是站点对输入计数做了换算。`,
    });
  } else {
    const estimatedNote = slopeEstimated ? "（对照请求失败，按每词 1 token 估算）" : "";
    if (unexplained <= THRESHOLDS.fixedTokensNormal) {
      checks.push({ id: "injection", status: "pass", title: "输入 token 和你发送的内容对得上", detail: `每次请求固定部分约 ${round(fixed)} token，按问题和协议格式推算应为 ${expectedFixedTokens} token 左右${estimatedNote}。` });
    } else if (injected === 0) {
      checks.push({ id: "injection", status: "info", title: "多出少量 token", detail: `每次请求多出约 ${round(unexplained)} token，在协议格式开销的正常范围内${estimatedNote}。` });
    } else {
      base.injectedTokens = injected;
      base.injectionDetected = true;
      if (base.injectedCachedTokens === null && readR1 > THRESHOLDS.coldReadTolerance) {
        base.injectedCachedTokens = Math.min(readR1, injected);
      }
      const cachedPart = base.injectedCachedTokens ? `，其中约 ${base.injectedCachedTokens} token 被缓存` : "";
      checks.push({
        id: "injection",
        status: "warn",
        title: "检测到注入内容",
        detail: `每次请求多出约 ${injected} token 不是你发的${cachedPart}。这些 token 也计入你的用量。站点或它的上游可能在请求里加了固定的系统提示词${estimatedNote}。`,
      });
    }
  }

  // ---- consistency of totals for the same prefix
  const totalsA = [r1, ...warm].map((r) => r.usage.totalInputTokens).filter((v): v is number => v !== null);
  if (totalsA.length >= 2) {
    const min = Math.min(...totalsA);
    const max = Math.max(...totalsA);
    const allowed = Math.max(THRESHOLDS.consistencyAbs, THRESHOLDS.consistencyRel * max);
    checks.push(
      max - min <= allowed
        ? { id: "consistency", status: "pass", title: "同一前缀的输入 token 数前后一致", detail: `${min} 到 ${max} token。` }
        : {
            id: "consistency",
            status: "warn",
            title: "同一前缀的输入 token 数前后不一致",
            detail: `同样的内容，输入从 ${min} 到 ${max} token 不等，站点的计数可能有问题。`,
          },
    );
  }

  // ---- latency (informational only)
  const coldTtft = r1.ttftMs;
  const warmTtft = avg(warm.map((r) => r.ttftMs).filter((v): v is number => v !== null));
  if (coldTtft !== null && warmTtft !== null) {
    checks.push({
      id: "latency",
      status: "info",
      title: "首字延迟",
      detail: `未命中时 ${coldTtft} ms，重复请求平均 ${round(warmTtft)} ms。真实命中通常会更快，但网络波动影响很大，这一项只作参考。`,
    });
  }

  let verdict: Verdict;
  if (warmStatus === "skip") verdict = "inconclusive";
  else if (fabricated) verdict = "fabricated";
  else if (!anyField) verdict = "no_cache";
  else if (warmStatus === "pass") verdict = "pass";
  else if (warmStatus === "warn") verdict = "unstable";
  else verdict = "no_cache";
  base.verdict = verdict;
  return base;
}
