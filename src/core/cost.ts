// A rough model of how much prompt caching saves for a typical workload, used
// for the "how much more do I pay per month" estimate. Every parameter is shown
// to the user and can be changed; the defaults are typical values, not facts
// about any particular user.
export interface CostProfile {
  id: string;
  label: string;
  // Share of input tokens that are cache reads when caching works.
  cacheReadShare: number;
  // Share of input tokens written to cache when caching works.
  cacheWriteShare: number;
  // Price of a cache read / write relative to normal input.
  readMultiplier: number;
  writeMultiplier: number;
  // Share of all tokens that are output, and output price relative to input.
  outputTokenShare: number;
  outputMultiplier: number;
}

export const PROFILES: Record<"claude-code" | "codex", CostProfile> = {
  "claude-code": {
    id: "claude-code",
    label: "Claude Code",
    cacheReadShare: 0.79,
    cacheWriteShare: 0.05,
    readMultiplier: 0.1,
    writeMultiplier: 1.25,
    outputTokenShare: 0.02,
    outputMultiplier: 5,
  },
  codex: {
    id: "codex",
    label: "Codex",
    cacheReadShare: 0.8,
    cacheWriteShare: 0,
    readMultiplier: 0.1,
    writeMultiplier: 1,
    outputTokenShare: 0.03,
    outputMultiplier: 8,
  },
};

// inputFactor is the average price of one input token relative to the normal
// input price when the given share of cacheable reads actually hits.
export function inputFactor(profile: CostProfile, hitRate: number): number {
  const h = Math.max(0, Math.min(1, hitRate));
  const r = profile.cacheReadShare;
  const w = profile.cacheWriteShare;
  const reads = r * (h * profile.readMultiplier + (1 - h));
  const writes = w * (h > 0 ? profile.writeMultiplier : 1);
  return reads + writes + (1 - r - w);
}

export interface CostEstimate {
  // Spend with this relay's measured hit rate relative to full pass-through.
  ratio: number;
  extraPerMonth: number;
  extraShare: number;
}

// estimateExtra answers: "I spend `monthlySpend` here today; with full cache
// pass-through the same usage would cost how much less?"
export function estimateExtra(monthlySpend: number, hitRate: number, profile: CostProfile): CostEstimate {
  const o = profile.outputTokenShare;
  const current = (1 - o) * inputFactor(profile, hitRate) + o * profile.outputMultiplier;
  const ideal = (1 - o) * inputFactor(profile, 1) + o * profile.outputMultiplier;
  const ratio = current / ideal;
  const extraShare = 1 - ideal / current;
  return {
    ratio: Math.round(ratio * 100) / 100,
    extraPerMonth: Math.round(monthlySpend * extraShare * 100) / 100,
    extraShare: Math.round(extraShare * 1000) / 1000,
  };
}
