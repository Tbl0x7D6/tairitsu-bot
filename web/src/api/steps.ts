import type { MemoryFact, ObsEvent } from "../types.js";

export interface ToolEntry {
  callId: string;
  toolName: string;
  input?: unknown;
  result?: { ok: boolean; output: unknown; durationMs: number };
}

export interface Step {
  step: number;
  /** 真正发给模型的请求（wire 层 messages）——上下文 debug 的核心。 */
  request?: {
    callIndex: number;
    model: string;
    provider?: string;
    messages: import("../types.js").SerializedPromptMessage[];
  };
  reasoning: string[];
  text: string[];
  tools: ToolEntry[];
  usage?: { inputTokens: number; outputTokens: number };
  finishReason?: string;
}

/** 把扁平事件按 step 归并成一棵「步进树」。 */
export function buildSteps(events: ObsEvent[]): Step[] {
  const byStep = new Map<number, Step>();
  const toolsByCall = new Map<string, ToolEntry>();

  const stepOf = (n: number): Step => {
    let s = byStep.get(n);
    if (!s) {
      s = { step: n, reasoning: [], text: [], tools: [] };
      byStep.set(n, s);
    }
    return s;
  };

  for (const e of events) {
    switch (e.type) {
      case "agent.step": {
        const s = stepOf(e.step);
        if (e.finishReason) s.finishReason = e.finishReason;
        break;
      }
      case "llm.request": {
        // callIndex 与 ToolLoopAgent 的 step 同序。
        stepOf(e.callIndex).request = {
          callIndex: e.callIndex,
          model: e.model,
          provider: e.provider,
          messages: e.messages,
        };
        break;
      }
      case "llm.reasoning":
        stepOf(e.step).reasoning.push(e.delta);
        break;
      case "llm.text":
        stepOf(e.step).text.push(e.delta);
        break;
      case "llm.usage":
        stepOf(e.step).usage = {
          inputTokens: e.inputTokens,
          outputTokens: e.outputTokens,
        };
        break;
      case "tool.call": {
        const t: ToolEntry = {
          callId: e.callId,
          toolName: e.toolName,
          input: e.input,
        };
        toolsByCall.set(e.callId, t);
        stepOf(e.step).tools.push(t);
        break;
      }
      case "tool.result": {
        const t = toolsByCall.get(e.callId);
        if (t) {
          t.result = {
            ok: e.ok,
            output: e.output,
            durationMs: e.durationMs,
          };
        } else {
          stepOf(e.step).tools.push({
            callId: e.callId,
            toolName: e.toolName,
            result: { ok: e.ok, output: e.output, durationMs: e.durationMs },
          });
        }
        break;
      }
      default:
        break;
    }
  }

  return [...byStep.values()].sort((a, b) => a.step - b.step);
}

export function totalUsage(steps: Step[]): {
  inputTokens: number;
  outputTokens: number;
} {
  return steps.reduce(
    (acc, s) => ({
      inputTokens: acc.inputTokens + (s.usage?.inputTokens ?? 0),
      outputTokens: acc.outputTokens + (s.usage?.outputTokens ?? 0),
    }),
    { inputTokens: 0, outputTokens: 0 },
  );
}

/** 语气润色聚合视图：draft（主 agent 草稿）→ text/segments（润色后分条）。 */
export interface TonePassView {
  model?: string;
  temperature?: number;
  draft?: string;
  ok?: boolean;
  text?: string;
  segments: string[];
  sent: number;
  degraded?: boolean;
  usage?: { inputTokens: number; outputTokens: number };
  durationMs?: number;
  /** 已开始未结束：text 是从 tone.delta 实时拼接的预览。 */
  live: boolean;
}

/** 每条实际发出的 QQ 消息。 */
export interface ReplySendView {
  index: number;
  text: string;
  ok: boolean;
  durationMs?: number;
}

/** 本次 run 注入 system prompt 的记忆段。 */
export interface MemoryInjectView {
  senderName: string;
  facts: MemoryFact[];
  observations: { ts: number; summary: string }[];
  section: string;
  groupFacts?: MemoryFact[];
  groupObservations?: { ts: number; summary: string }[];
}

export function buildTonePass(events: ObsEvent[]): TonePassView | null {
  let view: TonePassView | null = null;
  let liveText = "";
  for (const e of events) {
    if (e.type === "tone.start") {
      view = {
        model: e.model,
        temperature: e.temperature,
        draft: e.draft,
        segments: [],
        sent: 0,
        live: true,
      };
      liveText = "";
    } else if (e.type === "tone.delta" && view?.live) {
      liveText += e.delta;
    } else if (e.type === "tone.finish" && view) {
      view.ok = e.ok;
      view.text = e.text;
      view.segments = e.segments;
      view.sent = e.sent;
      view.degraded = e.degraded;
      view.usage = e.usage;
      view.durationMs = e.durationMs;
      view.live = false;
    }
  }
  if (view && view.live) view.text = liveText;
  return view;
}

export function buildReplies(events: ObsEvent[]): ReplySendView[] {
  return events
    .filter(
      (e): e is Extract<ObsEvent, { type: "reply.send" }> =>
        e.type === "reply.send",
    )
    .map((e) => ({
      index: e.index,
      text: e.text,
      ok: e.ok,
      durationMs: e.durationMs,
    }))
    .sort((a, b) => a.index - b.index);
}

export interface ReplyForwardView {
  segments: number;
  title: string;
  totalChars: number;
  ok: boolean;
  durationMs?: number;
}

/** 取最后的 reply.forward 事件（一次 run 至多发一次 forward，失败回退后会补 reply.send）。 */
export function buildForward(events: ObsEvent[]): ReplyForwardView | null {
  const e = events.find(
    (e): e is Extract<ObsEvent, { type: "reply.forward" }> =>
      e.type === "reply.forward",
  );
  if (!e) return null;
  return {
    segments: e.segments,
    title: e.title,
    totalChars: e.totalChars,
    ok: e.ok,
    durationMs: e.durationMs,
  };
}

export function buildMemory(events: ObsEvent[]): MemoryInjectView | null {
  const e = events.find(
    (e): e is Extract<ObsEvent, { type: "memory.inject" }> =>
      e.type === "memory.inject",
  );
  if (!e) return null;
  return {
    senderName: e.senderName,
    facts: e.facts,
    observations: e.observations,
    section: e.section,
    groupFacts: e.groupFacts,
    groupObservations: e.groupObservations,
  };
}
