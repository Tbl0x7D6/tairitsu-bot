import type { milky } from "@fraqjs/fraq";
import type { HandleRegistry } from "./handle-registry.js";
import type { MemoryFact } from "../memory/types.js";

type Seg = milky.IncomingSegment;

/** Received file attachment metadata. fileHash only present for private-chat files; required for private download. */
export interface FileMeta {
  fileId: string;
  fileName: string;
  fileSize: number;
  fileHash?: string;
}

/** Human-readable file size (e.g. 1.2MB, 340B). */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "?B";
  if (bytes < 1024) return `${bytes}B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)}${units[i]}`;
}

/** Check if the message mentions the bot (or @everyone). */
export function isMentioned(segments: readonly Seg[], selfId: number): boolean {
  return segments.some(
    (s) =>
      s.type === "mention_all" ||
      (s.type === "mention" && s.data.user_id === selfId),
  );
}

/**
 * Whether a message contains real text content: has non-whitespace text segments.
 * Used for friend-chat trigger decision — image-only / file-only / mention-only don't count as real text.
 * (extractContent renders images as [image] placeholder — non-empty but not usable as "has text" check.)
 */
export function hasText(segments: readonly Seg[]): boolean {
  return segments.some(
    (s) => s.type === "text" && s.data.text.trim().length > 0,
  );
}

/** Get the seq of the replied-to message, if any. */
export function replyToSeq(segments: readonly Seg[]): number | undefined {
  for (const s of segments) {
    if (s.type === "reply") return s.data.message_seq;
  }
  return undefined;
}

/**
 * Check if the message replies to the bot (reply segment sender_id === selfId).
 * Used for group trigger: mention or reply-to-bot both trigger.
 */
export function isReplyToBot(
  segments: readonly Seg[],
  selfId: number,
): boolean {
  return segments.some(
    (s) => s.type === "reply" && s.data.sender_id === selfId,
  );
}

// Plain text extraction (for memory summaries / run.input display; line-based, no XML)

/** Extract segment array to plain text. */
export function extractContent(segments: readonly Seg[]): string {
  const parts: string[] = [];
  for (const s of segments) {
    switch (s.type) {
      case "text":
        parts.push(s.data.text);
        break;
      case "mention":
        parts.push(`@${s.data.user_id}`);
        break;
      case "mention_all":
        parts.push("@全体成员");
        break;
      case "face":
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
        parts.push(`[文件:${s.data.file_name}]`);
        break;
      case "reply":
        break; // reply handled separately
      default:
        break;
    }
  }
  const text = parts.join("").trim();
  const seq = replyToSeq(segments);
  return seq !== undefined ? `[引用 seq=${seq}] ${text}` : text;
}

// Structured card rendering (XML fed to the main model as context).
// Core constraint: uniform identity vocabulary across data sources — person = id (QQ) + name,
// self="true" means the bot itself, group = peer-id. Single rendering entry point shared by
// fixed context / tool message fetch / recall.

/** A single structured message body part (original segment order; regrouped during rendering). */
export type MessagePart =
  | { t: "text"; text: string }
  | { t: "reply"; seq: number }
  | { t: "mention"; id: number; self: boolean }
  | { t: "mention_all" }
  | {
      t: "image";
      id: string;
      summary?: string;
      type?: "normal" | "sticker";
      w?: number;
      h?: number;
    }
  | { t: "record"; id: string; duration?: number }
  | { t: "video"; id: string; w?: number; h?: number; duration?: number }
  | { t: "file"; name: string; size: number; id: string; hash?: string }
  | { t: "forward"; id: string; title?: string; preview?: string }
  | { t: "face" };

/**
 * Extract segments into structured parts (preserving original order).
 * Mention self flag is determined by selfId. Image id = resource_id (stable); file id = file_id (downloadable).
 */
