import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { Memory } from "../memory/index.js";
import type { QQContext } from "./types.js";
import { renderRecall } from "../util/segments.js";

/**
 * recall_memory: recall the full flow of a specific interaction by seq, returning a <recall> XML card.
 * peerId is injected via QQContext closure (not in schema); seq comes from history <message seq="N">.
 * Returns session summary + original flow (input / tool calls / reply), sharing identity vocabulary
 * with message cards. Reflection is NOT queried through this tool (auto-injected into context).
 */
export function createRecallMemoryTool(memory: Memory, qq: QQContext): ToolSet {
  return {
    recall_memory: tool({
      description:
        '回忆某次具体互动的完整经过。输入历史消息里 <message seq="N"> 的 seq 号，' +
        "返回那次的概括和原始流程（你的输入、调用的工具、你的回复，<recall> 卡片）。" +
        "reflection 已自动在上下文里，不需要用此工具查。",
      inputSchema: z.object({
        seq: z.number().int().describe('历史消息 <message seq="N"> 的 seq 号'),
      }),
      execute: async ({ seq }) => {
        const r = await memory.recall(qq.peerId, seq);
        if (!r.ok || !r.observation || !r.transcript) {
          return { text: r.error ?? "没有这条记忆记录" };
        }
        return {
          text: renderRecall({
            seq,
            ts: r.observation.ts,
            senderId: r.observation.senderId,
            senderName: r.observation.senderName,
            summary: r.observation.summary,
            transcript: r.transcript,
          }),
        };
      },
    }),
  };
}
