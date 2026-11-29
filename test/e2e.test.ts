// End-to-end runs of the detector against the local relay simulator, one per
// relay behaviour and protocol.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FatalCheckError, runCheck } from "../src/core/runner.ts";
import type { Protocol, Report } from "../src/core/types.ts";
import { startRelay, type RelayOptions } from "./sim/relay.ts";

const KEY = "sk-sim-0123456789abcdef";
const MODELS: Record<Protocol, string> = { anthropic: "claude-sim", responses: "gpt-sim", chat: "chat-sim" };

async function check(protocol: Protocol, relay: RelayOptions, stream = true): Promise<{ report: Report; bodies: string[] }> {
  const sim = await startRelay({ apiKey: KEY, ...relay });
  try {
    const report = await runCheck({
      baseUrl: protocol === "anthropic" ? sim.url : `${sim.url}/v1`,
      apiKey: KEY,
      model: MODELS[protocol],
      protocol,
      auth: "x-api-key",
      depth: "standard",
      stream,
      timeoutMs: 20000,
      delayMs: 0,
    });
    return { report, bodies: sim.received.map((r) => JSON.stringify(r.body)) };
  } finally {
    await sim.close();
  }
}

for (const protocol of ["anthropic", "responses", "chat"] as const) {
  describe(`${protocol} protocol`, () => {
    it("honest relay passes", async () => {
      const { report, bodies } = await check(protocol, { mode: "honest" });
      assert.equal(report.analysis.verdict, "pass");
      // OpenAI caches in 128-token steps, so 7,936 of 8,000 tokens is a full hit.
      assert.ok((report.analysis.hitRate ?? 0) >= 0.99, `hit rate ${report.analysis.hitRate}`);
      assert.equal(report.analysis.injectionDetected, false);
      for (const body of bodies) assert.ok(!body.includes(KEY), "the key must never appear in a request body");
    });

    it("honest relay passes without streaming", async () => {
      const { report } = await check(protocol, { mode: "honest" }, false);
      assert.equal(report.analysis.verdict, "pass");
      assert.equal(report.settings.stream, false);
    });

    it("relay that never caches is flagged", async () => {
      const { report } = await check(protocol, { mode: "strip" });
      assert.equal(report.analysis.verdict, "no_cache");
      assert.equal(report.analysis.hitRate, 0);
    });

    it("relay without cache fields is flagged", async () => {
      const { report } = await check(protocol, { mode: "nofields" });
      assert.equal(report.analysis.verdict, "no_cache");
      assert.equal(report.analysis.checks.find((c) => c.id === "fields")?.status, "fail");
    });

    it("fabricated cache numbers are caught", async () => {
      const { report } = await check(protocol, { mode: "fabricate" });
      assert.equal(report.analysis.verdict, "fabricated");
      assert.equal(report.analysis.checks.find((c) => c.id === "cold")?.status, "fail");
    });

    it("injected system prompt is measured and not counted as own hits", async () => {
      const { report } = await check(protocol, { mode: "inject", injectWords: 600 });
      assert.equal(report.analysis.verdict, "pass");
      assert.equal(report.analysis.injectionDetected, true);
      const injected = report.analysis.injectedTokens ?? 0;
      assert.ok(injected > 550 && injected < 800, `injected tokens ${injected}`);
      assert.ok((report.analysis.hitRate ?? 0) >= 0.99);
    });

    it("rotating upstream accounts shows as unstable", async () => {
      const { report } = await check(protocol, { mode: "rotate", accounts: protocol === "anthropic" ? 2 : 4 });
      assert.equal(report.analysis.verdict, "unstable");
    });
  });
}

describe("injected prompt that is itself cached", () => {
  it("is explained as injection on Anthropic, not as fabrication", async () => {
    const { report } = await check("anthropic", { mode: "inject", injectWords: 3000 });
    assert.equal(report.analysis.verdict, "pass");
    assert.equal(report.analysis.checks.find((c) => c.id === "cold")?.status, "warn");
    assert.ok((report.analysis.injectedCachedTokens ?? 0) > 2900);
  });

  it("is explained as injection on OpenAI when it reaches the 1024-token cache minimum", async () => {
    const { report } = await check("chat", { mode: "inject", injectWords: 1500 });
    assert.equal(report.analysis.verdict, "pass");
    assert.equal(report.analysis.injectionDetected, true);
    assert.equal(report.analysis.checks.find((c) => c.id === "cold")?.status, "warn");
  });
});

describe("request shape fallbacks", () => {
  it("drops prompt_cache_key when the relay rejects it", async () => {
    const { report } = await check("responses", { mode: "honest", rejectPromptCacheKey: true });
    assert.equal(report.analysis.verdict, "pass");
    assert.equal(report.settings.compat.sendPromptCacheKey, false);
    assert.ok(report.requests[0]?.notes.some((n) => n.includes("prompt_cache_key")));
  });

  it("switches to max_completion_tokens when required", async () => {
    const { report } = await check("chat", { mode: "honest", requireMaxCompletionTokens: true });
    assert.equal(report.analysis.verdict, "pass");
    assert.equal(report.settings.compat.maxTokensParam, "max_completion_tokens");
  });

  for (const protocol of ["anthropic", "responses", "chat"] as const) {
    it(`restarts without streaming when the ${protocol} stream has no usage`, async () => {
      const { report } = await check(protocol, { mode: "honest", streamWithoutUsage: true });
      assert.equal(report.analysis.verdict, "pass");
      assert.equal(report.settings.stream, false);
    });
  }

  it("stops with a clear error on a wrong key", async () => {
    const sim = await startRelay({ mode: "honest", apiKey: "the-right-key" });
    try {
      await assert.rejects(
        runCheck({ baseUrl: sim.url, apiKey: "wrong-key", model: "claude-sim", protocol: "anthropic", auth: "x-api-key", depth: "standard", stream: true, timeoutMs: 5000, delayMs: 0 }),
        (err: unknown) => err instanceof FatalCheckError && err.httpStatus === 401 && !err.message.includes("wrong-key"),
      );
    } finally {
      await sim.close();
    }
  });
});
