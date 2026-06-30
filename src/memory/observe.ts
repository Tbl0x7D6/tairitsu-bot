import { generateText, type LanguageModel } from "ai";
import type { Obs } from "../obs/index.js";
import type { MemoryConfig } from "../config.js";
import type { ObsEvent } from "../obs/events.js";
import type {
  CompactTranscript,
  MemoryObservation,
  MemoryScene,
  TranscriptEntry,
} from "./types.js";

const MAX_TOOL_RESULT = 500;
const MAX_INPUT_TEXT = 1000;

/** DeepSeek non-thinking providerOptions: force non-thinking mode for summaries (fast, stable, no drift). */
function nonThinking() {
  return { deepseek: { thinking: { type: "disabled" as const } } };
}

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "…" : s;
}

/**
 * Distill a compact transcript from a run's event stream: input / each tool call (with result) / final reply.
 * Not the full obs event stream (thousands of deltas), but a few entries that show what happened this turn.
 */
export function distillTranscript(
  events: readonly ObsEvent[],
): CompactTranscript {
  const out: TranscriptEntry[] = [];

  const start = events.find((e) => e.type === "run.start");
  if (start && start.type === "run.start") {
    out.push({ k: "input", text: clip(start.input ?? "", MAX_INPUT_TEXT) });
  }

  const results = new Map<string, Extract<ObsEvent, { type: "tool.result" }>>();
  for (const e of events) {
    if (e.type === "tool.result") results.set(e.callId, e);
  }
  for (const e of events) {
    if (e.type !== "tool.call") continue;
    const r = results.get(e.callId);
    const resultText = r
      ? clip(
          typeof r.output === "string" ? r.output : JSON.stringify(r.output),
          MAX_TOOL_RESULT,
        )
      : "(无结果)";
    out.push({
      k: "tool",
      name: e.toolName,
      input: e.input,
      result: resultText,
      ok: r?.ok ?? false,
      ms: r?.durationMs ?? 0,
    });
  }

  const finish = events.find((e) => e.type === "run.finish");
  if (finish && finish.type === "run.finish" && finish.reply) {
    out.push({ k: "reply", text: finish.reply });
  }
  return out;
}

const SUMMARY_SYSTEM = `你是一个记忆概括器。下面给你一次对话的紧凑记录（用户输入、调用的工具、你的回复）。请用一句话中文概括「用户问了什么、你做了什么、结果如何」，不超过 60 字。只输出概括，不要任何前缀或解释。`;

/**
 * Build one observation: distill transcript + generate summary with flash model.
 * Returns undefined on failure (missing run / temp scene / summary call failure).
 *
 * Note: seq is not in run.start events (obs events don't contain message_seq); caller provides it.
 */
export async function buildObservation(o: {
  runId: string;
  seq: number;
  obs: Obs;
  model: LanguageModel;
  config: MemoryConfig;
}): Promise<MemoryObservation | undefined> {
  const run = o.obs.getRun(o.runId);
  if (!run) return undefined;
  const start = run.events.find((e) => e.type === "run.start");
  if (!start || start.type !== "run.start") return undefined;
  if (start.scene === "temp") return undefined;
  if (start.peerId == null || start.senderId == null) return undefined;

  const transcript = distillTranscript(run.events);

  let summary = "";
  try {
    const r = await generateText({
      model: o.model,
      system: SUMMARY_SYSTEM,
      prompt: JSON.stringify(transcript),
      temperature: 0.2,
      maxOutputTokens: 120,
      providerOptions: nonThinking(),
    });
    summary = r.text.trim();
  } catch {
    return undefined;
  }
  if (!summary) return undefined;

  return {
    runId: o.runId,
    peerId: start.peerId,
    seq: o.seq,
    senderId: start.senderId,
    senderName: start.userName,
    scene: start.scene as MemoryScene,
    ts: run.startedAt,
    summary,
    reflected: false,
    transcript,
  };
}
