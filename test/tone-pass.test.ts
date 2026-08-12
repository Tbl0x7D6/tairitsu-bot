import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { runTonePassAndSend } from "../src/agent/tone-pass.js";
import { resolveConfig } from "../src/config.js";
import { Obs } from "../src/obs/index.js";
import { createFixedModel } from "./fixtures.js";

describe("tone pass delivery", () => {
  it("reports a failed first send instead of silently succeeding", async () => {
    const model = textModel("polished reply");
    const config = resolveConfig({
      sessions: {},
      ai: {
        providers: { test: { models: { main: createFixedModel() } } },
        aliases: { agent: "test/main", tone: "test/main" },
      },
    });
    const reply = vi.fn().mockRejectedValue(new Error("QQ unavailable"));

    const result = await runTonePassAndSend({
      model,
      draft: "raw draft",
      system: "rewrite",
      config: { ...config.tone, minSegmentGapMs: 0 },
      session: { reply },
      obs: new Obs(),
      runId: "tone-send-failure",
      quote: true,
    });

    expect(result).toMatchObject({ ok: false, sent: 0, degraded: true });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("reports partial segmented delivery without retrying already-sent text", async () => {
    const model = textModel("first\n\nsecond\n\nthird");
    const config = resolveConfig({
      sessions: {},
      ai: {
        providers: { test: { models: { main: createFixedModel() } } },
        aliases: { agent: "test/main", tone: "test/main" },
      },
    });
    const reply = vi
      .fn()
      .mockResolvedValueOnce({ messageSeq: 1 })
      .mockRejectedValueOnce(new Error("rate limited"));

    const result = await runTonePassAndSend({
      model,
      draft: "raw draft",
      system: "rewrite",
      config: {
        ...config.tone,
        maxSegments: 3,
        minSegmentGapMs: 0,
      },
      session: { reply },
      obs: new Obs(),
      runId: "tone-partial-failure",
      quote: true,
    });

    expect(result).toMatchObject({ ok: false, sent: 1, degraded: true });
    expect(result.segments).toEqual(["first"]);
    expect(reply).toHaveBeenCalledTimes(2);
  });
});

function textModel(text: string): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "text-1" },
          { type: "text-delta", id: "text-1", delta: text },
          { type: "text-end", id: "text-1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 1,
                noCache: 1,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          },
        ],
        initialDelayInMs: null,
        chunkDelayInMs: null,
      }),
    }),
  });
}
