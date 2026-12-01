/**
 * OneBot v11 wire types (https://github.com/botuniverse/onebot-11).
 *
 * Only the subset this project actually uses is modelled precisely; anything an
 * implementation may send but the adapter ignores is kept loose on purpose so an
 * unexpected field never breaks event ingestion.
 *
 * OneBot v11 allows IDs to be either numbers or decimal strings, so `OneBotId`
 * covers both and the adapter normalises them through `toId`.
 */

export type OneBotId = number | string;

/** Common envelope of every OneBot v11 HTTP API response. */
export interface OneBotActionResponse<T = unknown> {
  status?: "ok" | "failed" | "async";
  retcode?: number;
  data?: T;
  msg?: string | null;
  message?: string | null;
  wording?: string | null;
  echo?: unknown;
}

// ---------------------------------------------------------------------------
// Message segments
// ---------------------------------------------------------------------------

/** A segment object as received (array message format) or produced by CQ parsing. */
export interface OneBotRawSegment {
  type: string;
  data?: Record<string, unknown>;
}

export interface OneBotTextSegment {
  type: "text";
  data: { text: string };
}

export interface OneBotAtSegment {
  type: "at";
  data: { qq: OneBotId | "all" };
}

export interface OneBotFaceSegment {
  type: "face";
  data: { id: string };
}

export interface OneBotReplySegment {
  type: "reply";
  data: { id: string };
}

export interface OneBotImageSegment {
  type: "image";
  data: { file: string; sub_type?: number; summary?: string };
}

export interface OneBotRecordSegment {
  type: "record";
  data: { file: string };
}

export interface OneBotVideoSegment {
  type: "video";
  data: { file: string };
}

export interface OneBotJsonSegment {
  type: "json";
  data: { data: string };
}

/** Outgoing segments the adapter can emit. */
export type OneBotSegment =
  | OneBotTextSegment
  | OneBotAtSegment
  | OneBotFaceSegment
  | OneBotReplySegment
  | OneBotImageSegment
  | OneBotRecordSegment
  | OneBotVideoSegment
  | OneBotJsonSegment;

/** One node of a merged-forward message (send_*_forward_msg). */
export interface OneBotForwardNode {
  type: "node";
  data: {
    user_id: OneBotId;
    nickname: string;
    time?: number | string;
    content: OneBotSegment[];
    /** node-napcat-ts 允许在 node 上携带合并转发卡片文案。 */
    prompt?: string;
    summary?: string;
    source?: string;
  };
}

