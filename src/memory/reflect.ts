import { generateText, Output, type LanguageModel } from "ai";
import { z } from "zod";
import type { MemoryConfig } from "../config.js";
import type { MemoryFact, MemoryReflection, ObsKey } from "./types.js";
import type { MemoryStore } from "./store.js";

/** Maximum observation count fed to the model in a single reflect (prevents prompt explosion). */
const MAX_REFLECT_INPUT = 100;

function nonThinking() {
  return { deepseek: { thinking: { type: "disabled" as const } } };
}

/** Parse model-provided date string (YYYY-MM-DD) to ms; fall back on invalid/missing. */
function parseDateMs(date: string | undefined, fallback: number): number {
  if (!date) return fallback;
  // Use Z suffix for consistent UTC date alignment, avoiding local/UTC round-trip shift.
  const t = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(t) ? t : fallback;
}

/** Format timestamp to YYYY-MM-DD (UTC date plane for consistency). */
function ymd(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

const reflectSystem = (
  maxFacts: number,
) => `你是一个记忆提炼器。下面给你关于某个人的一系列对话概括（每条带时间戳，是一次互动的记录），以及（如果有）之前提炼的旧记忆。

请提炼出关于这个人稳定、可复用的事实（喜好、背景、说话习惯、与你的关系进展等）。要求：
- 每条事实必须有对应概括的证据支撑，不得编造。
- 人的状态以最新的概括为准——若新概括与旧记忆矛盾，以新为准，可推翻旧事实。
- 只保留 ${maxFacts} 条以内最有价值的事实；无价值的可丢弃。
- 每条一句话，简洁，中文；text 里不要再写日期（日期单独放 date 字段）。
- 为每条事实标注它对应的发生日期 date（YYYY-MM-DD，取自源对话概括的时间）；跨多条概括的事实取最相关的一次。`;

/**
 * Recompute reflection for a user within a scope (overwrite).
 * Input = all scope observation summaries (latest MAX_REFLECT_INPUT) + old facts;
 * output replaces old reflection, marks candidate observations as reflected.
 * Returns undefined on failure (no writes, no flag changes; retry next time).
 */
export async function reflectForUser(o: {
  senderId: number;
  peerId: number;
  store: MemoryStore;
  model: LanguageModel;
  config: MemoryConfig;
}): Promise<MemoryReflection | undefined> {
  const entries = o.store.allInScope(o.senderId, o.peerId);
  if (entries.length === 0) return undefined;
  // Take latest N entries for recomputation (old facts already summarize older ones, no need to replay all).
  const recent = entries.slice(-MAX_REFLECT_INPUT);
  const old = o.store.readReflection(o.senderId, o.peerId);

  const oldFactsText =
    old && old.facts.length > 0
      ? `\n\n旧记忆：\n${old.facts.map((f) => `- [${ymd(f.ts)}] ${f.text}`).join("\n")}`
      : "";

  const observationsText = recent
    .map(
      (e, i) =>
        `${i + 1}. [${new Date(e.ts).toISOString().slice(0, 16)}] ${e.summary}`,
    )
    .join("\n");

  // Fall back to latest observation time when date is missing.
  const fallbackTs = recent[recent.length - 1]?.ts ?? Date.now();

  let facts: MemoryFact[];
  try {
    const r = await generateText({
      model: o.model,
      system: reflectSystem(o.config.maxFactsPerUser),
      prompt: `对话概括：\n${observationsText}${oldFactsText}`,
      temperature: 0.3,
      maxOutputTokens: 600,
      providerOptions: nonThinking(),
      // Structured output: each fact {text, date}; SDK wire layer enforces + validates.
      // Don't put cap in schema (z.array.max throws on excess → whole reflect fails); use slice instead.
      output: Output.array({
        element: z.object({ text: z.string(), date: z.string().optional() }),
      }),
    });
    facts = r.output
      .map(({ text, date }) => ({
        text: text.trim(),
        ts: parseDateMs(date, fallbackTs),
      }))
      .filter((f) => f.text)
      .slice(0, o.config.maxFactsPerUser);
  } catch {
    return undefined;
  }

  const basedOn: string[] = entries.map((e) => `${e.peerId}:${e.seq}`);
  const ref: MemoryReflection = {
    senderId: o.senderId,
    updatedAt: Date.now(),
    facts,
    basedOn,
    version: (old?.version ?? 0) + 1,
  };
  o.store.writeReflection(ref, o.peerId);

  // Mark all in this scope as reflected (recomputation overwrite; old facts merged into new).
  const keys: ObsKey[] = entries.map((e) => ({
    peerId: e.peerId,
    seq: e.seq,
  }));
  o.store.markReflected(keys);

  return ref;
}
