import type {
  MemoryItem,
  ObsEvent,
  ObsRun,
  SerializedPromptMessage,
} from "../api/contracts.js";

export interface ToolEntry {
  callId: string;
  toolName: string;
  input?: unknown;
  result?: { ok: boolean; output: unknown; durationMs: number };
}

export interface Step {
  phase: "normal" | "memory";
  step: number;
  request?: {
    callIndex: number;
    model: string;
    provider?: string;
    messages: SerializedPromptMessage[];
  };
  reasoning: string[];
  text: string[];
  tools: ToolEntry[];
  usage?: { inputTokens: number; outputTokens: number };
  finishReason?: string;
}

export type NavNode =
  | { key: "context"; kind: "context"; label: string; hint: string }
  | { key: string; kind: "step"; label: string; hint: string; step: Step }
  | { key: "tone"; kind: "tone"; label: string; hint: string }
  | { key: "reply"; kind: "reply"; label: string; hint: string }
  | { key: "events"; kind: "events"; label: string; hint: string };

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
  live: boolean;
}

export interface ReplySendView {
  index: number;
  text: string;
  ok: boolean;
  durationMs?: number;
}

export interface ReplyForwardView {
  segments: number;
  title: string;
  totalChars: number;
  ok: boolean;
  durationMs?: number;
}

export interface MemoryInjectView {
  senderName: string;
  sessionKey?: string;
  sessionItems: MemoryItem[];
  people: Extract<ObsEvent, { type: "memory.inject" }>["people"];
  section: string;
}

export function buildSteps(events: ObsEvent[]): Step[] {
  const byStep = new Map<string, Step>();
  const toolsByCall = new Map<string, ToolEntry>();
  const stepOf = (number: number, phase: "normal" | "memory" = "normal") => {
    const key = `${phase}:${number}`;
    let step = byStep.get(key);
    if (!step) {
      step = { phase, step: number, reasoning: [], text: [], tools: [] };
      byStep.set(key, step);
    }
    return step;
  };

  for (const event of events) {
    switch (event.type) {
      case "agent.step":
        if (event.finishReason)
          stepOf(event.step, event.agentPhase).finishReason =
            event.finishReason;
        else stepOf(event.step, event.agentPhase);
        break;
      case "llm.request":
        stepOf(event.step ?? event.callIndex, event.agentPhase).request = {
          callIndex: event.callIndex,
          model: event.model,
          provider: event.provider,
          messages: event.messages,
        };
        break;
      case "llm.reasoning":
        stepOf(event.step, event.agentPhase).reasoning.push(event.delta);
        break;
      case "llm.text":
        stepOf(event.step, event.agentPhase).text.push(event.delta);
        break;
      case "llm.usage":
        stepOf(event.step, event.agentPhase).usage = {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
        };
        break;
      case "tool.call": {
        const tool = {
          callId: event.callId,
          toolName: event.toolName,
          input: event.input,
        };
        toolsByCall.set(
          `${event.agentPhase ?? "normal"}:${event.callId}`,
          tool,
        );
        stepOf(event.step, event.agentPhase).tools.push(tool);
        break;
      }
      case "tool.result": {
        const result = {
          ok: event.ok,
          output: event.output,
          durationMs: event.durationMs,
        };
        const tool = toolsByCall.get(
          `${event.agentPhase ?? "normal"}:${event.callId}`,
        );
        if (tool) tool.result = result;
        else {
          stepOf(event.step, event.agentPhase).tools.push({
            callId: event.callId,
            toolName: event.toolName,
            result,
          });
        }
        break;
      }
      default:
        break;
    }
  }
  return [...byStep.values()];
}

export function buildNavNodes(run: ObsRun): NavNode[] {
  const trigger = compact(run.input, 40) || "（无触发文本）";
  const nodes: NavNode[] = [
    { key: "context", kind: "context", label: "初始上下文", hint: trigger },
  ];
  for (const step of buildSteps(run.events)) {
    const hints: string[] = [];
    if (step.tools.length)
      hints.push(
        `${step.tools.length} 工具（${step.tools.map((x) => x.toolName).join("、")}）`,
      );
    const text = compact(step.text.join(""), 30);
    if (text) hints.push(text);
    if (step.usage)
      hints.push(`${step.usage.inputTokens}/${step.usage.outputTokens} tokens`);
    nodes.push({
      key: `step:${step.phase}:${step.step}`,
      kind: "step",
      label: `${step.phase === "memory" ? "记忆整理" : "回答"} Step ${step.step}`,
      hint: hints.join(" · ") || step.finishReason || "",
      step,
    });
  }
  if (run.events.some((event) => event.type.startsWith("tone."))) {
    nodes.push({ key: "tone", kind: "tone", label: "语气润色", hint: "" });
  }
  if (
    run.reply != null ||
    run.events.some(
      (event) =>
        event.type === "reply.send" ||
        event.type === "reply.forward" ||
        event.type === "reply",
    )
  ) {
    nodes.push({ key: "reply", kind: "reply", label: "最终回复", hint: "" });
  }
  nodes.push({
    key: "events",
    kind: "events",
    label: "原始事件",
    hint: `${run.events.length} 条`,
  });
  return nodes;
}

