import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { QQContext } from "../types.js";

/**
 * Group admin tools (dangerous operations). The bot and triggering sender must both be authorized.
 */
export function createGroupAdminTools(qq: QQContext): ToolSet {
  if (
    qq.scene !== "group" ||
    qq.groupId == null ||
    !qq.botIsAdmin ||
    !qq.senderIsMaster
  )
    return {};
  const groupId = qq.groupId;

  const authorized = () =>
    qq.botIsAdmin && qq.senderIsMaster
      ? undefined
      : { ok: false, error: "只有本群配置的 Bot 管理员可以执行群管理操作" };

  return {
    set_group_name: tool({
      description: "修改当前群名称",
      inputSchema: z.object({ name: z.string().describe("新群名") }),
      execute: async ({ name }) => {
        const denied = authorized();
        if (denied) return denied;
        await qq.client.set_group_name({
          group_id: groupId,
          new_group_name: name,
        });
        return { ok: true };
      },
    }),

    kick_group_member: tool({
      description: "把某成员移出当前群",
      inputSchema: z.object({
        userId: z.number().int().describe("被踢用户 QQ 号"),
      }),
      execute: async ({ userId }) => {
        const denied = authorized();
        if (denied) return denied;
        await qq.client.kick_group_member({
          group_id: groupId,
          user_id: userId,
          reject_add_request: false,
        });
        return { ok: true };
      },
    }),

    set_group_whole_mute: tool({
      description: "开启/关闭全员禁言",
      inputSchema: z.object({ enable: z.boolean() }),
      execute: async ({ enable }) => {
        const denied = authorized();
        if (denied) return denied;
        await qq.client.set_group_whole_mute({
          group_id: groupId,
          is_mute: enable,
        });
        return { ok: true, enabled: enable };
      },
    }),

    set_group_member_mute: tool({
      description: "禁言某成员，duration 秒；0 取消禁言",
      inputSchema: z.object({
        userId: z.number().int(),
        duration: z.number().int().describe("秒数，0 取消"),
      }),
      execute: async ({ userId, duration }) => {
        const denied = authorized();
        if (denied) return denied;
        await qq.client.set_group_member_mute({
          group_id: groupId,
          user_id: userId,
          duration,
        });
        return { ok: true, duration };
      },
    }),
  };
}
