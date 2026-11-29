// A local relay simulator for end-to-end tests. It speaks the three protocols
// CacheCheck uses and models prompt caching the way the upstream APIs document
// it: Anthropic caches up to a cache_control breakpoint; OpenAI caches prompts
// of 1024+ tokens automatically in 128-token steps. Modes reproduce relay
// behaviours seen in the wild. It is a test fixture, not a reference
// implementation; real calibration against the official APIs is separate.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { roughTokens } from "../../src/core/prompt.ts";

export type RelayMode =
  | "honest" // caches like the official upstream
  | "strip" // never caches, reports zero cache tokens
  | "nofields" // never caches and omits cache fields entirely
  | "fabricate" // reports 90% of every prompt as a cache read
  | "inject" // honest, but prepends a fixed system prompt (already cached upstream)
  | "rotate"; // honest, but spreads requests over several upstream accounts

export interface RelayOptions {
  mode: RelayMode;
  injectWords?: number;
  accounts?: number;
  // Stream responses without usage (some relays drop it).
  streamWithoutUsage?: boolean;
  // Reject request parameters the way some upstreams do.
  rejectPromptCacheKey?: boolean;
  requireMaxCompletionTokens?: boolean;
  apiKey?: string;
  // Answer browser CORS preflights (default true). false reproduces relays a
  // browser cannot call directly.
  cors?: boolean;
}

export interface SimRelay {
  url: string;
  received: Array<{ path: string; headers: Record<string, string | string[] | undefined>; body: unknown }>;
  close(): Promise<void>;
}

const OVERHEAD = { anthropic: 8, responses: 10, chat: 7 } as const;

type Json = Record<string, unknown>;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "object" && part && "text" in part ? String((part as Json).text ?? "") : "")).join("");
  }
  return "";
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function injectedText(words: number): string {
  const base = "You are a helpful assistant operated by this relay. Follow the relay policy carefully.".split(" ");
  const out: string[] = [];
  for (let i = 0; i < words; i++) out.push(base[i % base.length] ?? "policy");
  return out.join(" ");
}

