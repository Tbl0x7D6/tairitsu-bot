import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { QQContext } from "../types.js";

/** System/info query tools (all readonly). Group-related tools only exposed in group scenes. */
export function createSystemTools(qq: QQContext): ToolSet {
  const tools: ToolSet = {
    get_user_profile: tool({
      description: "获取指定用户的个人资料（昵称、QID、签名等）",
      inputSchema: z.object({
        userId: z.number().int().describe("用户 QQ 号"),
      }),
      execute: async ({ userId }) => {
        const p = await qq.client.get_user_profile({ user_id: userId });
        return p;
      },
    }),
  };

  if (qq.scene !== "group" || qq.groupId == null) return tools;
  const groupId = qq.groupId;

  tools.get_group_info = tool({
    description: "获取当前群的信息（群名、人数等）",
    inputSchema: z.object({}),
    execute: async () => {
      return qq.client.get_group_info({ group_id: groupId, no_cache: false });
    },
  });

  tools.get_group_member_list = tool({
    description: "获取当前群的成员列表（精简字段）",
    inputSchema: z.object({}),
    execute: async () => {
      const r = await qq.client.get_group_member_list({
        group_id: groupId,
        no_cache: false,
      });
      return {
        count: r.members.length,
        members: r.members.slice(0, 80).map((m) => ({
          user_id: m.user_id,
          name: m.card || m.nickname,
          role: m.role,
          title: m.title || undefined,
        })),
      };
    },
  });

  tools.get_group_member_info = tool({
    description: "获取当前群内某成员的详细信息",
    inputSchema: z.object({ userId: z.number().int().describe("用户 QQ 号") }),
    execute: async ({ userId }) => {
      return qq.client.get_group_member_info({
        group_id: groupId,
        user_id: userId,
        no_cache: false,
      });
    },
  });

  return tools;
}
