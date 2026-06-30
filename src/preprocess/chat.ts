import {
  type MessagePart,
  renderConversation,
  type RenderedMessage,
} from "../util/segments.js";
import type { HandleRegistry } from "../util/handle-registry.js";

export interface ChatMessage {
  senderId: number;
  senderName: string;
  /** Plain text content (for memory summary / run.input display, line-based, no XML). */
  content: string;
  /** Structured body parts (for main model context rendering as XML cards). File metadata includes private-chat hash. */
  body: MessagePart[];
  time: Date;
  seq?: number;
  /** Short ID (12 hex chars) of the container at the end of processing this message. */
  containerId?: string;
}

/** ChatMessage → RenderedMessage (adding self detection). */
function toRendered(m: ChatMessage, selfId: number): RenderedMessage {
  return {
    time: m.time.toTimeString().slice(0, 8),
    senderId: m.senderId,
    senderName: m.senderName,
    isSelf: m.senderId === selfId,
    seq: m.seq,
    containerId: m.containerId,
    body: m.body,
  };
}

/**
 * Render the "recent multi-user history + current trigger message" as <conversation> XML.
 * <history> is recent messages, <current> is the message to reply to; boundaries are carried
 * by tags, and current also has time. peer-id is identical to memory <group id> (identity bridge).
 * registry uniformly swaps long media/file/forward IDs for short handles, shared across the
 * same run-level instance with tools.
 */
export function mergeMessages(
  history: ChatMessage[],
  trigger: ChatMessage,
  selfId: number,
  scene: "group" | "friend",
  peerId: number,
  registry?: HandleRegistry,
): string {
  return renderConversation({
    scene,
    peerId,
    history: history.map((m) => toRendered(m, selfId)),
    current: toRendered(trigger, selfId),
    registry,
  });
}