export function totalUsage(steps: Step[]) {
  return steps.reduce(
    (total, step) => ({
      inputTokens: total.inputTokens + (step.usage?.inputTokens ?? 0),
      outputTokens: total.outputTokens + (step.usage?.outputTokens ?? 0),
    }),
    { inputTokens: 0, outputTokens: 0 },
  );
}

export function buildTonePass(events: ObsEvent[]): TonePassView | null {
  let view: TonePassView | null = null;
  let liveText = "";
  for (const event of events) {
    if (event.type === "tone.start") {
      view = {
        model: event.model,
        temperature: event.temperature,
        draft: event.draft,
        segments: [],
        sent: 0,
        live: true,
      };
      liveText = "";
    } else if (event.type === "tone.delta" && view?.live) {
      liveText += event.delta;
    } else if (event.type === "tone.finish" && view) {
      Object.assign(view, {
        ok: event.ok,
        text: event.text,
        segments: event.segments,
        sent: event.sent,
        degraded: event.degraded,
        usage: event.usage,
        durationMs: event.durationMs,
        live: false,
      });
    }
  }
  if (view?.live) view.text = liveText;
  return view;
}

export function buildReplies(events: ObsEvent[]): ReplySendView[] {
  return events
    .filter(
      (event): event is Extract<ObsEvent, { type: "reply.send" }> =>
        event.type === "reply.send",
    )
    .map((event) => ({
      index: event.index,
      text: event.text,
      ok: event.ok,
      durationMs: event.durationMs,
    }))
    .sort((a, b) => a.index - b.index);
}

export function buildForward(events: ObsEvent[]): ReplyForwardView | null {
  const event = events.find(
    (item): item is Extract<ObsEvent, { type: "reply.forward" }> =>
      item.type === "reply.forward",
  );
  return event
    ? {
        segments: event.segments,
        title: event.title,
        totalChars: event.totalChars,
        ok: event.ok,
        durationMs: event.durationMs,
      }
    : null;
}

export function buildMemory(events: ObsEvent[]): MemoryInjectView | null {
  const event = events.find(
    (item): item is Extract<ObsEvent, { type: "memory.inject" }> =>
      item.type === "memory.inject",
  );
  return event
    ? {
        senderName: event.senderName,
        sessionKey: event.sessionKey,
        sessionItems: event.sessionItems,
        people: event.people,
        section: event.section,
      }
    : null;
}

export function eventSummary(event: ObsEvent): string {
  switch (event.type) {
    case "run.start":
      return `${event.userName}: ${compact(event.input, 70)}`;
    case "run.finish":
      return `${event.ok ? "成功" : "失败"} · ${event.durationMs}ms`;
    case "run.error":
      return event.message;
    case "agent.step":
      return `Step ${event.step}${event.finishReason ? ` · ${event.finishReason}` : ""}`;
    case "llm.request":
      return `${event.provider ?? ""} ${event.model} · ${event.messages.length} messages`.trim();
    case "llm.reasoning":
    case "llm.text":
    case "tone.delta":
      return compact(event.delta, 80);
    case "llm.usage":
      return `${event.inputTokens}/${event.outputTokens} tokens`;
    case "tool.call":
      return `${event.toolName} · ${event.callId}`;
    case "tool.result":
      return `${event.toolName} · ${event.ok ? "成功" : "失败"} · ${event.durationMs}ms`;
    case "sandbox":
      return `${event.action}${event.detail ? ` · ${compact(event.detail, 60)}` : ""}`;
    case "memory":
      return `${event.userId} · ${compact(event.detail, 60)}`;
    case "memory.inject":
      return `${event.senderName} · ${event.sessionItems.length} 条 session / ${event.people.reduce((sum, person) => sum + person.items.length, 0)} 条个人记忆`;
    case "memory.maintenance.start":
      return "后台记忆整理开始";
    case "memory.maintenance.finish":
      return `${event.ok ? "整理完成" : "整理失败"} · ${event.changedItems} 条变更${event.promptCacheHitTokens !== undefined && event.promptCacheMissTokens !== undefined ? ` · 缓存 ${event.promptCacheHitTokens}/${event.promptCacheMissTokens}` : ""} · ${event.durationMs}ms`;
    case "tool.denied":
      return `${event.toolName} · 已拒绝 · ${event.reason}`;
    case "audit":
      return `${event.phase} · ${event.passed ? "通过" : "拒绝"} · ${event.reason}`;
    case "interaction.nudge":
      return `${event.scene} · ${event.targetId} · ${event.ok ? "成功" : "失败"} · ${event.durationMs}ms`;
    case "reply":
      return compact(event.text, 80);
    case "tone.start":
      return `${event.model} · temperature ${event.temperature}`;
    case "tone.finish":
      return `${event.ok ? "成功" : "失败"} · ${event.segments.length} 段 · ${event.durationMs}ms`;
    case "reply.send":
      return `#${event.index + 1} · ${event.ok ? "成功" : "失败"} · ${compact(event.text, 60)}`;
    case "reply.forward":
      return `${event.segments} 段 · ${event.totalChars} 字 · ${event.ok ? "成功" : "失败"}`;
    case "run.delete":
      return "已删除";
  }
  try {
    return compact(JSON.stringify(event), 80) || "未分类事件";
  } catch {
    return "未分类事件";
  }
}

function compact(value: string | undefined, max: number): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
