import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { Memory } from "../memory/index.js";
import type { QQContext } from "./types.js";

export const MEMORY_WRITE_TOOLS = new Set([
  "edit_person_memory",
  "edit_session_memory",
]);

const operationSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("add"),
    content: z.string().trim().min(1).max(500),
  }),
  z.object({
    op: z.literal("update"),
    id: z.number().int().positive(),
    content: z.string().trim().min(1).max(500),
  }),
  z.object({
    op: z.literal("delete"),
    id: z.number().int().positive(),
  }),
]);

/** Memory tools are always mounted; the phase execution guard decides when they may run. */
export function createMemoryTools(
  memory: Memory,
  qq: QQContext,
  allowedPersonIds: ReadonlySet<number>,
  triggerSeq: number,
  onChanged?: (count: number) => void,
): ToolSet {
  return {
    edit_person_memory: tool({
      description:
        "后台记忆整理专用：添加、更新或删除某个本轮上下文人物的长期记忆。正常回答阶段不要调用。",
      inputSchema: z.object({
        personId: z.number().int().positive(),
        operations: z.array(operationSchema).min(1).max(20),
      }),
      execute: async ({ personId, operations }) => {
        if (!allowedPersonIds.has(personId)) {
          return {
            ok: false,
            error: "只能整理本轮最近上下文中出现过的人",
          };
        }
        const result = await memory.editPerson({
          personId,
          operations,
          scene: qq.scene,
          peerId: qq.peerId,
          triggerSeq,
        });
        onChanged?.(result.changed);
        return { ok: true, changed: result.changed, items: result.items };
      },
    }),
    edit_session_memory: tool({
      description:
        "后台记忆整理专用：添加、更新或删除当前群整体的项目、共识、约定和长期状态。具体人物信息应写入个人记忆。正常回答阶段不要调用。",
      inputSchema: z.object({
        operations: z.array(operationSchema).min(1).max(20),
      }),
      execute: async ({ operations }) => {
        if (qq.scene !== "group") {
          return { ok: false, error: "私聊没有 session 记忆" };
        }
        const result = await memory.editSession({
          peerId: qq.peerId,
          triggerSeq,
          operations,
        });
        onChanged?.(result.changed);
        return { ok: true, changed: result.changed, items: result.items };
      },
    }),
  };
}
