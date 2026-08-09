/**
 * Observability event taxonomy.
 *
 * Design: business code just calls `emit(event)`; every event carries `runId` (one message processing) + monotonic `seq` + `ts`,
 * Frontend/storage aggregates by runId into a "run tree"; no need to thread context through layers.
 */

export type Scene = "group" | "friend" | "temp";

import type { InjectedPersonMemory, MemoryItem } from "../memory/types.js";
import type { AgentPhase } from "../agent/phase.js";

/** Serialized request message part (mirrors wire-level AI SDK model content, JSON-safe). */
export type PromptPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
  | {
      type: "tool-result";
      toolCallId: string;
      toolName: string;
      output: unknown;
    }
  | { type: "file"; mediaType: string; filename?: string }
  | { type: "unknown"; raw: unknown };

export interface SerializedPromptMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | PromptPart[];
}

interface Base {
  runId: string;
  ts: number;
  seq: number;
  agentPhase?: AgentPhase;
}

export type ObsEvent =
  | (Base & {
      type: "run.start";
      scene: Scene;
      peerId: number;
      senderId: number;
      userName: string;
      input: string;
      /** The user text assembled by app for the agent (mergeMessages output), primary evidence for context debugging. */
      prompt?: string;
    })
  | (Base & {
      type: "run.finish";
      ok: boolean;
      durationMs: number;
      reply?: string;
      steps?: number;
      usage?: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
        noCacheTokens?: number;
        promptCacheHitTokens?: number;
        promptCacheMissTokens?: number;
      };
    })
  | (Base & { type: "run.error"; message: string; stack?: string })
  | (Base & { type: "agent.step"; step: number; finishReason?: string })
  | (Base & { type: "llm.reasoning"; step: number; delta: string })
  | (Base & { type: "llm.text"; step: number; delta: string })
  | (Base & {
      type: "llm.usage";
      step: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      noCacheTokens?: number;
    })
  | (Base & {
      /** Actual request sent to the model per step (wire-level prompt), captured in model middleware. */
      type: "llm.request";
      step?: number;
      callIndex: number;
      provider?: string;
      model: string;
      messages: SerializedPromptMessage[];
    })
  | (Base & {
      type: "tool.call";
      step: number;
      toolName: string;
      callId: string;
      input: unknown;
    })
  | (Base & {
      type: "tool.result";
      step: number;
      toolName: string;
      callId: string;
      ok: boolean;
      output: unknown;
      durationMs: number;
    })
  | (Base & {
      type: "tool.denied";
      toolName: string;
      reason: string;
    })
  | (Base & {
      type: "sandbox";
      action: "ensure" | "exec" | "detach" | "destroy";
      detail?: string;
    })
  | (Base & { type: "memory"; userId: string; detail: string })
  | (Base & {
      /** Session memory followed by recent-window person memory. */
      type: "memory.inject";
      senderId: number;
      senderName: string;
      section: string;
      sessionKey?: string;
      sessionItems: MemoryItem[];
      people: InjectedPersonMemory[];
    })
  | (Base & { type: "memory.maintenance.start" })
  | (Base & {
      type: "memory.maintenance.finish";
      ok: boolean;
      steps: number;
      changedItems: number;
      inputTokens: number;
      outputTokens: number;
      promptCacheHitTokens?: number;
      promptCacheMissTokens?: number;
      cacheHitRatio?: number;
      durationMs: number;
      error?: string;
    })
  | (Base & {
      type: "audit";
      phase: "input" | "output";
      passed: boolean;
      reason: string;
      model?: string;
      durationMs?: number;
      usage?: { inputTokens: number; outputTokens: number };
      error?: string;
    })
  | (Base & {
      /** Milky nudge sent to the user who triggered this run. */
      type: "interaction.nudge";
      scene: "group" | "friend";
      targetId: number;
      ok: boolean;
      durationMs: number;
      error?: string;
    })
  | (Base & { type: "reply"; scene: Scene; peerId: number; text: string })
  | (Base & {
      /** Tone pass start: take main agent draft, ready to rewrite+segment with fast model. */
      type: "tone.start";
      model: string;
      draft: string;
      temperature: number;
    })
  | (Base & { type: "tone.delta"; delta: string })
  | (Base & {
      /** Tone pass end (includes segment count and sent count); degraded=true means fell back to raw draft. */
      type: "tone.finish";
      ok: boolean;
      text: string;
      segments: string[];
      sent: number;
      degraded: boolean;
      usage?: { inputTokens: number; outputTokens: number };
      durationMs: number;
    })
  | (Base & {
      /** Each message actually sent to QQ (emitted per-segment after tone pass; index from 0). */
      type: "reply.send";
      index: number;
      text: string;
      ok: boolean;
      durationMs?: number;
    })
  | (Base & {
      /** Forward send result (emitted when group long-text goes through forward mode). */
      type: "reply.forward";
      /** Number of sub-messages within the forward. */
      segments: number;
      /** Forward card title. */
      title: string;
      /** Total character count after merge. */
      totalChars: number;
      ok: boolean;
      durationMs?: number;
    })
  | (Base & {
      /** Run deleted (frontend/manual cleanup). Broadcast + memory sync only, not persisted —
       *  Deleted run files have been unlinked; loadDir naturally won't load them after restart,
       *  so this event doesn't need replay. */
      type: "run.delete";
    });

export type ObsEventInput = DistributiveOmit<ObsEvent, "ts" | "seq">;

// Distributively Omit on the union type (preserving discriminant)
type DistributiveOmit<T, K extends keyof never> = T extends unknown
  ? Omit<T, K>
  : never;

/** Aggregated view of a run. */
export interface ObsRun {
  runId: string;
  startedAt: number;
  endedAt?: number;
  scene?: Scene;
  peerId?: number;
  senderId?: number;
  userName?: string;
  input?: string;
  /** User text assembled by app for agent (run.start.prompt). */
  prompt?: string;
  reply?: string;
  ok?: boolean;
  events: ObsEvent[];
}
