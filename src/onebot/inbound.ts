import type { EventMap, milky } from "@fraqjs/fraq";
import { parseCQString } from "./cq.js";
import type {
  OneBotGroupInfo,
  OneBotMessageEvent,
  OneBotRawSegment,
  OneBotSender,
} from "./types.js";
import { isRecord, toId, toNum, TtlCache, toStr } from "./util.js";

/** Union of every Milky-shaped framework event this adapter can produce. */
export type MilkyEvent = EventMap[keyof EventMap];

export interface InboundConverterOptions {
  /** Invoke a raw OneBot v11 action (used for group profile and quoted-message lookups). */
  call(action: string, params?: Record<string, unknown>): Promise<unknown>;
  /** TTL for cached group profiles. Default 10 minutes. */
  groupInfoTtlMs?: number;
  /** TTL for cached quoted-message senders. Default 5 minutes. */
  quotedMessageTtlMs?: number;
  log?(message: string, error?: unknown): void;
}

type Scene = "friend" | "group" | "temp";

interface SegmentOptions {
  scene: Scene;
  peerId: number;
  /** Resolve `[CQ:reply,id=..]` into sender/time/segments through get_msg. */
  resolveQuotes: boolean;
}

const DEFAULT_GROUP_INFO_TTL_MS = 10 * 60 * 1000;
const DEFAULT_QUOTED_MESSAGE_TTL_MS = 5 * 60 * 1000;

function sexOf(value: unknown): "male" | "female" | "unknown" {
  return value === "male" || value === "female" ? value : "unknown";
}

function roleOf(value: unknown): "owner" | "admin" | "member" {
  return value === "owner" || value === "admin" ? value : "member";
}

function messageSegments(message: OneBotMessageEvent): OneBotRawSegment[] {
  if (Array.isArray(message.message)) return message.message;
  if (typeof message.message === "string")
    return parseCQString(message.message);
  if (typeof message.raw_message === "string")
    return parseCQString(message.raw_message);
  return [];
}

/**
 * OneBot v11 event -> framework (Milky-shaped) event.
 *
 * The project kernel and its plugins are typed on the framework's internal message
 * model, so this converter is the single place where OneBot v11 payloads become
 * internal messages. Everything above it (gate, prompt rendering, tools, memory)
 * keeps working unchanged.
 */
export class InboundConverter {
  private readonly groups: TtlCache<number, milky.GroupEntity>;
  private readonly quotes: TtlCache<number, milky.IncomingReplySegment["data"]>;
  private readonly call: InboundConverterOptions["call"];
  private readonly log: NonNullable<InboundConverterOptions["log"]>;

  constructor(options: InboundConverterOptions) {
    this.call = options.call;
    this.log = options.log ?? (() => {});
    this.groups = new TtlCache(
      options.groupInfoTtlMs ?? DEFAULT_GROUP_INFO_TTL_MS,
    );
    this.quotes = new TtlCache(
      options.quotedMessageTtlMs ?? DEFAULT_QUOTED_MESSAGE_TTL_MS,
    );
  }

  async convert(raw: unknown): Promise<MilkyEvent | null> {
    if (!isRecord(raw)) return null;
    const postType = toStr(raw.post_type);
    const time = toNum(raw.time, Math.floor(Date.now() / 1000));
    const selfId = toId(raw.self_id);

    switch (postType) {
      case "message":
        return {
          event_type: "message_receive",
          time,
          self_id: selfId,
          data: await this.message(raw as unknown as OneBotMessageEvent),
        };
      case "message_sent":
        // Milky has no "self message echoed" event; OutgoingMessageStorePlugin
        // persists sends through get_message instead.
        return null;
      case "notice":
        return this.notice(raw, time, selfId);
      case "request":
        return this.request(raw, time, selfId);
      case "meta_event":
        return this.meta(raw, time, selfId);
      default:
        return null;
    }
  }

