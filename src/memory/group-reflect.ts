import { generateText, Output, type LanguageModel } from "ai";
import { z } from "zod";
import type { ConversationConfig } from "../config.js";
import type { GroupReflection, MemoryFact } from "./types.js";
import type { MemoryStore } from "./store.js";

/** Maximum conversation count fed to model in a single group-reflect (prevents prompt explosion). */
const MAX_GROUP_REFLECT_INPUT = 60;

function nonThinking() {
  return { deepseek: { thinking: { type: "disabled" as const } } };
}

/** Parse date string (YYYY-MM-DD) to ms; fall back on invalid/missing. */
function parseDateMs(date: string | undefined, fallback: number): number {
  if (!date) return fallback;
  const t = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(t) ? t : fallback;
}

/** Format timestamp to YYYY-MM-DD. */
function ymd(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

const groupReflectSystem = (
  maxFacts: number,
) => `你是一个群聊画像提炼器。下面给你某个群一段时间内的一系列对话概括（每条带时间戳，是一批群消息的摘要），以及（如果有）之前提炼的旧画像。

请提炼出关于「这个群」稳定、可复用的事实（主要话题、活跃人物、群氛围、近期事件、这个群的调性等）。要求：
- 每条事实必须有对应概括的证据支撑，不得编造，不得过度泛化（避免「这个群喜欢 X」这类仅凭一两次就下的定论）。
- 群的状态以最新的概括为准——若新概括与旧画像矛盾，以新为准，可推翻旧事实。
- 涉及人物时用 QQ 号指代。
- 只保留 ${maxFacts} 条以内最有价值的事实；无价值的可丢弃。
- 每条一句话，简洁，中文；text 里不要再写日期（日期单独放 date 字段）。
- 为每条事实标注它对应的发生日期 date（YYYY-MM-DD，取自源对话概括的时间）。`;

/**
 * Recompute group reflection for a peer (overwrite).
 * Input = all conversation summaries (latest MAX) + old group portrait;
 * output replaces old group reflection, marks candidate conversations as reflected.
 * Returns undefined on failure (no writes, no flag changes; retry next time).
 */
export async function reflectGroup(o: {
  peerId: number;
  store: MemoryStore;
  model: LanguageModel;
  config: ConversationConfig;
}): Promise<GroupReflection | undefined> {
  const entries = o.store.allConversationsInPeer(o.peerId);
  if (entries.length === 0) return undefined;
  const recent = entries.slice(-MAX_GROUP_REFLECT_INPUT);
  const old = o.store.readGroupReflection(o.peerId);

  const oldFactsText =
    old && old.facts.length > 0
      ? `\n\n旧画像：\n${old.facts.map((f) => `- [${ymd(f.ts)}] ${f.text}`).join("\n")}`
      : "";

  const convsText = recent
    .map(
      (e, i) =>
        `${i + 1}. [${new Date(e.ts).toISOString().slice(0, 16)}] ${e.summary}`,
    )
    .join("\n");

  const fallbackTs = recent[recent.length - 1]?.ts ?? Date.now();

  let facts: MemoryFact[];
  try {
    const r = await generateText({
      model: o.model,
      system: groupReflectSystem(o.config.maxGroupFacts),
      prompt: `对话概括：\n${convsText}${oldFactsText}`,
      temperature: 0.3,
      maxOutputTokens: 500,
      providerOptions: nonThinking(),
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
      .slice(0, o.config.maxGroupFacts);
  } catch {
    return undefined;
  }

  const basedOn: string[] = entries.map((e) => `${e.peerId}:${e.endSeq}`);
  const ref: GroupReflection = {
    peerId: o.peerId,
    updatedAt: Date.now(),
    facts,
    basedOn,
    version: (old?.version ?? 0) + 1,
  };
  o.store.writeGroupReflection(ref);

  o.store.markConversationsReflected(
    entries.map((e) => ({ peerId: e.peerId, endSeq: e.endSeq })),
  );

  return ref;
}
