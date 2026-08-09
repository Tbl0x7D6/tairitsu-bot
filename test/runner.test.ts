import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { runAgent, type AgentLike } from "../src/agent/runner.js";
import { Obs } from "../src/obs/index.js";

describe("agent continuation runner", () => {
  it("retains response messages and exposes DeepSeek cache accounting", async () => {
    const responseMessages: ModelMessage[] = [
      { role: "assistant", content: "draft" },
    ];
    const agent: AgentLike = {
      stream: async () => ({
        fullStream: (async function* () {})(),
        responseMessages: Promise.resolve(responseMessages),
        usage: Promise.resolve({
          inputTokens: 120,
          outputTokens: 4,
          inputTokenDetails: { cacheReadTokens: 100, noCacheTokens: 20 },
        }),
        providerMetadata: Promise.resolve({
          deepseek: {
            promptCacheHitTokens: 100,
            promptCacheMissTokens: 20,
          },
        }),
      }),
    };

    const result = await runAgent(
      agent,
      { messages: [{ role: "user", content: "input" }] },
      new Obs(),
      "cache-test",
      { captureResponseMessages: true, discardTextOutput: true },
    );

    expect(result.reply).toBe("");
    expect(result.responseMessages).toEqual(responseMessages);
    expect(result.usage).toEqual({
      inputTokens: 120,
      outputTokens: 4,
      cacheReadTokens: 100,
      noCacheTokens: 20,
      promptCacheHitTokens: 100,
      promptCacheMissTokens: 20,
    });
  });
});
