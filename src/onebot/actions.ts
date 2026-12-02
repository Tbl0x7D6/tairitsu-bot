import type { milky } from "@fraqjs/fraq";
import { InboundConverter } from "./inbound.js";
import {
  resolveFileReference,
  toForwardPlan,
  toOneBotSegments,
} from "./outbound.js";
import type {
  OneBotFileResult,
  OneBotForwardMessageResult,
  OneBotForwardNode,
  OneBotGroupInfo,
  OneBotGroupMemberInfo,
  OneBotHistoryResult,
  OneBotLoginInfo,
  OneBotMessageEvent,
  OneBotSendMessageResult,
  OneBotStrangerInfo,
} from "./types.js";
import { isRecord, toId, toNum, toStr } from "./util.js";

/**
 * Milky API endpoint -> OneBot v11 action mapping.
 *
 * The framework kernel (plugin hooks, sessions, router) calls endpoints by name, so
 * this table is the only place protocol field names are translated. Endpoints the
 * project never calls are intentionally absent: they fail loudly instead of silently
 * sending a half-mapped action.
 */

export interface ActionContext {
  call(action: string, params?: Record<string, unknown>): Promise<unknown>;
  inbound: InboundConverter;
  log?(message: string, error?: unknown): void;
}

type Params = Record<string, unknown>;
export type ActionHandler = (
  ctx: ActionContext,
  params: Params,
) => Promise<unknown>;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function sendResult(result: OneBotSendMessageResult | undefined): {
  message_seq: number;
  time: number;
} {
  return { message_seq: toId(result?.message_id), time: nowSeconds() };
}

function memberEntity(
  groupId: number,
  raw: OneBotGroupMemberInfo,
): milky.GroupMemberEntity {
  return {
    user_id: toId(raw.user_id),
    nickname: toStr(raw.nickname) || String(toId(raw.user_id)),
    sex: raw.sex === "male" || raw.sex === "female" ? raw.sex : "unknown",
    group_id: toId(raw.group_id) || groupId,
    card: toStr(raw.card),
    title: toStr(raw.title),
    level: toNum(raw.level),
    role: raw.role === "owner" || raw.role === "admin" ? raw.role : "member",
    join_time: toNum(raw.join_time),
    last_sent_time: toNum(raw.last_sent_time),
    shut_up_end_time:
      raw.shut_up_timestamp != null ? toNum(raw.shut_up_timestamp) : undefined,
  };
}

function groupEntity(raw: OneBotGroupInfo): milky.GroupEntity {
  return {
    group_id: toId(raw.group_id),
    group_name: toStr(raw.group_name),
    member_count: toNum(raw.member_count),
    max_member_count: toNum(raw.max_member_count),
    remark: "",
    created_time: 0,
    description: "",
    question: "",
    announcement: "",
  };
}

/** Try actions in order; used for implementation-specific poke action names. */
async function firstSupported(
  ctx: ActionContext,
  attempts: readonly { action: string; params: Params }[],
): Promise<void> {
  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      await ctx.call(attempt.action, attempt.params);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(
        `OneBot v11 无可用动作: ${attempts.map((a) => a.action).join(", ")}`,
      );
}

/**
 * `prompt`/`summary` are node-level fields in OneBot implementations; the project sets them
 * on the merged-forward segment, so they are attached to the first node.
 */
function applyForwardMeta(
  nodes: OneBotForwardNode[],
  plan: { prompt?: string; summary?: string },
): OneBotForwardNode[] {
  if (!plan.prompt && !plan.summary) return nodes;
  const [first, ...rest] = nodes;
  if (!first) return nodes;
  return [
    {
      type: "node",
      data: {
        ...first.data,
        ...(plan.prompt ? { prompt: plan.prompt } : {}),
        ...(plan.summary ? { summary: plan.summary } : {}),
      },
    },
    ...rest,
  ];
}

function unsupported(endpoint: string): ActionHandler {
  return async () => {
    throw new Error(
      `OneBot v11 适配层未实现 endpoint ${endpoint}；该项目当前未使用，若需要请补充 actions.ts 映射`,
    );
  };
}