/** A node as returned by get_forward_msg. */
export interface OneBotForwardNodeResult {
  type?: string;
  data?: {
    user_id?: OneBotId;
    uin?: OneBotId;
    nickname?: string;
    name?: string;
    time?: number;
    content?: OneBotRawSegment[] | string;
  };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export interface OneBotBaseEvent {
  time: number;
  self_id: OneBotId;
  post_type: string;
}

export interface OneBotSender {
  user_id: OneBotId;
  nickname?: string;
  card?: string;
  role?: "owner" | "admin" | "member" | string;
  title?: string;
  sex?: "male" | "female" | "unknown" | string;
  age?: number;
  area?: string;
  level?: string;
}

export interface OneBotMessageEvent extends OneBotBaseEvent {
  post_type: "message" | "message_sent";
  message_type: "private" | "group";
  sub_type?: string;
  message_id: OneBotId;
  message_seq?: OneBotId;
  real_id?: OneBotId;
  user_id: OneBotId;
  group_id?: OneBotId;
  message: OneBotRawSegment[] | string;
  raw_message?: string;
  font?: number;
  sender?: OneBotSender;
}

export interface OneBotRecallNotice extends OneBotBaseEvent {
  post_type: "notice";
  notice_type: "group_recall" | "friend_recall";
  group_id?: OneBotId;
  user_id: OneBotId;
  operator_id?: OneBotId;
  message_id: OneBotId;
}

export interface OneBotPokeNotice extends OneBotBaseEvent {
  post_type: "notice";
  notice_type: "notify";
  sub_type: "poke";
  group_id?: OneBotId;
  user_id: OneBotId;
  target_id?: OneBotId;
}

export interface OneBotGroupAdminNotice extends OneBotBaseEvent {
  post_type: "notice";
  notice_type: "group_admin";
  sub_type: "set" | "unset" | string;
  group_id: OneBotId;
  user_id: OneBotId;
}

export interface OneBotGroupIncreaseNotice extends OneBotBaseEvent {
  post_type: "notice";
  notice_type: "group_increase";
  sub_type?: string;
  group_id: OneBotId;
  user_id: OneBotId;
  operator_id?: OneBotId;
}

export interface OneBotGroupDecreaseNotice extends OneBotBaseEvent {
  post_type: "notice";
  notice_type: "group_decrease";
  sub_type?: string;
  group_id: OneBotId;
  user_id: OneBotId;
  operator_id?: OneBotId;
}

export interface OneBotGroupBanNotice extends OneBotBaseEvent {
  post_type: "notice";
  notice_type: "group_ban";
  sub_type: "ban" | "lift_ban" | string;
  group_id: OneBotId;
  user_id: OneBotId;
  operator_id?: OneBotId;
  duration?: number;
}

export interface OneBotGroupUploadNotice extends OneBotBaseEvent {
  post_type: "notice";
  notice_type: "group_upload";
  group_id: OneBotId;
  user_id: OneBotId;
  file?: { id?: string; name?: string; size?: number };
}

export interface OneBotFriendRequest extends OneBotBaseEvent {
  post_type: "request";
  request_type: "friend";
  user_id: OneBotId;
  comment?: string;
  flag: string;
}

export interface OneBotGroupRequest extends OneBotBaseEvent {
  post_type: "request";
  request_type: "group";
  sub_type: "add" | "invite" | string;
  group_id: OneBotId;
  user_id: OneBotId;
  comment?: string;
  flag: string;
}

export interface OneBotLifecycleMeta extends OneBotBaseEvent {
  post_type: "meta_event";
  meta_event_type: "lifecycle";
  sub_type: "enable" | "disable" | "connect" | string;
}

export interface OneBotHeartbeatMeta extends OneBotBaseEvent {
  post_type: "meta_event";
  meta_event_type: "heartbeat";
  status?: unknown;
  interval?: number;
}

/** Every event shape the adapter can recognise. */
export type OneBotEvent =
  | OneBotMessageEvent
  | OneBotRecallNotice
  | OneBotPokeNotice
  | OneBotGroupAdminNotice
  | OneBotGroupIncreaseNotice
  | OneBotGroupDecreaseNotice
  | OneBotGroupBanNotice
  | OneBotGroupUploadNotice
  | OneBotFriendRequest
  | OneBotGroupRequest
  | OneBotLifecycleMeta
  | OneBotHeartbeatMeta;

// ---------------------------------------------------------------------------
// Action payloads
// ---------------------------------------------------------------------------

export interface OneBotLoginInfo {
  user_id: OneBotId;
  nickname?: string;
}

export interface OneBotGroupInfo {
  group_id?: OneBotId;
  group_name?: string;
  member_count?: number;
  max_member_count?: number;
}

export interface OneBotGroupMemberInfo {
  group_id?: OneBotId;
  user_id: OneBotId;
  nickname?: string;
  card?: string;
  sex?: string;
  age?: number;
  area?: string;
  level?: string;
  role?: "owner" | "admin" | "member" | string;
  title?: string;
  join_time?: number;
  last_sent_time?: number;
  shut_up_timestamp?: number;
}

export interface OneBotStrangerInfo {
  user_id?: OneBotId;
  nickname?: string;
  /** NapCat 返回 `nick`，go-cqhttp 返回 `nickname`。 */
  nick?: string;
  uin?: OneBotId;
  /** NapCat 用 `uid` 表示 QID。 */
  uid?: string;
  sex?: string;
  age?: number;
  qid?: string;
  level?: number;
  sign?: string;
  longNick?: string;
  country?: string;
  city?: string;
  school?: string;
}

export interface OneBotSendMessageResult {
  message_id?: OneBotId;
}

export interface OneBotHistoryResult {
  messages?: OneBotMessageEvent[];
}

export interface OneBotForwardMessageResult {
  messages?: OneBotForwardNodeResult[];
}

export interface OneBotFileResult {
  file_id?: string;
  file?: string;
  url?: string;
  file_url?: string;
}

/** Query parameters accepted by `get_group_msg_history` / `get_friend_msg_history`. */
export interface OneBotHistoryParams {
  group_id?: OneBotId;
  user_id?: OneBotId;
  message_seq?: OneBotId;
  message_id?: OneBotId;
  count?: number;
}