  /** Convert one OneBot v11 message object (event or history row) into the internal model. */
  async message(
    event: OneBotMessageEvent,
    fallback?: { scene?: Scene; peerId?: number },
  ): Promise<milky.IncomingMessage> {
    const time = toNum(event.time, Math.floor(Date.now() / 1000));
    const senderId = toId(event.sender?.user_id ?? event.user_id);
    const messageSeq = toId(event.message_seq ?? event.message_id);
    const explicitScene: Scene | undefined =
      event.message_type === "group" || event.group_id != null
        ? "group"
        : event.message_type === "private"
          ? event.sub_type === "group"
            ? "temp"
            : "friend"
          : undefined;
    const scene: Scene = explicitScene ?? fallback?.scene ?? "friend";
    // `get_msg`/history rows may omit group_id; the caller's peer wins in that case.
    const peerId = toId(
      scene === "group"
        ? (event.group_id ?? fallback?.peerId)
        : (event.user_id ?? fallback?.peerId),
    );

    const segments = await this.segments(messageSegments(event), {
      scene,
      peerId,
      resolveQuotes: true,
    });

    if (scene === "group") {
      return {
        message_scene: "group",
        peer_id: peerId,
        message_seq: messageSeq,
        sender_id: senderId,
        time,
        segments,
        group: await this.groupEntity(peerId),
        group_member: this.groupMember(peerId, senderId, event.sender, time),
      };
    }

    if (scene === "temp") {
      return {
        message_scene: "temp",
        peer_id: peerId,
        message_seq: messageSeq,
        sender_id: senderId,
        time,
        segments,
      };
    }

    return {
      message_scene: "friend",
      peer_id: peerId,
      message_seq: messageSeq,
      sender_id: senderId,
      time,
      segments,
      friend: {
        user_id: senderId,
        nickname: toStr(event.sender?.nickname) || String(senderId),
        sex: sexOf(event.sender?.sex),
        qid: "",
        remark: "",
        category: { category_id: 0, category_name: "" },
      },
    };
  }

  /** Convert OneBot v11 segments into the internal segment model. */
  async segments(
    raw: readonly OneBotRawSegment[] | string,
    options: SegmentOptions,
  ): Promise<milky.IncomingSegment[]> {
    const input = typeof raw === "string" ? parseCQString(raw) : raw;
    const output: milky.IncomingSegment[] = [];
    for (const segment of input) {
      const converted = await this.segment(segment, options);
      if (converted) output.push(converted);
    }
    return output;
  }

  private async segment(
    segment: OneBotRawSegment,
    options: SegmentOptions,
  ): Promise<milky.IncomingSegment | null> {
    const data = (segment.data ?? {}) as Record<string, unknown>;
    switch (segment.type) {
      case "text":
        // CQ strings are unescaped by parseCQString; array-format text is verbatim.
        return { type: "text", data: { text: toStr(data.text) } };
      case "at": {
        const qq = toStr(data.qq);
        if (qq === "all") return { type: "mention_all", data: {} };
        return {
          type: "mention",
          data: { user_id: toId(qq), name: toStr(data.name) },
        };
      }
      case "face":
        return {
          type: "face",
          data: { face_id: toStr(data.id), is_large: false },
        };
      case "reply":
        return {
          type: "reply",
          data: options.resolveQuotes
            ? await this.quotedMessage(toId(data.id), options)
            : {
                message_seq: toId(data.id),
                sender_id: 0,
                time: 0,
                segments: [],
              },
        };
      case "image":
        return {
          type: "image",
          data: {
            resource_id: toStr(data.file),
            temp_url: toStr(data.url),
            width: 0,
            height: 0,
            summary: toStr(data.summary),
            sub_type: toNum(data.sub_type) === 1 ? "sticker" : "normal",
          },
        };
      case "record":
        return {
          type: "record",
          data: {
            resource_id: toStr(data.file),
            temp_url: toStr(data.url),
            duration: 0,
          },
        };
      case "video":
        return {
          type: "video",
          data: {
            resource_id: toStr(data.file),
            temp_url: toStr(data.url),
            width: 0,
            height: 0,
            duration: 0,
          },
        };
      case "file":
        return {
          type: "file",
          data: {
            file_id: toStr(data.file_id ?? data.file),
            file_name: toStr(data.name ?? data.file),
            file_size: toNum(data.file_size),
            file_hash:
              typeof data.file_hash === "string" ? data.file_hash : undefined,
          },
        };
      case "forward":
        return {
          type: "forward",
          data: {
            forward_id: toStr(data.id),
            title: "",
            preview: [],
            summary: "",
          },
        };
      case "json":
        return {
          type: "light_app",
          data: { app_name: "", json_payload: toStr(data.data) },
        };
      case "xml":
        return {
          type: "xml",
          data: { service_id: 0, xml_payload: toStr(data.data) },
        };
      case "markdown":
        return { type: "markdown", data: { content: toStr(data.content) } };
      case "mface":
      case "marketface":
        return {
          type: "market_face",
          data: {
            emoji_package_id: toNum(data.emoji_package_id),
            emoji_id: toStr(data.emoji_id),
            key: toStr(data.key),
            summary: toStr(data.summary),
            url: toStr(data.url),
          },
        };
      default:
        // Unmapped OneBot segment types are dropped: the framework has no
        // equivalent and keeping an unknown field would break prompt rendering.
        return null;
    }
  }

