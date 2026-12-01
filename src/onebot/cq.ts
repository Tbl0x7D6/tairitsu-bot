import type { OneBotRawSegment } from "./types.js";

/**
 * CQ code parsing (OneBot v11 "string" message format).
 *
 * The adapter asks implementations for the array format when possible, but
 * `message_format` is configured on the implementation side, so string frames
 * must still be understood.
 */

const CQ_ESCAPES: readonly (readonly [RegExp, string])[] = [
  [/&/g, "&#38;"],
  [/\[/g, "&#91;"],
  [/\]/g, "&#93;"],
  [/,/g, "&#44;"],
];

export function escapeCQText(value: string): string {
  let out = value;
  for (const [pattern, replacement] of CQ_ESCAPES)
    out = out.replace(pattern, replacement);
  return out;
}

export function unescapeCQText(value: string): string {
  return value
    .replace(/&#44;/g, ",")
    .replace(/&#91;/g, "[")
    .replace(/&#93;/g, "]")
    .replace(/&#38;/g, "&");
}

const CQ_PATTERN = /\[CQ:([A-Za-z0-9_.-]+)((?:,[^\]]*)?)\]/g;

/** Returns null when a parameter is malformed, so the caller can keep the raw text. */
function parseParams(raw: string): Record<string, unknown> | null {
  const data: Record<string, unknown> = {};
  for (const chunk of raw.split(",")) {
    if (!chunk) continue;
    const separator = chunk.indexOf("=");
    if (separator <= 0) return null;
    const key = chunk.slice(0, separator);
    data[key] = unescapeCQText(chunk.slice(separator + 1));
  }
  return data;
}

function pushText(segments: OneBotRawSegment[], text: string): void {
  if (!text) return;
  // Merge with the previous text run so malformed CQ codes do not fragment a message.
  const last = segments.at(-1);
  if (last?.type === "text") {
    last.data = { text: `${String(last.data?.text ?? "")}${text}` };
    return;
  }
  segments.push({ type: "text", data: { text } });
}

/** Parse an OneBot v11 CQ-code string into array-format segments. */
export function parseCQString(message: string): OneBotRawSegment[] {
  const segments: OneBotRawSegment[] = [];
  let cursor = 0;
  for (const match of message.matchAll(CQ_PATTERN)) {
    const index = match.index ?? 0;
    if (index > cursor)
      pushText(segments, unescapeCQText(message.slice(cursor, index)));
    const params = parseParams(match[2] ?? "");
    cursor = index + match[0].length;
    if (!params) {
      // Malformed CQ code: keep it verbatim instead of inventing a segment.
      pushText(segments, unescapeCQText(match[0]));
      continue;
    }
    segments.push({ type: match[1] ?? "", data: params });
  }
  if (cursor < message.length)
    pushText(segments, unescapeCQText(message.slice(cursor)));
  return segments;
}

/** Serialise array-format segments back to a CQ-code string (logging and tests). */
export function formatCQString(segments: readonly OneBotRawSegment[]): string {
  const parts: string[] = [];
  for (const segment of segments) {
    if (segment.type === "text") {
      parts.push(escapeCQText(String(segment.data?.text ?? "")));
      continue;
    }
    const params = Object.entries(segment.data ?? {})
      .map(([key, value]) => `${key}=${escapeCQText(String(value ?? ""))}`)
      .join(",");
    parts.push(`[CQ:${segment.type}${params ? `,${params}` : ""}]`);
  }
  return parts.join("");
}
