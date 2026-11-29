import { estimateExtra, PROFILES } from "./cost.ts";
import { ADAPTERS } from "./protocols.ts";
import type { CheckStatus, Report, Verdict } from "./types.ts";

export const VERDICT_TEXT: Record<Verdict, { title: string; summary: string }> = {
  pass: { title: "缓存正常透传", summary: "重复发送的内容命中了缓存，缓存数字也经得起对照检查。" },
  unstable: { title: "缓存不稳定", summary: "有时命中、有时不命中，实际省下的钱会打折扣。" },
  no_cache: { title: "未透传缓存", summary: "重复发送的内容没有命中缓存，每次都可能按全价计费。" },
  fabricated: { title: "缓存数字疑似伪造", summary: "从没发过的内容也显示命中缓存，返回的缓存数字不可信。" },
  inconclusive: { title: "无法判断", summary: "请求没有全部成功，结果不足以下结论。" },
};

const STATUS_MARK: Record<CheckStatus, string> = {
  pass: "[通过]",
  warn: "[注意]",
  fail: "[异常]",
  info: "[参考]",
  skip: "[跳过]",
};

function n(value: number | null | undefined): string {
  return value === null || value === undefined ? "-" : String(value);
}

export function formatReport(report: Report): string {
  const a = report.analysis;
  const verdict = VERDICT_TEXT[a.verdict];
  const lines: string[] = [];
  lines.push("");
  lines.push(`结论：${verdict.title}${a.injectionDetected ? `（另外检测到注入内容，约 ${a.injectedTokens} token / 次）` : ""}`);
  lines.push(`      ${verdict.summary}`);
  if (a.hitRate !== null) lines.push(`命中率（只算你自己的内容）：${Math.round(a.hitRate * 100)}%`);
  lines.push(`站点：${report.target.host}　协议：${ADAPTERS[report.target.protocol].label}　模型：${report.target.model}`);
  lines.push("");
  lines.push("检查项：");
  for (const check of a.checks) {
    lines.push(`  ${STATUS_MARK[check.status]} ${check.title}`);
    lines.push(`         ${check.detail}`);
  }
  lines.push("");
  lines.push("请求明细（token）：");
  lines.push("  请求  用途      前缀      总输入    缓存读取  缓存写入  输出  首字ms  状态");
  for (const r of report.requests) {
    const role = r.role === "cold" ? "冷启动" : r.role === "control" ? "对照" : "重复";
    const u = r.usage;
    lines.push(
      `  ${r.id.padEnd(4)}  ${role.padEnd(6)}  ${`${r.prefix}/${r.prefixWords}词`.padEnd(9)}  ${n(u?.totalInputTokens).padStart(7)}  ${n(u?.cacheReadTokens).padStart(8)}  ${n(u?.cacheWriteTokens).padStart(8)}  ${n(u?.outputTokens).padStart(4)}  ${n(r.ttftMs).padStart(6)}  ${r.ok ? "成功" : `失败：${r.error ?? ""}`}`,
    );
    for (const note of r.notes) lines.push(`        · ${note}`);
  }
  if (a.hitRate !== null && a.verdict !== "fabricated" && a.verdict !== "inconclusive") {
    const profile = report.target.protocol === "anthropic" ? PROFILES["claude-code"] : PROFILES.codex;
    const estimate = estimateExtra(100, a.hitRate, profile);
    lines.push("");
    if (estimate.extraShare > 0.005) {
      lines.push(
        `费用估算：按 ${profile.label} 的典型用量，同样的使用量在缓存完整透传的站点只要现在的 ${Math.round((1 - estimate.extraShare) * 100)}%，即每花 100 元约多花 ${estimate.extraPerMonth.toFixed(0)} 元。`,
      );
    } else {
      lines.push(`费用估算：按 ${profile.label} 的典型用量，缓存带来的折扣基本都拿到了。`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

// shareSummary is the short text users can paste into a forum post.
export function shareSummary(report: Report, hideHost: boolean): string {
  const a = report.analysis;
  const parts = [
    `CacheCheck 检测结果：${VERDICT_TEXT[a.verdict].title}`,
    `站点：${hideHost ? "（已隐藏）" : report.target.host}`,
    `模型：${report.target.model}（${ADAPTERS[report.target.protocol].label}）`,
  ];
  if (a.hitRate !== null) parts.push(`命中率：${Math.round(a.hitRate * 100)}%`);
  if (a.injectionDetected) parts.push(`注入内容：约 ${a.injectedTokens} token / 次`);
  parts.push(`检测时间：${report.finishedAt.slice(0, 16).replace("T", " ")} UTC`);
  return parts.join("\n");
}
