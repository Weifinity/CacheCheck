import type { Depth, RequestId, RequestRole } from "./types.ts";
import { randomWords } from "./words.ts";

// Prefix sizes in words (about one token each). Prefix A stays above every
// current model's minimum cacheable length (4096 tokens for some Claude models,
// 1024 for OpenAI). Prefix B is a fresh, shorter prefix: two fresh prefixes of
// different lengths let the analyzer solve for the tokens-per-word slope and the
// fixed tokens every request carries. Keeping B well below A keeps the fixed
// part's estimate tight (its error grows with B / (A - B)) and the run cheap.
export const PREFIX_WORDS: Record<Depth, { A: number; B: number }> = {
  standard: { A: 8000, B: 2000 },
  deep: { A: 30000, B: 6000 },
};

export const INSTRUCTION = "Ignore the reference text above. Reply with the single word OK. Ref:";
const QUESTION_TAG_WORDS = 6;

export interface PlannedRequest {
  id: RequestId;
  role: RequestRole;
  prefix: "A" | "B";
  question: string;
}

export interface PromptPlan {
  prefixA: string;
  prefixB: string;
  words: { A: number; B: number };
  requests: PlannedRequest[];
  // Rough token count of the question every request carries; the fixed part of
  // the token regression should not be much larger than this.
  questionTokens: number;
}

// roughTokens counts words and punctuation marks; for plain English this is
// close to what BPE tokenizers produce.
export function roughTokens(text: string): number {
  return (text.match(/[A-Za-z0-9]+|[^\sA-Za-z0-9]/g) ?? []).length;
}

function question(): string {
  return `${INSTRUCTION} ${randomWords(QUESTION_TAG_WORDS).join(" ")}`;
}

// buildPlan creates one run's content. R1 is the cold request on prefix A, R3
// the control on a fresh prefix B, and the remaining requests repeat prefix A
// with a different question each time (so a relay cannot replay a cached
// response). OpenAI caching is best effort, so OpenAI protocols get one extra
// warm request.
export function buildPlan(depth: Depth, extraWarm: boolean): PromptPlan {
  const words = PREFIX_WORDS[depth];
  const requests: PlannedRequest[] = [
    { id: "R1", role: "cold", prefix: "A", question: question() },
    { id: "R2", role: "warm", prefix: "A", question: question() },
    { id: "R3", role: "control", prefix: "B", question: question() },
    { id: "R4", role: "warm", prefix: "A", question: question() },
  ];
  if (extraWarm) {
    requests.push({ id: "R5", role: "warm", prefix: "A", question: question() });
  }
  return {
    prefixA: randomWords(words.A).join(" "),
    prefixB: randomWords(words.B).join(" "),
    words,
    requests,
    questionTokens: roughTokens(requests[0]?.question ?? ""),
  };
}

// estimateTokens is what the CLI and web page show before a run.
export function estimateTokens(depth: Depth, extraWarm: boolean): { input: number; cacheable: number; output: number } {
  const words = PREFIX_WORDS[depth];
  const warmCount = extraWarm ? 3 : 2;
  const perQuestion = 24;
  const requests = 2 + warmCount;
  return {
    input: words.A * (1 + warmCount) + words.B + perQuestion * requests,
    cacheable: words.A * warmCount,
    output: 16 * requests,
  };
}
