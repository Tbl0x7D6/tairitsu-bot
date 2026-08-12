import type { milky } from "@fraqjs/fraq";
import { xmlifyThread } from "@fraqjs/plugin-ai";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { MessageResources } from "../../preprocess/resources.js";
import type { StoredMessage } from "../../preprocess/chat.js";
import type { QQContext } from "../types.js";

function addFocus(xml: string, messageSeq: number): string {
  return xml.replace(/<message\b([^>]*)>/g, (whole, attributes: string) =>
    new RegExp(`\\bseq="${messageSeq}"`).test(attributes)
      ? `<message${attributes} focus="true">`
      : whole,
  );
}

async function renderMessages(
  qq: QQContext,
  messages: readonly milky.IncomingMessage[],
  resources: MessageResources,
  highlight?: number,
): Promise<string> {
  const stored = messages.filter(
    (message): message is StoredMessage => message.message_scene !== "temp",
  );
  if (stored.length === 0) return "<thread/>";
  const rendered = await xmlifyThread(
    qq.ctx,
    stored,
    resources.xmlifyOptions(),
  );
  resources.merge(rendered);
  return highlight == null
    ? rendered.xmlContent
    : addFocus(rendered.xmlContent, highlight);
}

function asIncomingMessage(
  message: milky.IncomingForwardedMessage,
  peerId: number,
): milky.IncomingFriendMessage {
  // Forward nodes have no sender QQ. A synthetic friend message lets the official XML renderer
  // render every segment while retaining sender_name as the readable nickname.
  return {
    message_scene: "friend",
    peer_id: peerId,
    message_seq: message.message_seq,
    sender_id: 0,
    time: message.time,
    segments: message.segments,
    friend: {
      user_id: 0,
      nickname: message.sender_name,
      remark: "",
    } as milky.FriendEntity,
  };
}

function wrapForwarded(threadXml: string): string {
  const lines = threadXml.split("\n");
  const messages =
    lines.length > 2
      ? lines
          .slice(1, -1)
          .map((line) => (line.startsWith("  ") ? line.slice(2) : line))
      : [];
  return [
    "<forwarded>",
    ...messages.map((line) => `  ${line}`),
    "</forwarded>",
  ].join("\n");
}

/** History, forwarded-message expansion, and recall tools. */
export function createMessageTools(
  qq: QQContext,
  resources: MessageResources,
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
        return { text: await renderMessages(qq, r.messages, resources) };
      },
    }),

    get_forwarded_messages: tool({
      description:
        '展开一条合并转发消息。forwardId 从 <forward id="forwardN"> 原样照抄；嵌套转发会返回新的 forwardN。',
      inputSchema: z.object({
        forwardId: z
          .string()
          .describe("<forward> 的官方资源 ID，例如 forward1"),
      }),
      execute: async ({ forwardId }) => {
        const forward = resources.forward(forwardId);
        if (!forward) {
          return {
            text: `未知转发资源：${forwardId}（从 <forward id=...> 原样照抄）`,
          };
        }
        const r = await qq.client.get_forwarded_messages({
          forward_id: forward.forward_id,
        });
        if (r.messages.length === 0) return { text: "<forwarded/>" };
        const rendered = await xmlifyThread(
          qq.ctx,
          r.messages.map((message) => asIncomingMessage(message, qq.peerId)),
          resources.xmlifyOptions(),
        );
        resources.merge(rendered);
        return { text: wrapForwarded(rendered.xmlContent) };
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
        const size = Math.min(window ?? 14, 30);
        const r = await qq.client.get_history_messages({
          ...sceneArg,
          start_message_seq: messageSeq + Math.floor(size / 2),
          limit: size,
        });
        return {
          text: await renderMessages(qq, r.messages, resources, messageSeq),
        };
      },
    }),
  };

  if (
    qq.scene === "group" &&
    qq.groupId != null &&
    qq.botIsAdmin &&
    qq.senderIsMaster
  ) {
    const groupId = qq.groupId;
    tools.recall_group_message = tool({
      description: "撤回当前群聊中指定 seq 的消息",
      inputSchema: z.object({ messageSeq: z.number().int() }),
      execute: async ({ messageSeq }) => {
        if (!qq.botIsAdmin || !qq.senderIsMaster) {
          return {
            recalled: false,
            error: "只有本群配置的 Bot 管理员可以撤回群消息",
          };
        }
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
