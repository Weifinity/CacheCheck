import { estimateExtra, PROFILES } from "../src/core/cost.ts";
import { shareSummary, VERDICT_TEXT } from "../src/core/format.ts";
import { getJson } from "../src/core/http.ts";
import { estimateTokens } from "../src/core/prompt.ts";
import { ADAPTERS, guessProtocol, hostOf, joinUrl } from "../src/core/protocols.ts";
import { FatalCheckError, runCheck } from "../src/core/runner.ts";
import type { AuthStyle, Depth, ProgressEvent, Protocol, Report, RequestId, RequestResult } from "../src/core/types.ts";

// The npm package name the command-line fallback tells users to run.
const CLI_PACKAGE = "cachecheck";

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id}`);
  return node as T;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const form = $<HTMLFormElement>("form");
const baseUrlInput = $<HTMLInputElement>("base-url");
const keyInput = $<HTMLInputElement>("api-key");
const modelInput = $<HTMLInputElement>("model");
const protocolSelect = $<HTMLSelectElement>("protocol");
const depthSelect = $<HTMLSelectElement>("depth");
const authSelect = $<HTMLSelectElement>("auth");
const streamInput = $<HTMLInputElement>("stream");
const startButton = $<HTMLButtonElement>("start");
const cancelButton = $<HTMLButtonElement>("cancel");
const formError = $("form-error");

let controller: AbortController | null = null;
let lastReport: Report | null = null;

function resolvedProtocol(): Protocol {
  const choice = protocolSelect.value;
  if (choice === "anthropic" || choice === "responses" || choice === "chat") return choice;
  return guessProtocol(modelInput.value.trim());
}

function updateEstimate(): void {
  const protocol = resolvedProtocol();
  const estimate = estimateTokens(depthSelect.value as Depth, protocol !== "anthropic");
  $("estimate").textContent = `本次检测约发送 ${estimate.input.toLocaleString()} 输入 token（其中约 ${estimate.cacheable.toLocaleString()} 应按缓存价计费），输出不超过 ${estimate.output} token，按站点价格扣费。`;
  $("protocol-hint").textContent = protocolSelect.value === "auto" ? `将使用：${ADAPTERS[protocol].label}` : "";
}

function showError(message: string | null): void {
  formError.hidden = !message;
  formError.textContent = message ?? "";
}

function setRunning(running: boolean): void {
  startButton.disabled = running;
  startButton.textContent = running ? "检测中…" : "开始检测";
  cancelButton.hidden = !running;
  for (const input of [baseUrlInput, keyInput, modelInput, protocolSelect, depthSelect, authSelect, streamInput]) input.disabled = running;
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function showCli(reason: string): void {
  const parts = [`CACHECHECK_API_KEY=你的Key npx ${CLI_PACKAGE}`, `--base-url ${shellQuote(baseUrlInput.value.trim())}`, `--model ${shellQuote(modelInput.value.trim())}`];
  if (protocolSelect.value !== "auto") parts.push(`--protocol ${protocolSelect.value}`);
  if (depthSelect.value === "deep") parts.push("--deep");
  $("cli-reason").textContent = reason;
  $("cli-command").textContent = parts.join(" \\\n  ");
  $("cli-card").hidden = false;
}

// ------------------------------------------------------------ progress table

const ROLE_TEXT = { cold: "冷启动", warm: "重复", control: "对照" } as const;
const rows = new Map<RequestId, HTMLTableRowElement>();

function resetRows(ids: RequestId[]): void {
  const body = $("request-rows");
  body.replaceChildren();
  rows.clear();
  for (const id of ids) {
    const tr = el("tr");
    const role = id === "R1" ? "cold" : id === "R3" ? "control" : "warm";
    for (const text of [id, ROLE_TEXT[role], "-", "-", "-", "-", "等待"]) tr.append(el("td", undefined, text));
    body.append(tr);
    rows.set(id, tr);
  }
}

function setCell(id: RequestId, index: number, text: string, className?: string): void {
  const cell = rows.get(id)?.children[index] as HTMLElement | undefined;
  if (!cell) return;
  cell.textContent = text;
  if (className !== undefined) cell.className = className;
}

function fmt(value: number | null | undefined): string {
  return value === null || value === undefined ? "-" : value.toLocaleString();
}

function fillRow(result: RequestResult): void {
  const u = result.usage;
  setCell(result.id, 2, fmt(u?.totalInputTokens));
  setCell(result.id, 3, fmt(u?.cacheReadTokens));
  setCell(result.id, 4, fmt(u?.cacheWriteTokens));
  setCell(result.id, 5, result.totalMs === null ? "-" : `${result.totalMs} ms`);
  setCell(result.id, 6, result.ok ? "成功" : `失败：${result.error ?? ""}`, result.ok ? "status-ok" : "status-fail");
}

function addNote(message: string): void {
  $("run-notes").append(el("li", undefined, message));
}

function onProgress(event: ProgressEvent): void {
  switch (event.type) {
    case "start":
      resetRows(event.requests);
      $("progress-note").textContent = `${ADAPTERS[event.protocol].label}，模型 ${event.model}，前缀 A 约 ${event.words.A.toLocaleString()} 词、B 约 ${event.words.B.toLocaleString()} 词。`;
      break;
    case "request":
      setCell(event.id, 6, event.attempt > 1 ? `重试第 ${event.attempt - 1} 次…` : "发送中…", "status-sending");
      break;
    case "result":
      fillRow(event.result);
      for (const note of event.result.notes) addNote(`${event.result.id}：${note}`);
      break;
    case "note":
    case "restart":
      addNote("message" in event ? event.message : event.reason);
      break;
  }
}

// ------------------------------------------------------------ result

const STATUS_TEXT = { pass: "通过", warn: "注意", fail: "异常", info: "参考", skip: "跳过" } as const;

function renderCost(): void {
  const report = lastReport;
  const box = $("cost-box");
  const hitRate = report?.analysis.hitRate;
  if (!report || hitRate === null || hitRate === undefined || report.analysis.verdict === "fabricated" || report.analysis.verdict === "inconclusive") {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const spend = Math.max(0, Number($<HTMLInputElement>("spend").value) || 0);
  const profileId = $<HTMLSelectElement>("profile").value === "codex" ? "codex" : "claude-code";
  const estimate = estimateExtra(spend, hitRate, PROFILES[profileId]);
  $("cost-result").textContent =
    estimate.extraShare > 0.005
      ? `缓存完整透传的话，同样的用量每月约少花 ${estimate.extraPerMonth.toFixed(0)}（现在多付了约 ${Math.round(estimate.extraShare * 100)}%）。`
      : "缓存带来的折扣基本都拿到了。";
}

function renderResult(report: Report): void {
  lastReport = report;
  const a = report.analysis;
  const verdict = VERDICT_TEXT[a.verdict];
  $("verdict").className = `verdict ${a.verdict}`;
  $("verdict-title").textContent = verdict.title;
  $("verdict-summary").textContent = verdict.summary;
  const badge = $("injection-badge");
  badge.hidden = !a.injectionDetected;
  badge.textContent = a.injectionDetected ? `检测到注入内容：每次请求多出约 ${a.injectedTokens} token 不是你发的` : "";
  $("hit-rate").textContent = a.hitRate === null ? "-" : `${Math.round(a.hitRate * 100)}%`;

  const list = $("checks");
  list.replaceChildren();
  for (const check of a.checks) {
    const li = el("li");
    li.append(el("span", `tag ${check.status}`, STATUS_TEXT[check.status]));
    const body = el("div");
    body.append(el("b", undefined, check.title), el("p", undefined, check.detail));
    li.append(body);
    list.append(li);
  }
  $<HTMLSelectElement>("profile").value = report.target.protocol === "anthropic" ? "claude-code" : "codex";
  renderCost();
  $("copy-status").textContent = "";
  $("result-card").hidden = false;
  $("result-card").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ------------------------------------------------------------ actions

async function start(): Promise<void> {
  showError(null);
  $("cli-card").hidden = true;
  $("result-card").hidden = true;
  const baseUrl = baseUrlInput.value.trim();
  const apiKey = keyInput.value.trim();
  const model = modelInput.value.trim();
  if (!/^https?:\/\/[^\s/]+/i.test(baseUrl)) return showError("请填写以 http:// 或 https:// 开头的站点地址");
  if (!apiKey) return showError("请填写 API Key");
  if (!model) return showError("请填写要检测的模型");

  const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(baseUrl);
  if (location.protocol === "https:" && /^http:\/\//i.test(baseUrl) && !local) {
    showCli("这个站点用的是 http 地址，浏览器不允许 https 页面访问 http 接口。请改用命令行版，结论完全一样：");
    return;
  }

  $("run-notes").replaceChildren();
  $("progress-card").hidden = false;
  setRunning(true);
  controller = new AbortController();
  try {
    const report = await runCheck({
      baseUrl,
      apiKey,
      model,
      protocol: resolvedProtocol(),
      auth: authSelect.value as AuthStyle,
      depth: depthSelect.value as Depth,
      stream: streamInput.checked,
      timeoutMs: 120000,
      delayMs: 1500,
      signal: controller.signal,
      onProgress,
    });
    const first = report.requests[0];
    if (first && !first.ok && first.errorKind === "network") {
      showCli("浏览器连不上这个站点：多半是站点没有允许浏览器跨域调用，也可能是地址填错或网络不通。请改用命令行版，结论完全一样：");
      return;
    }
    renderResult(report);
  } catch (err) {
    if (controller?.signal.aborted) showError("已取消");
    else showError(err instanceof FatalCheckError ? err.message : `检测出错：${(err as Error).message}`);
  } finally {
    controller = null;
    setRunning(false);
  }
}

async function fetchModels(): Promise<void> {
  const hint = $("models-hint");
  const baseUrl = baseUrlInput.value.trim();
  const apiKey = keyInput.value.trim();
  if (!baseUrl || !apiKey) {
    hint.textContent = "先填写站点地址和 Key";
    return;
  }
  hint.textContent = "正在获取…";
  const { status, json, error } = await getJson(joinUrl(baseUrl, "/v1/models"), { authorization: `Bearer ${apiKey}` }, 20000);
  if (error || status === null || status >= 300) {
    hint.textContent = status ? `获取失败（HTTP ${status}），可以直接手动填写` : "获取失败（可能是站点不允许跨域），可以直接手动填写";
    return;
  }
  const data = (json as { data?: Array<{ id?: unknown }> } | null)?.data;
  const ids = Array.isArray(data) ? data.map((m) => m.id).filter((id): id is string => typeof id === "string").sort() : [];
  const list = $("model-list");
  list.replaceChildren(...ids.map((id) => Object.assign(el("option"), { value: id })));
  hint.textContent = ids.length ? `找到 ${ids.length} 个模型，点输入框选择` : "站点没有返回模型列表，可以直接手动填写";
}

function download(): void {
  if (!lastReport) return;
  const blob = new Blob([JSON.stringify(lastReport, null, 2)], { type: "application/json" });
  const a = el("a");
  a.href = URL.createObjectURL(blob);
  a.download = `cachecheck-${hostOf(lastReport.target.host).replace(/[^A-Za-z0-9.-]/g, "_")}-${lastReport.finishedAt.slice(0, 10)}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// copyLegacy works on plain-http pages, where navigator.clipboard is missing.
function copyLegacy(text: string): boolean {
  const area = el("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

async function copy(text: string, status: HTMLElement): Promise<void> {
  let ok = false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = false;
    }
  }
  if (!ok) ok = copyLegacy(text);
  status.textContent = ok ? "已复制" : "复制失败，请手动选择文字复制";
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  void start();
});
cancelButton.addEventListener("click", () => controller?.abort());
$("fetch-models").addEventListener("click", () => void fetchModels());
for (const node of [modelInput, protocolSelect, depthSelect]) node.addEventListener("input", updateEstimate);
$("spend").addEventListener("input", renderCost);
$("profile").addEventListener("change", renderCost);
$("download").addEventListener("click", download);
$("copy-summary").addEventListener("click", () => {
  if (lastReport) void copy(shareSummary(lastReport, $<HTMLInputElement>("hide-host").checked), $("copy-status"));
});
$("copy-cli").addEventListener("click", () => void copy($("cli-command").textContent ?? "", $("cli-copy-status")));
updateEstimate();