export function extractBody(
  segments: readonly Seg[],
  selfId?: number,
): MessagePart[] {
  const out: MessagePart[] = [];
  for (const s of segments) {
    switch (s.type) {
      case "text":
        out.push({ t: "text", text: s.data.text });
        break;
      case "reply":
        out.push({ t: "reply", seq: s.data.message_seq });
        break;
      case "mention":
        out.push({
          t: "mention",
          id: s.data.user_id,
          self: selfId === s.data.user_id,
        });
        break;
      case "mention_all":
        out.push({ t: "mention_all" });
        break;
      case "face":
        out.push({ t: "face" });
        break;
      case "image":
        out.push({
          t: "image",
          id: s.data.resource_id,
          summary: s.data.summary || undefined,
          type: s.data.sub_type,
          w: s.data.width,
          h: s.data.height,
        });
        break;
      case "record":
        out.push({
          t: "record",
          id: s.data.resource_id,
          duration: s.data.duration,
        });
        break;
      case "video":
        out.push({
          t: "video",
          id: s.data.resource_id,
          w: s.data.width,
          h: s.data.height,
          duration: s.data.duration,
        });
        break;
      case "file":
        // file_hash only present for private-chat files; required for private download — stored in registry alongside file_id
        out.push({
          t: "file",
          name: s.data.file_name,
          size: s.data.file_size,
          id: s.data.file_id,
          hash: s.data.file_hash ?? undefined,
        });
        break;
      case "forward":
        out.push({
          t: "forward",
          id: s.data.forward_id,
          title: s.data.title || undefined,
          preview:
            s.data.preview.length > 0 ? s.data.preview.join(" | ") : undefined,
        });
        break;
      default:
        break;
    }
  }
  return out;
}

