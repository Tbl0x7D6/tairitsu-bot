import { describe, expect, it } from "vitest";
import type { ObsEvent, ObsRun } from "../api/contracts.js";
import {
  buildMemory,
  buildNavNodes,
  buildReplies,
  buildSteps,
  buildTonePass,
  eventSummary,
} from "./runs.js";

const base = { runId: "run-1", ts: 1000, seq: 0 };

describe("run aggregation", () => {
  it("pairs model, tool and usage events into ordered steps", () => {
    const events: ObsEvent[] = [
      {
        ...base,
        seq: 1,
        type: "llm.request",
        callIndex: 1,
        model: "m",
        messages: [],
      },
      {
        ...base,
        seq: 2,
        type: "tool.call",
        step: 1,
        toolName: "read",
        callId: "c",
        input: { path: "a" },
      },
      {
        ...base,
        seq: 3,
        type: "tool.result",
        step: 1,
        toolName: "read",
        callId: "c",
        ok: true,
        output: "ok",
        durationMs: 4,
      },
      { ...base, seq: 4, type: "llm.text", step: 1, delta: "done" },
      {
        ...base,
        seq: 5,
        type: "llm.usage",
        step: 1,
        inputTokens: 10,
        outputTokens: 2,
      },
      {
        ...base,
        seq: 6,
        type: "llm.request",
        agentPhase: "memory",
        callIndex: 1,
        model: "m",
        messages: [],
      },
      {
        ...base,
        seq: 7,
        type: "llm.text",
        agentPhase: "memory",
        step: 1,
        delta: "maintenance",
      },
    ];
    const [step, maintenance] = buildSteps(events);
    expect(step.request?.model).toBe("m");
    expect(step.tools[0]?.result).toEqual({
      ok: true,
      output: "ok",
      durationMs: 4,
    });
    expect(step.text.join("")).toBe("done");
    expect(step.usage).toEqual({ inputTokens: 10, outputTokens: 2 });
    expect(maintenance).toMatchObject({
      phase: "memory",
      step: 1,
      text: ["maintenance"],
    });
  });

  it("builds live and completed tone views plus replies and memory", () => {
    const events: ObsEvent[] = [
      {
        ...base,
        seq: 1,
        type: "tone.start",
        model: "tone",
        draft: "draft",
        temperature: 0.3,
      },
      { ...base, seq: 2, type: "tone.delta", delta: "new" },
      {
        ...base,
        seq: 3,
        type: "tone.finish",
        ok: true,
        text: "new",
        segments: ["new"],
        sent: 1,
        degraded: false,
        durationMs: 9,
      },
      { ...base, seq: 4, type: "reply.send", index: 0, text: "new", ok: true },
      {
        ...base,
        seq: 5,
        type: "memory.inject",
        senderId: 1,
        senderName: "Alice",
        sessionKey: "group:2",
        sessionItems: [
          {
            id: 1,
            ownerType: "session",
            ownerKey: "group:2",
            content: "fact",
            sourceSessionKey: "group:2",
            sourceMessageSeq: 1,
            visibilitySessionKey: "*",
            pinned: false,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        people: [],
        section: "raw",
      },
    ];
    expect(buildTonePass(events)).toMatchObject({
      live: false,
      text: "new",
      sent: 1,
    });
    expect(buildReplies(events)).toHaveLength(1);
    expect(buildMemory(events)?.senderName).toBe("Alice");
  });

  it("always exposes raw events and summarizes non-step backend events", () => {
    const events: ObsEvent[] = [
      { ...base, seq: 1, type: "sandbox", action: "exec", detail: "ls" },
      {
        ...base,
        seq: 2,
        type: "audit",
        phase: "input",
        passed: false,
        reason: "blocked",
      },
    ];
    const run: ObsRun = {
      runId: "run-1",
      startedAt: 1000,
      input: "hello",
      events,
    };
    expect(buildNavNodes(run).at(-1)?.kind).toBe("events");
    expect(eventSummary(events[0]!)).toContain("exec");
    expect(eventSummary(events[1]!)).toContain("拒绝");
    expect(
      eventSummary({
        ...base,
        type: "future.event",
        detail: "still visible",
      } as never),
    ).toContain("future.event");
  });
});
