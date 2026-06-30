import type { ObsEvent, ObsRun } from "../types.js";
import { buildSteps, type Step } from "./steps.js";

/** 中栏导航节点：一个 run 被切成有序的「段落」，点一个在右栏看其增量。 */
export type NavNode =
  | {
      kind: "context";
      label: "初始上下文";
      hint: string; // 触发消息摘要
    }
  | { kind: "step"; step: Step; label: string; hint: string }
  | { kind: "tone"; label: "语气润色"; hint: string }
  | { kind: "reply"; label: "最终回复"; hint: string };

/**
 * 把一个 run 的扁平事件切成有序导航节点。
 * 顺序固定：初始上下文 → 每个 step → 语气润色（若有）→ 最终回复（若有）。
 * 节点本身是轻量的（不含 step.request 的巨大 messages），右栏按需展开。
 */
export function buildNavNodes(run: ObsRun): NavNode[] {
  const nodes: NavNode[] = [];

  // 初始上下文：触发消息 + 拼接的 prompt + memory 注入。
  const trigger = (run.input ?? "").replace(/\s+/g, " ").slice(0, 40);
  nodes.push({
    kind: "context",
    label: "初始上下文",
    hint: trigger || "(无触发文本)",
  });

  // 各 step。
  const steps = buildSteps(run.events);
  for (const s of steps) {
    const hints: string[] = [];
    if (s.tools.length > 0)
      hints.push(
        `${s.tools.length} 工具(${s.tools.map((t) => t.toolName).join(",")})`,
      );
    if (s.text.length > 0) {
      const t = s.text.join("").replace(/\s+/g, " ").slice(0, 30);
      if (t) hints.push(`文本: ${t}`);
    }
    if (s.usage)
      hints.push(`${s.usage.inputTokens}/${s.usage.outputTokens} tok`);
    nodes.push({
      kind: "step",
      step: s,
      label: `step ${s.step}`,
      hint: hints.join(" · ") || s.finishReason || "",
    });
  }

  // 语气润色。
  const hasTone = run.events.some((e) => e.type.startsWith("tone."));
  if (hasTone) nodes.push({ kind: "tone", label: "语气润色", hint: "" });

  // 最终回复。
  const hasReply =
    run.reply != null ||
    run.events.some(
      (e) => e.type === "reply.send" || e.type === "reply.forward",
    );
  if (hasReply) nodes.push({ kind: "reply", label: "最终回复", hint: "" });

  return nodes;
}

/** 从导航节点推导它依赖的事件 seq 范围（用于判断 live 时该节点是否已稳定）。 */
export function nodeSeqRange(
  node: NavNode,
  events: ObsEvent[],
): { min: number; max: number } | null {
  if (node.kind === "context") {
    // 触发消息 + prompt 来自 run.start；memory 来自 memory.inject。
    const relevant = events.filter(
      (e) => e.type === "run.start" || e.type === "memory.inject",
    );
    if (relevant.length === 0) return null;
    return {
      min: Math.min(...relevant.map((e) => e.seq)),
      max: Math.max(...relevant.map((e) => e.seq)),
    };
  }
  if (node.kind === "step") {
    const step = node.step.step;
    const relevant = events.filter(
      (e) =>
        ("step" in e && e.step === step) ||
        ("callIndex" in e && e.callIndex === step && e.type === "llm.request"),
    );
    if (relevant.length === 0) return null;
    return {
      min: Math.min(...relevant.map((e) => e.seq)),
      max: Math.max(...relevant.map((e) => e.seq)),
    };
  }
  if (node.kind === "tone") {
    const relevant = events.filter((e) => e.type.startsWith("tone."));
    if (relevant.length === 0) return null;
    return {
      min: Math.min(...relevant.map((e) => e.seq)),
      max: Math.max(...relevant.map((e) => e.seq)),
    };
  }
  // reply
  const relevant = events.filter(
    (e) => e.type === "reply.send" || e.type === "reply.forward",
  );
  if (relevant.length === 0) return null;
  return {
    min: Math.min(...relevant.map((e) => e.seq)),
    max: Math.max(...relevant.map((e) => e.seq)),
  };
}
