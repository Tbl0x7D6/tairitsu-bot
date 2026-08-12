import { describe, expect, it } from "vitest";
import { getEnabledIds, resolveConfig, type AppConfig } from "../src/config.js";
import { createFixedModel, createTestConfig } from "./fixtures.js";

function baseConfig(): AppConfig {
  return createTestConfig(createFixedModel());
}

describe("runtime config validation", () => {
  const invalidCases: Array<{
    name: string;
    path: string;
    change: (base: AppConfig) => AppConfig;
  }> = [
    {
      name: "agent step limit",
      path: "agent.maxSteps",
      change: (base) => ({ ...base, agent: { maxSteps: 0 } }),
    },
    {
      name: "tone separator",
      path: "tone.separator",
      change: (base) => ({
        ...base,
        tone: { ...base.tone, separator: "" },
      }),
    },
    {
      name: "tone output limit",
      path: "tone.maxOutputTokens",
      change: (base) => ({
        ...base,
        tone: { ...base.tone, maxOutputTokens: 0 },
      }),
    },
    {
      name: "tone segment limit",
      path: "tone.maxSegments",
      change: (base) => ({
        ...base,
        tone: { ...base.tone, maxSegments: 0 },
      }),
    },
    {
      name: "tone segment delay",
      path: "tone.minSegmentGapMs",
      change: (base) => ({
        ...base,
        tone: { ...base.tone, minSegmentGapMs: -1 },
      }),
    },
    {
      name: "tone forward threshold",
      path: "tone.forwardThreshold",
      change: (base) => ({
        ...base,
        tone: { ...base.tone, forwardThreshold: -1 },
      }),
    },
    {
      name: "session history limit",
      path: "session.historyMax",
      change: (base) => ({
        ...base,
        session: { ...base.session, historyMax: 0 },
      }),
    },
    {
      name: "session message limit",
      path: "session.maxMessages",
      change: (base) => ({
        ...base,
        session: { ...base.session, maxMessages: 0 },
      }),
    },
    {
      name: "sandbox network mode",
      path: "sandbox.networkMode",
      change: (base) => ({
        ...base,
        sandbox: {
          ...base.sandbox,
          networkMode: "invalid" as AppConfig["sandbox"]["networkMode"],
        },
      }),
    },
    {
      name: "sandbox memory limit",
      path: "sandbox.resources.memoryMb",
      change: (base) => ({
        ...base,
        sandbox: {
          ...base.sandbox,
          resources: { ...base.sandbox.resources!, memoryMb: -1 },
        },
      }),
    },
    {
      name: "sandbox cpu limit",
      path: "sandbox.resources.cpus",
      change: (base) => ({
        ...base,
        sandbox: {
          ...base.sandbox,
          resources: { ...base.sandbox.resources!, cpus: -1 },
        },
      }),
    },
    {
      name: "sandbox process limit",
      path: "sandbox.resources.pidsLimit",
      change: (base) => ({
        ...base,
        sandbox: {
          ...base.sandbox,
          resources: { ...base.sandbox.resources!, pidsLimit: 0 },
        },
      }),
    },
    {
      name: "observability port",
      path: "obs.port",
      change: (base) => ({
        ...base,
        obs: { ...base.obs, port: 65_536 },
      }),
    },
    {
      name: "observability TTL",
      path: "obs.ttlDays",
      change: (base) => ({
        ...base,
        obs: { ...base.obs, ttlDays: 0 },
      }),
    },
  ];

  it.each(invalidCases)("rejects invalid $name", ({ path, change }) => {
    expect(() => resolveConfig(change(baseConfig()))).toThrow(path);
  });

  it.each(["nope", "001", "0", "-1", "1.5", "9007199254740992"])(
    "rejects non-canonical session ID %s",
    (id) => {
      const base = baseConfig();
      expect(() =>
        resolveConfig({
          ...base,
          sessions: { [id]: { enabled: true } },
        }),
      ).toThrow("canonical positive safe integer ID");
    },
  );

  it("distinguishes no allowlist from an explicitly empty allowlist", () => {
    expect(getEnabledIds(baseConfig())).toBeNull();

    const disabled = resolveConfig({
      ...baseConfig(),
      sessions: { "20001": { enabled: false } },
    });
    expect(getEnabledIds(disabled)).toEqual(new Set());

    const enabled = resolveConfig({
      ...baseConfig(),
      sessions: {
        "20001": { enabled: true },
        "30001": { enabled: false },
      },
    });
    expect(getEnabledIds(enabled)).toEqual(new Set([20_001]));
  });
});
