import type { AiPluginOptions } from "@fraqjs/plugin-ai";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.js";

const ai = { providers: {} } as unknown as AiPluginOptions;

describe("OneBot v11 transport configuration", () => {
  it("defaults to a local OneBot v11 WebSocket implementation", () => {
    const config = resolveConfig({ ai });
    expect(config.onebot).toEqual({
      wsUrl: "ws://127.0.0.1:3001/",
      timeoutMs: 15_000,
      connectTimeoutMs: 15_000,
      groupInfoTtlMs: 600_000,
      reconnect: { initialDelayMs: 1_000, maxDelayMs: 30_000 },
    });
    expect("baseUrl" in config).toBe(false);
  });

  it("merges partial overrides and trims the access token", () => {
    const config = resolveConfig({
      ai,
      onebot: {
        wsUrl: "wss://bot.example:6700/event",
        accessToken: "  token  ",
        timeoutMs: 5_000,
        connectTimeoutMs: 3_000,
        reconnect: { maxDelayMs: 5_000 },
      },
    });
    expect(config.onebot).toMatchObject({
      wsUrl: "wss://bot.example:6700/event",
      accessToken: "token",
      timeoutMs: 5_000,
      connectTimeoutMs: 3_000,
      reconnect: { initialDelayMs: 1_000, maxDelayMs: 5_000 },
    });
  });

  it("treats a blank access token as unset", () => {
    expect(
      resolveConfig({ ai, onebot: { accessToken: "   " } }).onebot.accessToken,
    ).toBeUndefined();
  });

  it("rejects the legacy Milky baseUrl/accessToken pair", () => {
    expect(() =>
      resolveConfig({ ai, baseUrl: "http://localhost:3000" }),
    ).toThrow(/baseUrl\/accessToken 已迁移/);
    expect(() => resolveConfig({ ai, accessToken: "t" })).toThrow(
      /baseUrl\/accessToken 已迁移/,
    );
  });

  it("rejects the removed onebot.httpUrl field", () => {
    expect(() =>
      resolveConfig({ ai, onebot: { httpUrl: "http://127.0.0.1:3000" } }),
    ).toThrow(/onebot.httpUrl 已移除/);
  });

  it("validates URL schemes, timeouts and reconnect bounds", () => {
    expect(() =>
      resolveConfig({ ai, onebot: { wsUrl: "http://127.0.0.1:3001/" } }),
    ).toThrow(/onebot.wsUrl/);
    expect(() => resolveConfig({ ai, onebot: { timeoutMs: 0 } })).toThrow(
      /onebot.timeoutMs/,
    );
    expect(() =>
      resolveConfig({ ai, onebot: { connectTimeoutMs: 0 } }),
    ).toThrow(/onebot.connectTimeoutMs/);
    expect(() => resolveConfig({ ai, onebot: { groupInfoTtlMs: -1 } })).toThrow(
      /onebot.groupInfoTtlMs/,
    );
    expect(() =>
      resolveConfig({
        ai,
        onebot: { reconnect: { initialDelayMs: 10_000, maxDelayMs: 1_000 } },
      }),
    ).toThrow(/onebot.reconnect.maxDelayMs/);
  });
});
