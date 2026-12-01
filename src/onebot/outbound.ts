import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { milky } from "@fraqjs/fraq";
import type { OneBotForwardNode, OneBotSegment } from "./types.js";
import { toStr } from "./util.js";

/**
 * Resolve a project-side file reference into something an OneBot v11
 * implementation can consume.
 *
 * The project stages sandbox artifacts as `file://` URIs. A QQ implementation may
 * run in another container or on another host, so a host path is not portable:
 * inline the bytes as `base64://` instead. Remote URLs pass through untouched.
 */
export async function resolveFileReference(uri: string): Promise<string> {
  if (!uri.startsWith("file://")) return uri;
  const bytes = await readFile(fileURLToPath(uri));
  return `base64://${bytes.toString("base64")}`;
}

/** Milky outgoing segments -> OneBot v11 array-format segments. */
export async function toOneBotSegments(
  segments: readonly milky.OutgoingSegment[],
): Promise<OneBotSegment[]> {
  const output: OneBotSegment[] = [];
  for (const segment of segments) {
    switch (segment.type) {
      case "text":
        output.push({ type: "text", data: { text: segment.data.text } });
        break;
      case "mention":
        output.push({ type: "at", data: { qq: String(segment.data.user_id) } });
        break;
      case "mention_all":
        output.push({ type: "at", data: { qq: "all" } });
        break;
      case "face":
        output.push({
          type: "face",
          data: { id: toStr(segment.data.face_id) },
        });
        break;
      case "reply":
        output.push({
          type: "reply",
          data: { id: String(segment.data.message_seq) },
        });
        break;
      case "image": {
        const data: OneBotSegment = {
          type: "image",
          data: { file: await resolveFileReference(segment.data.uri) },
        };
        if (segment.data.sub_type === "sticker") data.data.sub_type = 1;
        if (segment.data.summary) data.data.summary = segment.data.summary;
        output.push(data);
        break;
      }
      case "record":
        output.push({
          type: "record",
          data: { file: await resolveFileReference(segment.data.uri) },
        });
        break;
      case "video":
        output.push({
          type: "video",
          data: { file: await resolveFileReference(segment.data.uri) },
        });
        break;
      case "light_app":
        output.push({
          type: "json",
          data: { data: segment.data.json_payload },
        });
        break;
      case "forward":
        throw new Error(
          "合并转发消息段必须通过 toForwardPlan 发送（OneBot v11 使用 send_*_forward_msg）",
        );
      default:
        throw new Error(
          `OneBot v11 适配层不支持出站消息段 ${(segment as { type: string }).type}`,
        );
    }
  }
  return output;
}

export interface ForwardSendPlan {
  nodes: OneBotForwardNode[];
  title?: string;
  summary?: string;
  prompt?: string;
  /** Number of non-forward segments the caller must send separately (informational). */
  skippedSegments: number;
}

/**
 * Milky merged-forward segment -> OneBot v11 `node` list for `send_*_forward_msg`.
 * Returns null when the message has no forward segment.
 */
export async function toForwardPlan(
  segments: readonly milky.OutgoingSegment[],
): Promise<ForwardSendPlan | null> {
  const forward = segments.find((segment) => segment.type === "forward");
  if (!forward || forward.type !== "forward") return null;
  const nodes: OneBotForwardNode[] = [];
  for (const message of forward.data.messages) {
    nodes.push({
      type: "node",
      data: {
        // node-napcat-ts types node ids/timestamps as strings.
        user_id: String(message.user_id),
        nickname: toStr(message.sender_name) || String(message.user_id),
        ...(message.time != null ? { time: String(message.time) } : {}),
        content: await toOneBotSegments(message.segments),
      },
    });
  }
  return {
    nodes,
    title: forward.data.title ?? undefined,
    summary: forward.data.summary ?? undefined,
    prompt: forward.data.prompt ?? undefined,
    skippedSegments: segments.length - 1,
  };
}
