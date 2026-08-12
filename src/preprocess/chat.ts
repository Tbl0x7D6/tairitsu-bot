import type { Context, milky } from "@fraqjs/fraq";
import { xmlify, xmlifyThread } from "@fraqjs/plugin-ai";
import { extractContent } from "../util/segments.js";
import { MessageResources } from "./resources.js";

export type StoredMessage = Exclude<
  milky.IncomingMessage,
  { message_scene: "temp" }
>;

/** Cached message metadata used by memory plus the original Milky message used by official XML rendering. */
export interface ChatMessage {
  raw: StoredMessage;
  senderId: number;
  senderName: string;
  content: string;
  time: Date;
  seq: number;
  /** Short ID of the sandbox used while processing this message. */
  containerId?: string;
}

export function createChatMessage(message: StoredMessage): ChatMessage {
  const senderName =
    message.message_scene === "group"
      ? message.group_member.card ||
        message.group_member.nickname ||
        String(message.sender_id)
      : String(message.sender_id);
  return {
    raw: message,
    senderId: message.sender_id,
    senderName,
    content: extractContent(message.segments),
    time: new Date(message.time * 1000),
    seq: message.message_seq,
  };
}

/** Build a minimal canonical self text message for the active in-memory conversation cache. */
export function createSelfTextMessage(o: {
  scene: "group" | "friend";
  peerId: number;
  selfId: number;
  botName: string;
  text: string;
  seq: number;
  time?: number;
}): ChatMessage {
  const time = o.time ?? Math.floor(Date.now() / 1000);
  const common = {
    message_scene: o.scene,
    peer_id: o.peerId,
    message_seq: o.seq,
    sender_id: o.selfId,
    time,
    segments: [{ type: "text" as const, data: { text: o.text } }],
  };
  const raw: StoredMessage =
    o.scene === "group"
      ? ({
          ...common,
          message_scene: "group",
          group: {
            group_id: o.peerId,
            group_name: String(o.peerId),
            member_count: 0,
            max_member_count: 0,
            remark: "",
            created_time: 0,
            description: "",
            question: "",
            announcement: "",
          },
          group_member: {
            user_id: o.selfId,
            nickname: o.botName,
            card: o.botName,
            sex: "unknown",
            role: "member",
            group_id: o.peerId,
            title: "",
            level: 0,
            join_time: 0,
            last_sent_time: time,
          },
        } satisfies StoredMessage)
      : ({
          ...common,
          message_scene: "friend",
          friend: {
            user_id: o.selfId,
            nickname: o.botName,
            sex: "unknown",
            qid: "",
            remark: "",
            category: { category_id: 0, category_name: "" },
          },
        } satisfies StoredMessage);
  return {
    raw,
    senderId: o.selfId,
    senderName: o.botName,
    content: o.text,
    time: new Date(time * 1000),
    seq: o.seq,
  };
}

function indent(block: string, pad: string): string {
  return block
    .split("\n")
    .map((line) => `${pad}${line}`)
    .join("\n");
}

function threadMessages(xml: string): string {
  const lines = xml.split("\n");
  return lines.length > 2
    ? lines
        .slice(1, -1)
        .map((line) => (line.startsWith("  ") ? line.slice(2) : line))
        .join("\n")
    : "";
}

/** Add project-only sandbox identity without reimplementing Milky segment rendering. */
function addContainerAttributes(
  xml: string,
  messages: readonly ChatMessage[],
): string {
  let index = 0;
  return xml.replace(/<message\b([^>]*)>/g, (whole, attributes: string) => {
    const containerId = messages[index++]?.containerId;
    return containerId
      ? `<message${attributes} container="${containerId}">`
      : whole;
  });
}

/**
 * Render the recent history and the trigger with explicit project boundaries.
 * Milky message bodies and resource IDs come exclusively from the official plugin-ai XML helpers.
 */
export async function mergeMessages(
  ctx: Context,
  history: ChatMessage[],
  trigger: ChatMessage,
  scene: "group" | "friend",
  peerId: number,
  resources: MessageResources,
): Promise<string> {
  let historyXml = "";
  if (history.length > 0) {
    const rendered = await xmlifyThread(
      ctx,
      history.map((message) => message.raw),
      resources.xmlifyOptions(),
    );
    resources.merge(rendered);
    historyXml = threadMessages(
      addContainerAttributes(rendered.xmlContent, history),
    );
  }

  const current = await xmlify(ctx, trigger.raw, resources.xmlifyOptions());
  resources.merge(current);

  const lines = [`<conversation peer-type="${scene}" peer-id="${peerId}">`];
  if (historyXml) {
    lines.push("  <history>", indent(historyXml, "    "), "  </history>");
  }
  lines.push(
    "  <current>",
    indent(current.xmlContent, "    "),
    "  </current>",
    "</conversation>",
  );
  return lines.join("\n");
}
