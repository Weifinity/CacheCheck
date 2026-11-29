export interface SseEvent {
  event: string | null;
  data: unknown;
}

export interface HttpOutcome {
  status: number | null;
  json: unknown;
  text: string | null;
  events: SseEvent[] | null;
  ttftMs: number | null;
  totalMs: number;
  errorKind: "network" | "timeout" | "aborted" | "parse" | null;
  error: string | null;
}

export interface PostOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  // Called on each streamed event; returning true marks the first content
  // token (time to first token is measured from request start).
  isContentEvent?: (event: SseEvent) => boolean;
}

// redact removes the API key (and its Bearer form) from text that may be shown
// to the user or saved in a report. Some relays echo the key in error bodies.
export function redact(text: string, secret: string): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join("***");
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function parseData(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "[DONE]") return trimmed;
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

// SseParser turns a byte stream of server-sent events into events.
export class SseParser {
  private buffer = "";
  private eventName: string | null = null;
  private dataLines: string[] = [];

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const out: SseEvent[] = [];
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const event = this.line(line);
      if (event) out.push(event);
    }
    return out;
  }

  finish(): SseEvent[] {
    const out: SseEvent[] = [];
    if (this.buffer.length > 0) {
      const event = this.line(this.buffer);
      if (event) out.push(event);
      this.buffer = "";
    }
    const last = this.line("");
    if (last) out.push(last);
    return out;
  }

  private line(line: string): SseEvent | null {
    if (line === "") {
      if (this.dataLines.length === 0) {
        this.eventName = null;
        return null;
      }
      const event = { event: this.eventName, data: parseData(this.dataLines.join("\n")) };
      this.eventName = null;
      this.dataLines = [];
      return event;
    }
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : "";
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.eventName = value;
    else if (field === "data") this.dataLines.push(value);
    return null;
  }
}

// postJson sends one request. Streaming responses are read to the end; a relay
// that ignores `stream: true` and answers with JSON is handled too.
export async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  options: PostOptions,
): Promise<HttpOutcome> {
  const started = now();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const finish = (partial: Partial<HttpOutcome>): HttpOutcome => ({
    status: null,
    json: null,
    text: null,
    events: null,
    ttftMs: null,
    totalMs: Math.round(now() - started),
    errorKind: null,
    error: null,
    ...partial,
  });

  const failure = (err: unknown, status: number | null): HttpOutcome => {
    if (options.signal?.aborted) return finish({ status, errorKind: "aborted", error: "已取消" });
    if (timedOut) return finish({ status, errorKind: "timeout", error: `请求超过 ${Math.round(options.timeoutMs / 1000)} 秒没有完成` });
    const message = err instanceof Error ? err.message : String(err);
    return finish({ status, errorKind: "network", error: message });
  };

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    return failure(err, null);
  }

  try {
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream") && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      const events: SseEvent[] = [];
      let ttftMs: number | null = null;
      const take = (batch: SseEvent[]) => {
        for (const event of batch) {
          events.push(event);
          if (ttftMs === null && options.isContentEvent?.(event)) {
            ttftMs = Math.round(now() - started);
          }
        }
      };
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        take(parser.push(decoder.decode(value, { stream: true })));
      }
      take(parser.push(decoder.decode()));
      take(parser.finish());
      return finish({ status: response.status, events, ttftMs });
    }
    const text = await response.text();
    const totalMs = Math.round(now() - started);
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return finish({ status: response.status, json, text, totalMs, ttftMs: null });
  } catch (err) {
    return failure(err, response.status);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export async function getJson(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number | null; json: unknown; error: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    const text = await response.text();
    try {
      return { status: response.status, json: text ? JSON.parse(text) : null, error: null };
    } catch {
      return { status: response.status, json: null, error: "返回的不是 JSON" };
    }
  } catch (err) {
    return { status: null, json: null, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}