/** Escape XML element text (< > &). */
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Escape XML attribute values (also escape " for completeness). */
function escAttr(s: string): string {
  return esc(s).replace(/"/g, "&quot;");
}

/** Indent each line of a multi-line text block. */
function indent(block: string, pad: string): string {
  return block
    .split("\n")
    .map((l) => pad + l)
    .join("\n");
}

/** Join attribute key-value pairs into `k="v" k2="v2"` (skipping undefined). */
function attrs(pairs: [string, string | number | undefined][]): string {
  return pairs
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}="${v}"`)
    .join(" ");
}

/**
 * Normalized "render-ready message". Both internal ChatMessage and raw milky.IncomingMessage
 * are converted to this shape before renderMessageCard — ensuring fixed context (mergeMessages)
 * and tool message fetch (fmt) share a single source of truth.
 */
export interface RenderedMessage {
  /** "HH:MM:SS". Current messages also have time; the boundary is carried by the <current> tag. */
  time?: string;
  /** Sender QQ number; messages inside merged forwards have no id (protocol limitation), omit and render only name. */
  senderId?: number;
  senderName: string;
  /** Whether this is the bot itself (render self="true"). */
  isSelf: boolean;
  seq?: number;
  /** Short container ID (12 hex) at end of processing this message; only meaningful for messages processed by this bot. */
  containerId?: string;
  /** Structured body parts. */
  body: MessagePart[];
  /** Whether this is the target message (marked focus="true" by get_message_context). */
  highlight?: boolean;
  /** Card tag: message for normal, fwd-msg for forwarded message items. */
  tag?: "message" | "fwd-msg";
}

/** Render a single content part to an XML line (text is handled separately by the caller). */
function renderContentPart(
  p: MessagePart,
  registry?: HandleRegistry,
): string | undefined {
  switch (p.t) {
    case "text":
      return undefined; // adjacent text merged by renderMessageCard
    case "image":
      return `<image ${attrs([
        ["id", registry ? registry.register("image", p.id) : p.id],
        ["type", p.type],
        ["summary", p.summary != null ? escAttr(p.summary) : undefined],
        ["w", p.w],
        ["h", p.h],
      ])}/>`;
    case "file": {
      // File metadata (including private chat hash) is stored in registry;
      // download_file resolves via handle to retrieve it.
      const id = registry
        ? registry.register("file", p.id, {
            fileId: p.id,
            fileName: p.name,
            fileSize: p.size,
            fileHash: p.hash,
          })
        : p.id;
      return `<file ${attrs([
        ["name", escAttr(p.name)],
        ["size", formatFileSize(p.size)],
        ["id", id],
      ])}/>`;
    }
    case "forward":
      return `<forward ${attrs([
        ["id", registry ? registry.register("forward", p.id) : p.id],
        ["title", p.title != null ? escAttr(p.title) : undefined],
        ["preview", p.preview != null ? escAttr(p.preview) : undefined],
      ])}/>`;
    case "record":
      return `<voice ${attrs([
        ["id", registry ? registry.register("record", p.id) : p.id],
        ["duration", p.duration],
      ])}/>`;
    case "video":
      return `<video ${attrs([
        ["id", registry ? registry.register("video", p.id) : p.id],
        ["duration", p.duration],
        ["w", p.w],
        ["h", p.h],
      ])}/>`;
    case "face":
      return `<face/>`;
    default:
      return undefined;
  }
}

/** Render a normalized message as a <message> XML block. Registry is used to swap long protocol IDs for short handles. */
export function renderMessageCard(
  m: RenderedMessage,
  registry?: HandleRegistry,
): string {
  const tag = m.tag ?? "message";
  const head = attrs([
    ["seq", m.seq],
    ["time", m.time],
    ["container", m.containerId],
    ["focus", m.highlight ? "true" : undefined],
  ]);
  const opener = head ? `<${tag} ${head}>` : `<${tag}>`;

  const from: string[] = [];
  if (m.senderId !== undefined) from.push(`id="${m.senderId}"`);
  from.push(`name="${escAttr(m.senderName)}"`);
  if (m.isSelf) from.push(`self="true"`);

  const lines: string[] = [`  <from ${from.join(" ")}/>`];

  // Reply goes first (at most one per message)
  const reply = m.body.find((p) => p.t === "reply");
  if (reply) lines.push(`  <reply seq="${reply.seq}"/>`);

  // Mentions (before body text, preserving original order)
  for (const p of m.body) {
    if (p.t === "mention") {
      lines.push(
        `  <mention ${attrs([
          ["id", p.id],
          ["self", p.self ? "true" : undefined],
        ])}/>` as string,
      );
    } else if (p.t === "mention_all") {
      lines.push(`  <mention-all/>`);
    }
  }

  // Body text (original order), adjacent text merged, empty text skipped
  let textBuf = "";
  const flushText = () => {
    const t = textBuf.trim();
    if (t) lines.push(`  <text>${esc(t)}</text>`);
    textBuf = "";
  };
  for (const p of m.body) {
    if (p.t === "text") {
      textBuf += p.text;
      continue;
    }
    flushText();
    const line = renderContentPart(p, registry);
    if (line) lines.push(`  ${line}`);
  }
  flushText();

  return `${opener}\n${lines.join("\n")}\n</${tag}>`;
}

/**
 * Render conversation wrapper: <conversation> with <history> (recent messages) + <current> (trigger message).
 * peer-id is anchored here once, matching memory <group id> for identity bridging.
 */
export function renderConversation(o: {
  scene: "group" | "friend";
  peerId: number;
  history: RenderedMessage[];
  current: RenderedMessage;
  registry?: HandleRegistry;
}): string {
  const lines = [
    `<conversation ${attrs([
      ["peer-type", o.scene],
      ["peer-id", o.peerId],
    ])}>`,
  ];
  if (o.history.length > 0) {
    lines.push("  <history>");
    for (const m of o.history)
      lines.push(indent(renderMessageCard(m, o.registry), "    "));
    lines.push("  </history>");
  }
  lines.push("  <current>");
  lines.push(indent(renderMessageCard(o.current, o.registry), "    "));
  lines.push("  </current>");
  lines.push("</conversation>");
  return lines.join("\n");
}

/**
 * Render expanded forwarded messages (get_forwarded_messages tool result).
 * Senders have no QQ numbers (protocol limitation). Registry must be passed: nested media/file/forward
 * IDs in forwarded messages are opaque and must be registered as short handles (i1/d2/f2), so
 * downstream tools (describe_image/download_file/get_forwarded_messages) can resolve them.
 * selfId is optional; when provided, mentions of the bot are correctly marked self="true".
 */
export function renderForwarded(
  messages: readonly {
    message_seq: number;
    sender_name: string;
    time: number;
    segments: readonly Seg[];
  }[],
  registry: HandleRegistry,
  selfId?: number,
): string {
  const lines = ["<forwarded>"];
  for (const fm of messages) {
    lines.push(
      indent(
        renderMessageCard(
          {
            tag: "fwd-msg",
            time: new Date(fm.time * 1000).toTimeString().slice(0, 8),
            senderName: fm.sender_name,
            isSelf: false,
            seq: fm.message_seq,
            body: extractBody(fm.segments, selfId),
          },
          registry,
        ),
        "  ",
      ),
    );
  }
  lines.push("</forwarded>");
  return lines.join("\n");
}

/** Render memory section: <memory> with optional <group> (group portrait) and <person> (current speaker). */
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
  // Fact date (day precision, UTC plane, for the model to align "when did this happen").
  const ymd = (ts: number) => new Date(ts).toISOString().slice(0, 10);

  const lines = ["<memory>"];

  // Peer level (group chat only): group portrait
  if (o.groupFacts && o.groupFacts.length > 0) {
    lines.push(`  <group ${attrs([["id", o.peerId]])}>`);
    for (const f of o.groupFacts)
      lines.push(`    <fact date="${ymd(f.ts)}">${esc(f.text)}</fact>`);
    if (o.groupObservations && o.groupObservations.length > 0) {
      lines.push("    <recent>");
      for (const e of o.groupObservations) {
        lines.push(`      <event at="${hhmm(e.ts)}">${esc(e.summary)}</event>`);
      }
      lines.push("    </recent>");
    }
    lines.push("  </group>");
  }

  // Sender level: current speaker (same shape as message <from id name>)
  const hasPerson = o.facts.length > 0 || o.observations.length > 0;
  if (hasPerson) {
    lines.push(
      `  <person ${attrs([
        ["id", o.senderId],
        ["name", escAttr(o.senderName)],
      ])}>`,
    );
    for (const f of o.facts)
      lines.push(`    <fact date="${ymd(f.ts)}">${esc(f.text)}</fact>`);
    if (o.observations.length > 0) {
      lines.push("    <recent>");
      for (const e of o.observations) {
        lines.push(`      <event at="${hhmm(e.ts)}">${esc(e.summary)}</event>`);
      }
      lines.push("    </recent>");
    }
    lines.push("  </person>");
  }

  lines.push("</memory>");
  return lines.join("\n");
}

/** Transcript entry returned by the recall tool (structurally compatible with memory CompactTranscript). */
export interface RecallTranscriptEntry {
  k: "input" | "tool" | "reply";
  text?: string;
  name?: string;
  input?: unknown;
  result?: string;
  ok?: boolean;
  ms?: number;
}

/** Truncate long strings to prevent transcript entries from bloating context. */
function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Render recall card: summary + original flow (input / tool calls / reply). */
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
  for (const e of o.transcript) {
    if (e.k === "input") {
      lines.push(`    <input>${esc(truncate(e.text ?? "", 800))}</input>`);
    } else if (e.k === "tool") {
      const inputStr = truncate(JSON.stringify(e.input ?? ""), 300);
      const resultStr = truncate(e.result ?? "", 800);
      const a = attrs([
        ["name", e.name],
        ["ok", e.ok ? "true" : "false"],
        ["ms", e.ms],
      ]);
      lines.push(
        `    <tool ${a}>参数：${esc(inputStr)}；结果：${esc(resultStr)}</tool>`,
      );
    } else {
      lines.push(`    <reply>${esc(truncate(e.text ?? "", 800))}</reply>`);
    }
  }
  lines.push("  </flow>");
  lines.push("</recall>");
  return lines.join("\n");
}