  private async quotedMessage(
    messageId: number,
    options: SegmentOptions,
  ): Promise<milky.IncomingReplySegment["data"]> {
    const cached = this.quotes.get(messageId);
    if (cached) return cached;
    const fallback: milky.IncomingReplySegment["data"] = {
      message_seq: messageId,
      sender_id: 0,
      time: 0,
      segments: [],
    };
    if (!Number.isSafeInteger(messageId) || messageId <= 0) return fallback;
    try {
      const quoted = (await this.call("get_msg", {
        message_id: messageId,
      })) as OneBotMessageEvent | undefined;
      if (!isRecord(quoted)) return fallback;
      const senderId = toId(quoted.sender?.user_id ?? quoted.user_id);
      const data: milky.IncomingReplySegment["data"] = {
        message_seq: toId(quoted.message_seq ?? quoted.message_id ?? messageId),
        sender_id: senderId,
        sender_name:
          toStr(quoted.sender?.card || quoted.sender?.nickname) || null,
        time: toNum(quoted.time, 0),
        segments: await this.segments(
          messageSegments({
            ...(quoted as OneBotMessageEvent),
            message: quoted.message ?? [],
          }),
          { ...options, resolveQuotes: false },
        ),
      };
      this.quotes.set(messageId, data);
      return data;
    } catch (error) {
      // A failed lookup must not drop the message; the reply simply stops being
      // attributable (isReplyToBot() is then false, as when a peer is unknown).
      this.log(`解析引用消息 ${messageId} 失败`, error);
      return fallback;
    }
  }

  private groupMember(
    groupId: number,
    userId: number,
    sender: OneBotSender | undefined,
    time: number,
  ): milky.GroupMemberEntity {
    return {
      user_id: userId,
      nickname: toStr(sender?.nickname) || String(userId),
      sex: sexOf(sender?.sex),
      group_id: groupId,
      card: toStr(sender?.card),
      title: toStr(sender?.title),
      level: 0,
      role: roleOf(sender?.role),
      join_time: 0,
      last_sent_time: time,
    };
  }

  private async groupEntity(groupId: number): Promise<milky.GroupEntity> {
    const cached = this.groups.get(groupId);
    if (cached) return cached;
    let entity: milky.GroupEntity = {
      group_id: groupId,
      group_name: "",
      member_count: 0,
      max_member_count: 0,
      remark: "",
      created_time: 0,
      description: "",
      question: "",
      announcement: "",
    };
    try {
      const info = (await this.call("get_group_info", {
        group_id: groupId,
        no_cache: false,
      })) as OneBotGroupInfo | undefined;
      if (isRecord(info)) {
        entity = {
          ...entity,
          group_name: toStr(info.group_name),
          member_count: toNum(info.member_count),
          max_member_count: toNum(info.max_member_count),
        };
      }
    } catch (error) {
      this.log(`获取群 ${groupId} 资料失败，暂用占位群资料`, error);
    }
    this.groups.set(groupId, entity);
    return entity;
  }

