import type { milky } from "@fraqjs/fraq";
import type { MemoryFact } from "../memory/types.js";

type Seg = milky.IncomingSegment;

/** Check if a message mentions the bot (or @everyone). */
export function isMentioned(segments: readonly Seg[], selfId: number): boolean {
  return segments.some(
    (segment) =>
      segment.type === "mention_all" ||
      (segment.type === "mention" && segment.data.user_id === selfId),
  );
}

/** Whether a friend message contains non-whitespace text. */
export function hasText(segments: readonly Seg[]): boolean {
  return segments.some(
    (segment) => segment.type === "text" && segment.data.text.trim().length > 0,
  );
}

/** Get the seq of the replied-to message, if any. */
export function replyToSeq(segments: readonly Seg[]): number | undefined {
  return segments.find((segment) => segment.type === "reply")?.data.message_seq;
}

/** Check if a group message replies to the bot. */
export function isReplyToBot(
  segments: readonly Seg[],
  selfId: number,
): boolean {
  return segments.some(
    (segment) => segment.type === "reply" && segment.data.sender_id === selfId,
  );
}

/** Plain-text summary for memory and observability; XML rendering is delegated to plugin-ai. */
export function extractContent(segments: readonly Seg[]): string {
  const parts: string[] = [];
  for (const segment of segments) {
    switch (segment.type) {
      case "text":
        parts.push(segment.data.text);
        break;
      case "mention":
        parts.push(`@${segment.data.user_id}`);
        break;
      case "mention_all":
        parts.push("@全体成员");
        break;
      case "face":
      case "market_face":
        parts.push("[表情]");
        break;
      case "image":
        parts.push("[图片]");
        break;
      case "record":
        parts.push("[语音]");
        break;
      case "video":
        parts.push("[视频]");
        break;
      case "file":
        parts.push(`[文件:${segment.data.file_name}]`);
        break;
      case "forward":
        parts.push("[合并转发]");
        break;
      default:
        break;
    }
  }
  const text = parts.join("").trim();
  const seq = replyToSeq(segments);
  return seq !== undefined ? `[引用 seq=${seq}] ${text}` : text;
}

// The XML below is project-owned memory/recall data, not Milky message rendering.

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escAttr(value: string): string {
  return esc(value).replace(/"/g, "&quot;");
}

function attrs(pairs: [string, string | number | undefined][]): string {
  return pairs
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([key, value]) => `${key}="${value}"`)
    .join(" ");
}

/** Render project-specific long-term memory XML. */
export function renderMemory(o: {
  peerId?: number;
  groupFacts?: readonly MemoryFact[];
  groupObservations?: readonly { ts: number; summary: string }[];
  senderId: number;
  senderName: string;
  facts: readonly MemoryFact[];
  observations: readonly { ts: number; summary: string }[];
}): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const hhmm = (ts: number) => {
    const d = new Date(ts);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const ymd = (ts: number) => new Date(ts).toISOString().slice(0, 10);
  const lines = ["<memory>"];

  if (o.groupFacts && o.groupFacts.length > 0) {
    lines.push(`  <group ${attrs([["id", o.peerId]])}>`);
    for (const fact of o.groupFacts)
      lines.push(`    <fact date="${ymd(fact.ts)}">${esc(fact.text)}</fact>`);
    if (o.groupObservations && o.groupObservations.length > 0) {
      lines.push("    <recent>");
      for (const event of o.groupObservations)
        lines.push(
          `      <event at="${hhmm(event.ts)}">${esc(event.summary)}</event>`,
        );
      lines.push("    </recent>");
    }
    lines.push("  </group>");
  }

  if (o.facts.length > 0 || o.observations.length > 0) {
    lines.push(
      `  <person ${attrs([
        ["id", o.senderId],
        ["name", escAttr(o.senderName)],
      ])}>`,
    );
    for (const fact of o.facts)
      lines.push(`    <fact date="${ymd(fact.ts)}">${esc(fact.text)}</fact>`);
    if (o.observations.length > 0) {
      lines.push("    <recent>");
      for (const event of o.observations)
        lines.push(
          `      <event at="${hhmm(event.ts)}">${esc(event.summary)}</event>`,
        );
      lines.push("    </recent>");
    }
    lines.push("  </person>");
  }

  lines.push("</memory>");
  return lines.join("\n");
}

export interface RecallTranscriptEntry {
  k: "input" | "tool" | "reply";
  text?: string;
  name?: string;
  input?: unknown;
  result?: string;
  ok?: boolean;
  ms?: number;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** Render project-specific recalled interaction XML. */
export function renderRecall(o: {
  seq: number;
  ts: number;
  senderId?: number;
  senderName?: string;
  summary: string;
  transcript: readonly RecallTranscriptEntry[];
}): string {
  const d = new Date(o.ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  const at = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const lines = [
    `<recall ${attrs([
      ["seq", o.seq],
      ["at", at],
      ["summary", escAttr(truncate(o.summary, 120))],
    ])}>`,
  ];

  if (o.senderName != null) {
    const from: string[] = [];
    if (o.senderId !== undefined) from.push(`id="${o.senderId}"`);
    from.push(`name="${escAttr(o.senderName)}"`);
    lines.push(`  <from ${from.join(" ")}/>`);
  }

  lines.push("  <flow>");
  for (const entry of o.transcript) {
    if (entry.k === "input") {
      lines.push(`    <input>${esc(truncate(entry.text ?? "", 800))}</input>`);
    } else if (entry.k === "tool") {
      const input = truncate(JSON.stringify(entry.input ?? ""), 300);
      const result = truncate(entry.result ?? "", 800);
      const attributes = attrs([
        ["name", entry.name],
        ["ok", entry.ok ? "true" : "false"],
        ["ms", entry.ms],
      ]);
      lines.push(
        `    <tool ${attributes}>参数：${esc(input)}；结果：${esc(result)}</tool>`,
      );
    } else {
      lines.push(`    <reply>${esc(truncate(entry.text ?? "", 800))}</reply>`);
    }
  }
  lines.push("  </flow>", "</recall>");
  return lines.join("\n");
}
