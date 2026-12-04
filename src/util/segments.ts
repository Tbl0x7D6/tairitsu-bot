import type { milky } from "@fraqjs/fraq";
import type { InjectedPersonMemory, MemoryItem } from "../memory/types.js";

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

// The XML below is project-owned memory data, not protocol message rendering.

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
  sessionKey?: string;
  sessionItems: readonly MemoryItem[];
  people: readonly InjectedPersonMemory[];
}): string {
  const lines = ["<memory>"];

  if (o.sessionKey && o.sessionItems.length > 0) {
    lines.push(`  <session ${attrs([["id", escAttr(o.sessionKey)]])}>`);
    for (const item of o.sessionItems)
      lines.push(`    <item id="${item.id}">${esc(item.content)}</item>`);
    lines.push("  </session>");
  }

  if (o.people.some((person) => person.items.length > 0)) {
    lines.push("  <people>");
    for (const person of o.people) {
      if (person.items.length === 0) continue;
      lines.push(
        `    <person ${attrs([
          ["id", `qq:${person.senderId}`],
          ["name", escAttr(person.senderName)],
        ])}>`,
      );
      for (const item of person.items)
        lines.push(`      <item id="${item.id}">${esc(item.content)}</item>`);
      lines.push("    </person>");
    }
    lines.push("  </people>");
  }

  lines.push("</memory>");
  return lines.join("\n");
}