  private notice(
    raw: Record<string, unknown>,
    time: number,
    selfId: number,
  ): MilkyEvent | null {
    const noticeType = toStr(raw.notice_type);
    const groupId = toId(raw.group_id);
    const userId = toId(raw.user_id);
    switch (noticeType) {
      case "group_recall":
        return {
          event_type: "message_recall",
          time,
          self_id: selfId,
          data: {
            message_scene: "group",
            peer_id: groupId,
            message_seq: toId(raw.message_id),
            sender_id: userId,
            operator_id: toId(raw.operator_id ?? raw.user_id),
            display_suffix: "",
          },
        };
      case "friend_recall":
        return {
          event_type: "message_recall",
          time,
          self_id: selfId,
          data: {
            message_scene: "friend",
            peer_id: userId,
            message_seq: toId(raw.message_id),
            sender_id: userId,
            operator_id: userId,
            display_suffix: "",
          },
        };
      case "notify": {
        if (toStr(raw.sub_type) !== "poke") return null;
        const targetId = toId(raw.target_id);
        if (groupId > 0) {
          return {
            event_type: "group_nudge",
            time,
            self_id: selfId,
            data: {
              group_id: groupId,
              sender_id: userId,
              receiver_id: targetId,
              display_action: "",
              display_suffix: "",
              display_action_img_url: "",
            },
          };
        }
        const subject = targetId || userId;
        return {
          event_type: "friend_nudge",
          time,
          self_id: selfId,
          data: {
            user_id: subject,
            is_self_send: userId === selfId,
            is_self_receive: subject === selfId,
            display_action: "",
            display_suffix: "",
            display_action_img_url: "",
          },
        };
      }
      case "group_admin":
        return {
          event_type: "group_admin_change",
          time,
          self_id: selfId,
          data: {
            group_id: groupId,
            user_id: userId,
            operator_id: userId,
            is_set: toStr(raw.sub_type) === "set",
          },
        };
      case "group_increase":
        return {
          event_type: "group_member_increase",
          time,
          self_id: selfId,
          data: {
            group_id: groupId,
            user_id: userId,
            operator_id: toId(raw.operator_id),
            invitor_id: toId(raw.operator_id),
          },
        };
      case "group_decrease":
        return {
          event_type: "group_member_decrease",
          time,
          self_id: selfId,
          data: {
            group_id: groupId,
            user_id: userId,
            operator_id: toId(raw.operator_id),
          },
        };
      case "group_ban": {
        const isMute = toStr(raw.sub_type) === "ban";
        if (userId === 0) {
          return {
            event_type: "group_whole_mute",
            time,
            self_id: selfId,
            data: {
              group_id: groupId,
              operator_id: toId(raw.operator_id),
              is_mute: isMute,
            },
          };
        }
        return {
          event_type: "group_mute",
          time,
          self_id: selfId,
          data: {
            group_id: groupId,
            user_id: userId,
            operator_id: toId(raw.operator_id),
            duration: isMute ? toNum(raw.duration) : 0,
          },
        };
      }
      case "group_upload": {
        const file = isRecord(raw.file) ? raw.file : {};
        return {
          event_type: "group_file_upload",
          time,
          self_id: selfId,
          data: {
            group_id: groupId,
            user_id: userId,
            file_id: toStr(file.id),
            file_name: toStr(file.name),
            file_size: toNum(file.size),
          },
        };
      }
      default:
        return null;
    }
  }

  private request(
    raw: Record<string, unknown>,
    time: number,
    selfId: number,
  ): MilkyEvent | null {
    const requestType = toStr(raw.request_type);
    if (requestType === "friend") {
      return {
        event_type: "friend_request",
        time,
        self_id: selfId,
        data: {
          initiator_id: toId(raw.user_id),
          initiator_uid: "",
          comment: toStr(raw.comment),
          via: "",
        },
      };
    }
    if (requestType !== "group") return null;
    const groupId = toId(raw.group_id);
    const userId = toId(raw.user_id);
    if (toStr(raw.sub_type) === "invite") {
      return {
        event_type: "group_invited_join_request",
        time,
        self_id: selfId,
        data: {
          group_id: groupId,
          notification_seq: 0,
          initiator_id: userId,
          target_user_id: selfId,
        },
      };
    }
    return {
      event_type: "group_join_request",
      time,
      self_id: selfId,
      data: {
        group_id: groupId,
        notification_seq: 0,
        is_filtered: false,
        initiator_id: userId,
        comment: toStr(raw.comment),
      },
    };
  }

  private meta(
    raw: Record<string, unknown>,
    time: number,
    selfId: number,
  ): MilkyEvent | null {
    if (toStr(raw.meta_event_type) !== "lifecycle") return null;
    const subType = toStr(raw.sub_type);
    if (subType !== "disable" && subType !== "disconnect") return null;
    return {
      event_type: "bot_offline",
      time,
      self_id: selfId,
      data: { reason: subType },
    };
  }
}
