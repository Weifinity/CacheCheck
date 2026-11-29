#!/usr/bin/env node
import { webcrypto } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { formatReport, VERDICT_TEXT } from "../core/format.ts";
import { getJson } from "../core/http.ts";
import { estimateTokens } from "../core/prompt.ts";
import { ADAPTERS, guessProtocol, joinUrl } from "../core/protocols.ts";
import { FatalCheckError, runCheck, VERSION } from "../core/runner.ts";
import type { AuthStyle, Depth, ProgressEvent, Protocol, Verdict } from "../core/types.ts";

// Node 18 has WebCrypto but not always as a global.
if (!(globalThis as { crypto?: unknown }).crypto) {
  (globalThis as { crypto?: unknown }).crypto = webcrypto;
}

const HELP = `cachecheck ${VERSION} — 检测 AI API 中转站是否真实透传提示词缓存

用法：
  CACHECHECK_API_KEY=sk-... npx cachecheck --base-url https://example.com --model claude-sonnet-4-5

参数：
  -u, --base-url <地址>    中转站地址，带不带 /v1 都可以
  -m, --model <模型>       要检测的模型名
  -p, --protocol <协议>    anthropic | responses | chat，默认按模型名自动选择
      --auth <方式>        Claude 协议的鉴权头：x-api-key（默认）或 bearer
      --deep               深度模式：前缀加长到约 3 万 token，额外比较首字延迟，费用约 4 倍
      --no-stream          不用流式请求
      --timeout <秒>       单个请求的超时时间，默认 120
      --json               在标准输出打印完整 JSON 报告（进度写到标准错误）
      --out <文件>         把 JSON 报告保存到文件
      --list-models        列出站点的模型后退出
  -y, --yes                跳过费用确认
  -h, --help               显示帮助
  -v, --version            显示版本

Key 从环境变量 CACHECHECK_API_KEY 读取；没有设置时会提示输入（输入内容不显示）。
Key 只发给你填写的站点，不会发到任何其他地方。

退出码：0 正常透传，3 不稳定，4 未透传，5 疑似伪造，6 无法判断，1 运行出错，2 参数错误。
`;

const EXIT: Record<Verdict, number> = { pass: 0, unstable: 3, no_cache: 4, fabricated: 5, inconclusive: 6 };

interface Args {
  baseUrl?: string;
  model?: string;
  protocol?: Protocol;
  auth: AuthStyle;
  depth: Depth;
  stream: boolean;
  timeoutSeconds: number;
  json: boolean;
  out?: string;
  listModels: boolean;
  yes: boolean;
}

class UsageError extends Error {}

function parseArgs(argv: string[]): Args | "help" | "version" {
  const args: Args = { auth: "x-api-key", depth: "standard", stream: true, timeoutSeconds: 120, json: false, listModels: false, yes: false };
  const value = (i: number, name: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("-")) throw new UsageError(`${name} 需要一个值`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i] ?? "";
    const [flag, inline] = raw.includes("=") ? [raw.slice(0, raw.indexOf("=")), raw.slice(raw.indexOf("=") + 1)] : [raw, undefined];
    const take = () => {
      if (inline !== undefined) return inline;
      const v = value(i, flag);
      i++;
      return v;
    };
    switch (flag) {
      case "-h":
      case "--help":
        return "help";
      case "-v":
      case "--version":
        return "version";
      case "-u":
      case "--base-url":
        args.baseUrl = take();
        break;
      case "-m":
      case "--model":
        args.model = take();
        break;
      case "-p":
      case "--protocol": {
        const p = take();
        if (p !== "anthropic" && p !== "responses" && p !== "chat") throw new UsageError("--protocol 只能是 anthropic、responses 或 chat");
        args.protocol = p;
        break;
      }
      case "--auth": {
        const a = take();
        if (a !== "x-api-key" && a !== "bearer") throw new UsageError("--auth 只能是 x-api-key 或 bearer");
        args.auth = a;
        break;
      }
      case "--deep":
        args.depth = "deep";
        break;
      case "--no-stream":
        args.stream = false;
        break;
      case "--timeout": {
        const t = Number(take());
        if (!Number.isFinite(t) || t < 5 || t > 900) throw new UsageError("--timeout 要在 5 到 900 秒之间");
        args.timeoutSeconds = t;
        break;
      }
      case "--json":
        args.json = true;
        break;
      case "--out":
        args.out = take();
        break;
      case "--list-models":
        args.listModels = true;
        break;
      case "-y":
      case "--yes":
        args.yes = true;
        break;
      default:
        throw new UsageError(`不认识的参数：${raw}`);
    }
  }
  return args;
}

function promptHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  process.stderr.write(question);
  return new Promise((resolve, reject) => {
    let value = "";
    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stderr.write("\n");
          resolve(value.trim());
          return;
        }
        if (ch === "\u0003") {
          cleanup();
          process.stderr.write("\n");
          reject(new UsageError("已取消"));
          return;
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    stdin.on("data", onData);
  });
}

function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim() === "" || /^y(es)?$/i.test(answer.trim()));
    });
  });
}

async function readKey(): Promise<string> {
  const fromEnv = process.env.CACHECHECK_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  if (!process.stdin.isTTY) throw new UsageError("请用环境变量 CACHECHECK_API_KEY 提供 Key");
  const key = await promptHidden("API Key（输入不显示）：");
  if (!key) throw new UsageError("没有输入 Key");
  return key;
}

function progressLine(event: ProgressEvent): string | null {
  switch (event.type) {
    case "start":
      return `开始检测：${ADAPTERS[event.protocol].label}，模型 ${event.model}，前缀 A ${event.words.A} 词 / B ${event.words.B} 词`;
    case "request":
      return event.attempt > 1 ? `  ${event.id} 重试第 ${event.attempt - 1} 次…` : null;
    case "result": {
      const r = event.result;
      const role = r.role === "cold" ? "冷启动" : r.role === "control" ? "对照  " : "重复  ";
      if (!r.ok) return `  ${r.id} ${role} 失败：${r.error ?? ""}`;
      const u = r.usage;
      return `  ${r.id} ${role} 总输入 ${u?.totalInputTokens ?? "-"}，缓存读取 ${u?.cacheReadTokens ?? "-"}，缓存写入 ${u?.cacheWriteTokens ?? "-"}（${r.totalMs ?? "-"} ms）`;
    }
    case "note":
      return `  · ${event.message}`;
    case "restart":
      return `  · ${event.reason}`;
  }
}

async function listModels(baseUrl: string, key: string): Promise<number> {
  const { status, json, error } = await getJson(joinUrl(baseUrl, "/v1/models"), { authorization: `Bearer ${key}`, "x-api-key": key }, 30000);
  if (error || status === null || status >= 300) {
    process.stderr.write(`获取模型列表失败：${error ?? `HTTP ${status}`}\n`);
    return 1;
  }
  const data = (json as { data?: Array<{ id?: unknown }> } | null)?.data;
  const ids = Array.isArray(data) ? data.map((m) => m.id).filter((id): id is string => typeof id === "string") : [];
  process.stdout.write(ids.sort().join("\n") + (ids.length ? "\n" : "没有返回模型\n"));
  return 0;
}

async function main(): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n\n${HELP}`);
    return 2;
  }
  if (parsed === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (parsed === "version") {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const args = parsed;
  if (!args.baseUrl || !/^https?:\/\//i.test(args.baseUrl)) {
    process.stderr.write("请用 --base-url 填写以 http:// 或 https:// 开头的站点地址\n");
    return 2;
  }
  if (!args.listModels && !args.model) {
    process.stderr.write("请用 --model 填写要检测的模型（可以先用 --list-models 查看）\n");
    return 2;
  }

  let key: string;
  try {
    key = await readKey();
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return 2;
  }
  if (args.listModels) return listModels(args.baseUrl, key);

  const model = args.model as string;
  const protocol = args.protocol ?? guessProtocol(model);
  const estimate = estimateTokens(args.depth, protocol !== "anthropic");
  process.stderr.write(
    `本次检测约发送 ${estimate.input.toLocaleString()} 输入 token（其中约 ${estimate.cacheable.toLocaleString()} 应按缓存价计费），输出不超过 ${estimate.output} token，费用按站点价格计算。\n`,
  );
  if (!args.yes && process.stdin.isTTY) {
    const go = await confirm("开始检测？[Y/n] ");
    if (!go) return 2;
  }

  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  try {
    const report = await runCheck({
      baseUrl: args.baseUrl,
      apiKey: key,
      model,
      protocol,
      auth: args.auth,
      depth: args.depth,
      stream: args.stream,
      timeoutMs: args.timeoutSeconds * 1000,
      delayMs: 1500,
      signal: controller.signal,
      onProgress: (event) => {
        const line = progressLine(event);
        if (line) process.stderr.write(line + "\n");
      },
    });
    if (args.out) writeFileSync(args.out, JSON.stringify(report, null, 2) + "\n");
    if (args.json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    else process.stdout.write(formatReport(report));
    if (args.out) process.stderr.write(`JSON 报告已保存到 ${args.out}\n`);
    if (!args.json) process.stderr.write(`${VERDICT_TEXT[report.analysis.verdict].title}\n`);
    return EXIT[report.analysis.verdict];
  } catch (err) {
    const message = err instanceof FatalCheckError ? err.message : `运行出错：${(err as Error).message}`;
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`运行出错：${(err as Error).message}\n`);
    process.exit(1);
  },
);