async function sendMessage(
  ctx: ActionContext,
  scene: "group" | "friend",
  target: Params,
  message: unknown,
): Promise<{ message_seq: number; time: number }> {
  const segments = (
    Array.isArray(message) ? message : []
  ) as milky.OutgoingSegment[];
  const plan = await toForwardPlan(segments);
  if (plan) {
    if (plan.skippedSegments > 0)
      ctx.log?.(
        `合并转发消息中混有 ${plan.skippedSegments} 个普通消息段；OneBot v11 转发接口只接受 node 列表，已忽略`,
      );
    const action =
      scene === "group" ? "send_group_forward_msg" : "send_private_forward_msg";
    const nodes = applyForwardMeta(plan.nodes, plan);
    let result: OneBotSendMessageResult | undefined;
    try {
      // OneBot v11 规范用 `messages` 承载 node 列表。
      result = (await ctx.call(action, {
        ...target,
        messages: nodes,
      })) as OneBotSendMessageResult | undefined;
    } catch (error) {
      // 部分实现（NapCat 系）只接受 `message` 键。
      ctx.log?.(`${action} 以 messages 键发送失败，回退 message 键重试`, error);
      result = (await ctx.call(action, {
        ...target,
        message: nodes,
      })) as OneBotSendMessageResult | undefined;
    }
    return sendResult(result);
  }
  const action = scene === "group" ? "send_group_msg" : "send_private_msg";
  const result = (await ctx.call(action, {
    ...target,
    message: await toOneBotSegments(segments),
    auto_escape: false,
  })) as OneBotSendMessageResult | undefined;
  return sendResult(result);
}

async function history(
  ctx: ActionContext,
  params: Params,
): Promise<{ messages: milky.IncomingMessage[]; next_message_seq?: number }> {
  const scene = toStr(params.message_scene, "group");
  const peerId = toId(params.peer_id);
  const count = Math.max(1, toNum(params.limit, 20));
  const start = params.start_message_seq;
  const action =
    scene === "group" ? "get_group_msg_history" : "get_friend_msg_history";
  const result = (await ctx.call(action, {
    ...(scene === "group" ? { group_id: peerId } : { user_id: peerId }),
    ...(start != null ? { message_seq: toId(start) } : {}),
    count,
  })) as OneBotHistoryResult | undefined;
  const messages: milky.IncomingMessage[] = [];
  for (const item of result?.messages ?? []) {
    if (!isRecord(item)) continue;
    messages.push(
      await ctx.inbound.message(item as OneBotMessageEvent, {
        scene: scene === "group" ? "group" : "friend",
        peerId,
      }),
    );
  }
  return { messages };
}

/** Every mapped Milky endpoint name (documentation + tests). */
export const ONE_BOT_ENDPOINTS = [
  "get_login_info",
  "get_user_profile",
  "get_group_info",
  "get_group_member_info",
  "get_group_member_list",
  "send_private_message",
  "send_group_message",
  "recall_private_message",
  "recall_group_message",
  "get_message",
  "get_history_messages",
  "get_resource_temp_url",
  "get_forwarded_messages",
  "send_friend_nudge",
  "send_group_nudge",
  "set_group_name",
  "set_group_member_mute",
  "set_group_whole_mute",
  "kick_group_member",
  "upload_private_file",
  "upload_group_file",
  "get_private_file_download_url",
  "get_group_file_download_url",
] as const;

