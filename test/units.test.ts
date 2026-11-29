import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { estimateExtra, inputFactor, PROFILES } from "../src/core/cost.ts";
import { redact, SseParser } from "../src/core/http.ts";
import { buildPlan, roughTokens } from "../src/core/prompt.ts";
import { ADAPTERS, guessProtocol, joinUrl } from "../src/core/protocols.ts";
import { randomWords, WORDS } from "../src/core/words.ts";

describe("prompt plan", () => {
  it("builds fresh prefixes of the planned length every time", () => {
    const one = buildPlan("standard", false);
    const two = buildPlan("standard", false);
    assert.equal(one.prefixA.split(" ").length, 8000);
    assert.equal(one.prefixB.split(" ").length, 2000);
    assert.notEqual(one.prefixA, two.prefixA);
    assert.notEqual(one.prefixA.slice(0, 200), one.prefixB.slice(0, 200));
    assert.deepEqual(one.requests.map((r) => r.id), ["R1", "R2", "R3", "R4"]);
    assert.equal(new Set(one.requests.map((r) => r.question)).size, 4, "each request asks a different question");
  });

  it("adds a third warm request for OpenAI protocols", () => {
    assert.deepEqual(buildPlan("standard", true).requests.map((r) => r.id), ["R1", "R2", "R3", "R4", "R5"]);
  });

  it("draws only from the single-token word list", () => {
    const set = new Set(WORDS);
    for (const word of randomWords(2000)) assert.ok(set.has(word));
    assert.equal(set.size, WORDS.length, "word list has no duplicates");
  });

  it("counts words and punctuation", () => {
    assert.equal(roughTokens("Reply with OK."), 4);
  });
});

describe("protocol helpers", () => {
  it("joins base URLs with or without /v1", () => {
    assert.equal(joinUrl("https://x.com", "/v1/messages"), "https://x.com/v1/messages");
    assert.equal(joinUrl("https://x.com/v1/", "/v1/chat/completions"), "https://x.com/v1/chat/completions");
    assert.equal(joinUrl("https://x.com/api/v1", "/v1/responses"), "https://x.com/api/v1/responses");
  });

  it("guesses the protocol from the model name", () => {
    assert.equal(guessProtocol("claude-sonnet-4-5"), "anthropic");
    assert.equal(guessProtocol("gpt-5.1-codex"), "responses");
    assert.equal(guessProtocol("deepseek-chat"), "chat");
  });

  it("reads Anthropic usage across stream events with the largest value", () => {
    const usage = ADAPTERS.anthropic.usageFromEvents([
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } } } },
      { event: "message_delta", data: { type: "message_delta", usage: { input_tokens: 30, cache_read_input_tokens: 8000, output_tokens: 3 } } },
    ]);
    assert.equal(usage?.usage.totalInputTokens, 8030);
    assert.equal(usage?.usage.cacheReadTokens, 8000);
  });

  it("converts Anthropic-style chat usage to an inclusive total", () => {
    const usage = ADAPTERS.chat.usageFromJson({ usage: { prompt_tokens: 30, prompt_tokens_details: { cached_tokens: 8000 } } });
    assert.equal(usage?.usage.totalInputTokens, 8030);
    assert.ok(usage?.note);
  });

  it("reads DeepSeek cache hit fields", () => {
    const usage = ADAPTERS.chat.usageFromJson({ usage: { prompt_tokens: 9000, prompt_cache_hit_tokens: 8960, prompt_cache_miss_tokens: 40 } });
    assert.equal(usage?.usage.cacheReadTokens, 8960);
    assert.equal(usage?.usage.totalInputTokens, 9000);
  });
});

describe("http helpers", () => {
  it("parses SSE split at arbitrary byte boundaries", () => {
    const text = 'event: a\ndata: {"x":1}\n\r\ndata: {"y":\ndata: 2}\n\ndata: [DONE]\n\n';
    const parser = new SseParser();
    const events = [];
    for (const ch of text) events.push(...parser.push(ch));
    events.push(...parser.finish());
    assert.deepEqual(events, [
      { event: "a", data: { x: 1 } },
      { event: null, data: { y: 2 } },
      { event: null, data: "[DONE]" },
    ]);
  });

  it("redacts the key from error text", () => {
    assert.equal(redact("invalid key sk-abc123 used", "sk-abc123"), "invalid key *** used");
  });
});

describe("cost model", () => {
  it("prices full pass-through below one third of no caching for Claude Code", () => {
    const profile = PROFILES["claude-code"];
    assert.ok(inputFactor(profile, 1) < 0.33);
    assert.equal(inputFactor(profile, 0), 1);
  });

  it("estimates the extra spend of a relay without caching", () => {
    const estimate = estimateExtra(100, 0, PROFILES["claude-code"]);
    assert.ok(estimate.ratio > 2.5 && estimate.ratio < 3);
    assert.ok(estimate.extraPerMonth > 60 && estimate.extraPerMonth < 66);
    assert.equal(estimateExtra(100, 1, PROFILES["claude-code"]).extraPerMonth, 0);
  });
});