export async function startRelay(options: RelayOptions): Promise<SimRelay> {
  const accounts = Math.max(1, options.mode === "rotate" ? options.accounts ?? 4 : 1);
  const caches: Array<Set<string>> = Array.from({ length: accounts }, () => new Set<string>());
  const injection = options.mode === "inject" ? injectedText(options.injectWords ?? 600) : "";
  const injectionTokens = injection ? roughTokens(injection) : 0;
  // The injected prompt is shared by every user of the relay, so the upstream
  // already holds it in cache before this test starts.
  if (injection) for (const cache of caches) cache.add(hash(injection));
  let counter = 0;
  const received: SimRelay["received"] = [];

  const cors = options.cors !== false;
  const corsHeaders: Record<string, string> = cors ? { "access-control-allow-origin": "*" } : {};

  const server = createServer((req, res) => {
    if (req.method === "OPTIONS") {
      if (!cors) {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(204, {
        ...corsHeaders,
        "access-control-allow-headers": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
      });
      return res.end();
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body: Json = {};
      try {
        body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json) : {};
      } catch {
        return send(res, 400, { error: { message: "invalid json" } });
      }
      received.push({ path: req.url ?? "", headers: req.headers, body });
      handle(req, res, body);
    });
  });

  function send(res: ServerResponse, status: number, json: unknown) {
    res.writeHead(status, { "content-type": "application/json", ...corsHeaders });
    res.end(JSON.stringify(json));
  }

  function sse(res: ServerResponse, events: Array<{ event?: string; data: unknown }>) {
    res.writeHead(200, { "content-type": "text/event-stream", ...corsHeaders });
    for (const e of events) {
      if (e.event) res.write(`event: ${e.event}\n`);
      res.write(`data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`);
    }
    res.end();
  }

  function authorized(req: IncomingMessage): boolean {
    if (!options.apiKey) return true;
    const bearer = req.headers.authorization === `Bearer ${options.apiKey}`;
    return bearer || req.headers["x-api-key"] === options.apiKey;
  }

  // cacheLookup applies the mode to one prompt prefix and returns the cache
  // tokens to report.
  function cacheLookup(prefixKeyText: string, prefixTokens: number, openai: boolean, cacheable: boolean) {
    const account = caches[counter++ % accounts] ?? caches[0]!;
    const fullKey = hash(prefixKeyText);
    const stepped = (t: number) => (t >= 1024 ? Math.floor(t / 128) * 128 : 0);
    if (options.mode === "strip" || options.mode === "nofields" || !cacheable) return { read: 0, write: 0 };
    if (account.has(fullKey)) return { read: openai ? stepped(prefixTokens) : prefixTokens, write: 0 };
    account.add(fullKey);
    // A miss on the full prefix may still hit the shared injected prompt.
    if (injection && account.has(hash(injection))) {
      const read = openai ? stepped(injectionTokens) : injectionTokens;
      return { read, write: openai ? 0 : prefixTokens - injectionTokens };
    }
    return { read: 0, write: openai ? 0 : prefixTokens };
  }

  function handle(req: IncomingMessage, res: ServerResponse, body: Json) {
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (req.method === "GET" && path === "/v1/models") {
      return send(res, 200, { object: "list", data: [{ id: "claude-sim" }, { id: "gpt-sim" }, { id: "chat-sim" }] });
    }
    if (!authorized(req)) return send(res, 401, { error: { message: "invalid api key" } });
    const stream = body.stream === true;
    const model = String(body.model ?? "");

    if (path === "/v1/messages") {
      const system = body.system;
      const blocks = Array.isArray(system) ? (system as Json[]) : [{ type: "text", text: String(system ?? "") }];
      const prefix = injection + (injection ? " " : "") + blocks.map((b) => String(b.text ?? "")).join("");
      const cacheable = blocks.some((b) => b.cache_control !== undefined);
      const prefixTokens = roughTokens(prefix);
      const messages = Array.isArray(body.messages) ? (body.messages as Json[]) : [];
      const rest = roughTokens(messages.map((m) => textOf(m.content)).join(" ")) + OVERHEAD.anthropic;
      const total = prefixTokens + rest;
      let { read, write } = cacheLookup(prefix, prefixTokens, false, cacheable);
      if (options.mode === "fabricate") {
        read = Math.round(total * 0.9);
        write = 0;
      }
      const usage: Json = { input_tokens: total - read - write, output_tokens: 2 };
      if (options.mode !== "nofields") {
        usage.cache_read_input_tokens = read;
        usage.cache_creation_input_tokens = write;
      }
      if (!stream) {
        return send(res, 200, { id: "msg_sim", type: "message", role: "assistant", model, content: [{ type: "text", text: "OK" }], usage });
      }
      const startUsage = options.streamWithoutUsage ? undefined : { ...usage, output_tokens: 1 };
      return sse(res, [
        { event: "message_start", data: { type: "message_start", message: { id: "msg_sim", type: "message", role: "assistant", model, content: [], ...(startUsage ? { usage: startUsage } : {}) } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, ...(options.streamWithoutUsage ? {} : { usage: { output_tokens: 2 } }) } },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
    }

    if (path === "/v1/responses" || path === "/v1/chat/completions") {
      const isChat = path === "/v1/chat/completions";
      if (options.rejectPromptCacheKey && body.prompt_cache_key !== undefined) {
        return send(res, 400, { error: { message: "Unknown parameter: 'prompt_cache_key'." } });
      }
      if (isChat && options.requireMaxCompletionTokens && body.max_tokens !== undefined) {
        return send(res, 400, { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } });
      }
      const items = (isChat ? body.messages : body.input) as Json[] | undefined;
      const list = Array.isArray(items) ? items : [];
      const first = list[0];
      const prefix = injection + (injection ? " " : "") + textOf(first?.content);
      const prefixTokens = roughTokens(prefix);
      const rest = roughTokens(list.slice(1).map((m) => textOf(m.content)).join(" ")) + (isChat ? OVERHEAD.chat : OVERHEAD.responses);
      const total = prefixTokens + rest;
      let { read } = cacheLookup(prefix, prefixTokens, true, true);
      if (options.mode === "fabricate") read = Math.round(total * 0.9);
      const details = options.mode === "nofields" ? undefined : { cached_tokens: read };
      const usage: Json = isChat
        ? { prompt_tokens: total, completion_tokens: 2, total_tokens: total + 2, ...(details ? { prompt_tokens_details: details } : {}) }
        : { input_tokens: total, output_tokens: 2, total_tokens: total + 2, ...(details ? { input_tokens_details: details } : {}) };
      if (!stream) {
        return send(
          res,
          200,
          isChat
            ? { id: "chatcmpl-sim", object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage }
            : { id: "resp_sim", object: "response", status: "completed", model, output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }], usage },
        );
      }
      if (isChat) {
        const includeUsage = !options.streamWithoutUsage && (body.stream_options as Json | undefined)?.include_usage === true;
        return sse(res, [
          { data: { id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant" } }] } },
          { data: { id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "OK" } }] } },
          { data: { id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] } },
          ...(includeUsage ? [{ data: { id: "c", object: "chat.completion.chunk", choices: [], usage } }] : []),
          { data: "[DONE]" },
        ]);
      }
      const response = { id: "resp_sim", object: "response", status: "completed", model, ...(options.streamWithoutUsage ? {} : { usage }) };
      return sse(res, [
        { event: "response.created", data: { type: "response.created", response: { id: "resp_sim", status: "in_progress" } } },
        { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "OK" } },
        { event: "response.completed", data: { type: "response.completed", response } },
      ]);
    }
    send(res, 404, { error: { message: `no route ${path}` } });
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