export const ENDPOINTS: Record<string, ActionHandler> = {
  async get_login_info(ctx) {
    const info = (await ctx.call("get_login_info")) as
      OneBotLoginInfo | undefined;
    return { uin: toId(info?.user_id), nickname: toStr(info?.nickname) };
  },

  async get_user_profile(ctx, params) {
    const info = (await ctx.call("get_stranger_info", {
      user_id: toId(params.user_id),
      no_cache: false,
    })) as OneBotStrangerInfo | undefined;
    return {
      nickname: toStr(info?.nickname) || toStr(info?.nick),
      qid: toStr(info?.qid) || toStr(info?.uid),
      age: toNum(info?.age),
      sex:
        info?.sex === "male" || info?.sex === "female" ? info.sex : "unknown",
      remark: "",
      bio: toStr(info?.longNick ?? info?.sign),
      level: toNum(info?.level),
      country: toStr(info?.country),
      city: toStr(info?.city),
      school: toStr(info?.school),
    };
  },

  async get_group_info(ctx, params) {
    const groupId = toId(params.group_id);
    const info = (await ctx.call("get_group_info", {
      group_id: groupId,
      no_cache: params.no_cache === true,
    })) as OneBotGroupInfo | undefined;
    return {
      group: groupEntity({
        ...(isRecord(info) ? info : {}),
        group_id: info?.group_id ?? groupId,
      }),
    };
  },

  async get_group_member_info(ctx, params) {
    const groupId = toId(params.group_id);
    const member = (await ctx.call("get_group_member_info", {
      group_id: groupId,
      user_id: toId(params.user_id),
      no_cache: params.no_cache === true,
    })) as OneBotGroupMemberInfo | undefined;
    return {
      member: memberEntity(
        groupId,
        isRecord(member) ? member : { user_id: toId(params.user_id) },
      ),
    };
  },

  async get_group_member_list(ctx, params) {
    const groupId = toId(params.group_id);
    const list = (await ctx.call("get_group_member_list", {
      group_id: groupId,
      no_cache: params.no_cache === true,
    })) as OneBotGroupMemberInfo[] | undefined;
    return {
      members: (Array.isArray(list) ? list : []).map((member) =>
        memberEntity(groupId, member),
      ),
    };
  },

  send_private_message(ctx, params) {
    return sendMessage(
      ctx,
      "friend",
      { user_id: toId(params.user_id) },
      params.message,
    );
  },

  send_group_message(ctx, params) {
    return sendMessage(
      ctx,
      "group",
      { group_id: toId(params.group_id) },
      params.message,
    );
  },

  async recall_private_message(ctx, params) {
    await ctx.call("delete_msg", { message_id: toId(params.message_seq) });
    return {};
  },

  async recall_group_message(ctx, params) {
    await ctx.call("delete_msg", { message_id: toId(params.message_seq) });
    return {};
  },

  async get_message(ctx, params) {
    const scene = toStr(params.message_scene, "group");
    const peerId = toId(params.peer_id);
    const message = (await ctx.call("get_msg", {
      message_id: toId(params.message_seq),
    })) as OneBotMessageEvent | undefined;
    if (!isRecord(message))
      throw new Error(
        `OneBot v11 get_msg 未返回消息 ${toId(params.message_seq)}`,
      );
    return {
      message: await ctx.inbound.message(message, {
        scene: scene === "group" ? "group" : "friend",
        peerId,
      }),
    };
  },

  get_history_messages(ctx, params) {
    return history(ctx, params);
  },

  async get_resource_temp_url(ctx, params) {
    const resourceId = toStr(params.resource_id);
    for (const action of ["get_image", "get_record"]) {
      try {
        const result = (await ctx.call(action, { file: resourceId })) as
          OneBotFileResult | undefined;
        const url = toStr(result?.url ?? result?.file_url);
        if (url) return { url };
      } catch {
        // Try the next media action; both are implementation-provided extensions.
      }
    }
    throw new Error(`OneBot v11 无法刷新资源临时链接: ${resourceId}`);
  },

  async get_forwarded_messages(ctx, params) {
    const forwardId = toStr(params.forward_id);
    let result: OneBotForwardMessageResult | undefined;
    try {
      // OneBot v11 规范参数名为 `id`。
      result = (await ctx.call("get_forward_msg", {
        id: forwardId,
      })) as OneBotForwardMessageResult | undefined;
    } catch (error) {
      // NapCat 系实现使用 `message_id`。
      ctx.log?.(
        "get_forward_msg 以 id 参数调用失败，回退 message_id 重试",
        error,
      );
      result = (await ctx.call("get_forward_msg", {
        message_id: forwardId,
      })) as OneBotForwardMessageResult | undefined;
    }
    const nodes = result?.messages ?? [];
    const messages: milky.IncomingForwardedMessage[] = [];
    for (const [index, node] of nodes.entries()) {
      const nodeData = isRecord(node) && isRecord(node.data) ? node.data : {};
      const sender = isRecord(node) && isRecord(node.sender) ? node.sender : {};
      const content =
        nodeData.content ??
        (isRecord(node) ? node.message : undefined) ??
        (isRecord(node) ? node.raw_message : undefined);
      const senderName =
        toStr(nodeData.nickname) ||
        toStr(nodeData.name) ||
        toStr(sender.card) ||
        toStr(sender.nickname) ||
        toStr(isRecord(node) ? node.nickname : undefined);
      const time = toNum(
        nodeData.time ?? (isRecord(node) ? node.time : undefined),
        nowSeconds(),
      );
      messages.push({
        message_seq: index + 1,
        sender_name: senderName,
        avatar_url: "",
        time,
        segments: await ctx.inbound.segments(
          Array.isArray(content) || typeof content === "string"
            ? (content as OneBotMessageEvent["message"])
            : [],
          { scene: "friend", peerId: 0, resolveQuotes: false },
        ),
      });
    }
    return { messages };
  },

  async send_friend_nudge(ctx, params) {
    const userId = toId(params.user_id);
    await firstSupported(ctx, [
      { action: "friend_poke", params: { user_id: userId } },
      { action: "send_poke", params: { user_id: userId } },
    ]);
    return {};
  },

  async send_group_nudge(ctx, params) {
    const groupId = toId(params.group_id);
    const userId = toId(params.user_id);
    await firstSupported(ctx, [
      { action: "group_poke", params: { group_id: groupId, user_id: userId } },
      { action: "send_poke", params: { group_id: groupId, user_id: userId } },
    ]);
    return {};
  },

  async set_group_name(ctx, params) {
    await ctx.call("set_group_name", {
      group_id: toId(params.group_id),
      group_name: toStr(params.new_group_name),
    });
    return {};
  },

  async set_group_member_mute(ctx, params) {
    await ctx.call("set_group_ban", {
      group_id: toId(params.group_id),
      user_id: toId(params.user_id),
      duration: toNum(params.duration),
    });
    return {};
  },

  async set_group_whole_mute(ctx, params) {
    await ctx.call("set_group_whole_ban", {
      group_id: toId(params.group_id),
      enable: params.is_mute !== false,
    });
    return {};
  },

  async kick_group_member(ctx, params) {
    await ctx.call("set_group_kick", {
      group_id: toId(params.group_id),
      user_id: toId(params.user_id),
      reject_add_request: params.reject_add_request === true,
    });
    return {};
  },

  async upload_private_file(ctx, params) {
    const result = (await ctx.call("upload_private_file", {
      user_id: toId(params.user_id),
      file: await resolveFileReference(toStr(params.file_uri)),
      name: toStr(params.file_name),
    })) as OneBotFileResult | undefined;
    return { file_id: toStr(result?.file_id) };
  },

  async upload_group_file(ctx, params) {
    const result = (await ctx.call("upload_group_file", {
      group_id: toId(params.group_id),
      folder: toStr(params.parent_folder_id, "/") || "/",
      file: await resolveFileReference(toStr(params.file_uri)),
      name: toStr(params.file_name),
    })) as OneBotFileResult | undefined;
    return { file_id: toStr(result?.file_id) };
  },

  async get_private_file_download_url(ctx, params) {
    const result = (await ctx.call("get_private_file_url", {
      user_id: toId(params.user_id),
      file_id: toStr(params.file_id),
    })) as OneBotFileResult | undefined;
    const url = toStr(result?.url ?? result?.file_url);
    if (!url) throw new Error("OneBot v11 未返回私聊文件下载链接");
    return { download_url: url };
  },

  async get_group_file_download_url(ctx, params) {
    const result = (await ctx.call("get_group_file_url", {
      group_id: toId(params.group_id),
      file_id: toStr(params.file_id),
    })) as OneBotFileResult | undefined;
    const url = toStr(result?.url ?? result?.file_url);
    if (!url) throw new Error("OneBot v11 未返回群文件下载链接");
    return { download_url: url };
  },
};

for (const endpoint of [
  "send_group_message_reaction",
  "get_friend_list",
  "get_friend_info",
  "get_group_list",
  "get_impl_info",
  "get_cookies",
  "get_csrf_token",
  "get_custom_face_url_list",
  "set_avatar",
  "set_nickname",
  "set_bio",
  "set_group_avatar",
  "set_group_member_card",
  "set_group_member_special_title",
  "set_group_member_admin",
  "delete_friend",
  "quit_group",
  "get_peer_pins",
  "set_peer_pin",
  "mark_message_as_read",
  "get_group_announcements",
  "send_group_announcement",
  "delete_group_announcement",
  "get_group_essence_messages",
  "set_group_essence_message",
  "get_group_files",
  "move_group_file",
  "rename_group_file",
  "delete_group_file",
  "persist_group_file",
  "create_group_folder",
  "rename_group_folder",
  "delete_group_folder",
  "get_group_notifications",
  "send_profile_like",
  "get_friend_requests",
  "accept_friend_request",
  "reject_friend_request",
  "accept_group_request",
  "reject_group_request",
  "accept_group_invitation",
  "reject_group_invitation",
]) {
  if (!ENDPOINTS[endpoint]) ENDPOINTS[endpoint] = unsupported(endpoint);
}
