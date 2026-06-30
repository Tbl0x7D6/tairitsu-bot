import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { milky } from "@fraqjs/fraq";
import type { QQContext } from "../types.js";
import {
  extractBody,
  renderForwarded,
  renderMessageCard,
  type RenderedMessage,
} from "../../util/segments.js";
import type { HandleRegistry } from "../../util/handle-registry.js";

function fmt(
  messages: readonly milky.IncomingMessage[],
  opts: { highlight?: number; selfId?: number; registry?: HandleRegistry },
): string {
  const cards: string[] = [];
  for (const m of messages) {
    const name =
      m.message_scene === "group"
        ? m.group_member.card || m.group_member.nickname || String(m.sender_id)
        : String(m.sender_id);
    // Shares renderMessageCard + same registry with mergeMessages — single card format definition,
    // and file/forward handles are consistent between "fixed context" and "tool fetch" (same dedup key).
    const rm: RenderedMessage = {
      time: new Date(m.time * 1000).toTimeString().slice(0, 8),
      senderId: m.sender_id,
      senderName: name,
      isSelf: opts.selfId != null && m.sender_id === opts.selfId,
      seq: m.message_seq,
      body: extractBody(m.segments, opts.selfId),
      highlight: opts.highlight != null && m.message_seq === opts.highlight,
    };
    cards.push(renderMessageCard(rm, opts.registry));
  }
  return cards.join("\n");
}

/** History message query + recall. */
export function createMessageTools(
  qq: QQContext,
  /** Per-run handle registry, shared with download_file and fixed context:
   *  register handles during fmt rendering, get_forwarded_messages resolves via it. */
  registry: HandleRegistry,
): ToolSet {
  const sceneArg = { message_scene: qq.scene, peer_id: qq.peerId } as const;

  const tools: ToolSet = {
    get_recent_messages: tool({
      description: "获取当前会话最近的聊天记录",
      inputSchema: z.object({
        count: z.number().int().optional().describe("条数，默认 10，最多 30"),
      }),
      execute: async ({ count }) => {
        const r = await qq.client.get_history_messages({
          ...sceneArg,
          limit: Math.min(count ?? 10, 30),
        });
        return { text: fmt(r.messages, { selfId: qq.selfId, registry }) };
      },
    }),

    get_forwarded_messages: tool({
      description:
        '展开一条合并转发消息的内容。forwardId 从消息里的 <forward id=""/> 卡片原样照抄（如 f3）。' +
        "返回转发里的每条消息（<forwarded> 卡片）。注意：转发内的发送者只有 name 没有 QQ 号。",
      inputSchema: z.object({
        forwardId: z
          .string()
          .describe("<forward> 卡片里的 id（原样照抄，如 f3）"),
      }),
      execute: async ({ forwardId }) => {
        // Handle → raw forward_id; clear error for non-forward or unknown handles
        const entry = registry.resolve(forwardId);
        if (!entry) {
          return {
            text: `未知转发句柄：${forwardId}（从 <forward id=.../> 原样照抄）`,
          };
        }
        if (entry.kind !== "forward") {
          return {
            text: `${forwardId} 不是转发句柄（是 ${entry.kind}），不能用于展开转发`,
          };
        }
        const r = await qq.client.get_forwarded_messages({
          forward_id: entry.rawId,
        });
        // Pass registry through: nested media/file/forward IDs in forwarded messages
        // need short handles for downstream tools to resolve
        return { text: renderForwarded(r.messages, registry, qq.selfId) };
      },
    }),

    get_message_context: tool({
      description:
        '获取指定 seq 消息附近的上下文，目标消息以 focus="true" 属性标记',
      inputSchema: z.object({
        messageSeq: z.number().int().describe("目标消息序号"),
        window: z
          .number()
          .int()
          .optional()
          .describe("窗口大小，默认 14，最多 30"),
      }),
      execute: async ({ messageSeq, window }) => {
        const w = Math.min(window ?? 14, 30);
        const r = await qq.client.get_history_messages({
          ...sceneArg,
          start_message_seq: messageSeq + Math.floor(w / 2),
          limit: w,
        });
        return {
          text: fmt(r.messages, {
            highlight: messageSeq,
            selfId: qq.selfId,
            registry,
          }),
        };
      },
    }),
  };

  if (qq.scene === "group" && qq.groupId != null) {
    const groupId = qq.groupId;
    tools.recall_group_message = tool({
      description: "撤回当前群聊中指定 seq 的消息",
      inputSchema: z.object({ messageSeq: z.number().int() }),
      execute: async ({ messageSeq }) => {
        await qq.client.recall_group_message({
          group_id: groupId,
          message_seq: messageSeq,
        });
        return { recalled: true };
      },
    });
  } else if (qq.scene === "friend") {
    tools.recall_private_message = tool({
      description: "撤回当前私聊中指定 seq 的消息",
      inputSchema: z.object({ messageSeq: z.number().int() }),
      execute: async ({ messageSeq }) => {
        await qq.client.recall_private_message({
          user_id: qq.senderId,
          message_seq: messageSeq,
        });
        return { recalled: true };
      },
    });
  }

  return tools;
}
