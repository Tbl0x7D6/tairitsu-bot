import { generateText, type LanguageModel } from "ai";
import type { ConversationConfig } from "../config.js";
import type { ConversationObservation, ConvMessage } from "./types.js";
import type { ChatMessage } from "../preprocess/chat.js";

/** DeepSeek non-thinking providerOptions. */
function nonThinking() {
  return { deepseek: { thinking: { type: "disabled" as const } } };
}

const MAX_MSG_CONTENT = 200;
const MAX_BATCH_CHARS = 6000;

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "…" : s;
}

/** Render a batch of group messages as text with QQ numbers (nicknames change, QQ IDs are stable anchors). */
function renderBatch(msgs: ConvMessage[]): string {
  return msgs
    .map((m) => {
      const time = new Date(m.ts).toTimeString().slice(0, 5);
      return `[${time}, QQ=${m.senderId}] ${m.senderName}: ${clip(
        m.content,
        MAX_MSG_CONTENT,
      )}`;
    })
    .join("\n");
}

const CONVERSE_SYSTEM = `你是一个群聊记忆概括器。下面给你一个群里一段时间内的消息（带时间和发言人 QQ 号）。请用中文概括「这段时间群里主要聊了什么」，不超过 120 字。

要求：
- 抓住主要话题和走向，不要逐条罗列。
- 涉及关键人物时用 QQ 号指代（昵称会变）。
- 若有明显的互动/争论/共识/求助，点出。
- 只输出概括，不要任何前缀或解释。`;

/**
 * Build one conversation observation: summarize a batch of group messages.
 * Caller guarantees batch is non-empty and seq/ts are complete. Errors are thrown (caught by facade).
 */
export async function buildConversationObservation(o: {
  peerId: number;
  batch: ChatMessage[];
  model: LanguageModel;
  config: ConversationConfig;
}): Promise<ConversationObservation> {
  const convs: ConvMessage[] = o.batch.map((m) => ({
    senderId: m.senderId,
    senderName: m.senderName,
    content: m.content,
    seq: m.seq ?? 0,
    ts: m.time.getTime(),
  }));

  // Guard against over-long batches blowing up the prompt: trim oldest by char count.
  let rendered = renderBatch(convs);
  if (rendered.length > MAX_BATCH_CHARS) {
    rendered = rendered.slice(-MAX_BATCH_CHARS);
  }

  const r = await generateText({
    model: o.model,
    system: CONVERSE_SYSTEM,
    prompt: rendered,
    temperature: 0.2,
    maxOutputTokens: 200,
    providerOptions: nonThinking(),
  });
  const summary = r.text.trim();
  if (!summary) throw new Error("empty summary");

  const sorted = [...convs].sort((a, b) => a.seq - b.seq);
  return {
    peerId: o.peerId,
    endSeq: sorted[sorted.length - 1].seq,
    startSeq: sorted[0].seq,
    ts: sorted[sorted.length - 1].ts,
    summary,
    reflected: false,
    messages: convs,
  };
}
