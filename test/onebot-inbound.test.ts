import { describe, expect, it } from "vitest";
import { InboundConverter } from "../src/onebot/inbound.js";
import type { OneBotMessageEvent } from "../src/onebot/types.js";

const SELF_ID = 10_001;
const GROUP_ID = 30_001;
const MEMBER_ID = 40_001;

type Handler = (params: Record<string, unknown>) => unknown;

function createConverter(handlers: Record<string, Handler> = {}) {
  const calls: { action: string; params: Record<string, unknown> }[] = [];
  const converter = new InboundConverter({
    groupInfoTtlMs: 60_000,
    call: async (action, params = {}) => {
      calls.push({ action, params });
      const handler = handlers[action];
      if (!handler)
        throw new Error(`unexpected OneBot action in converter: ${action}`);
      return handler(params);
    },
  });
  return { converter, calls };
}

function groupMessage(
  overrides: Partial<OneBotMessageEvent> = {},
): OneBotMessageEvent {
  return {
    post_type: "message",
    time: 1_700_000_000,
    self_id: SELF_ID,
    message_type: "group",
    sub_type: "normal",
    message_id: 555,
    group_id: GROUP_ID,
    user_id: MEMBER_ID,
    message: [{ type: "text", data: { text: "hello" } }],
    sender: {
      user_id: MEMBER_ID,
      nickname: "nick",
      card: "card-name",
      role: "admin",
      title: "title",
    },
    ...overrides,
  };
}

describe("OneBot v11 inbound conversion", () => {
  it("converts a group message into a message_receive event", async () => {
    const { converter, calls } = createConverter({
      get_group_info: () => ({
        group_id: String(GROUP_ID),
        group_name: "测试群",
        member_count: 12,
        max_member_count: 200,
      }),
    });

    const event = await converter.convert(groupMessage());
    expect(event?.event_type).toBe("message_receive");
    if (event?.event_type !== "message_receive") throw new Error("no event");
    expect(event.data).toMatchObject({
      message_scene: "group",
      peer_id: GROUP_ID,
      message_seq: 555,
      sender_id: MEMBER_ID,
      time: 1_700_000_000,
      segments: [{ type: "text", data: { text: "hello" } }],
      group: { group_id: GROUP_ID, group_name: "测试群", member_count: 12 },
      group_member: {
        user_id: MEMBER_ID,
        nickname: "nick",
        card: "card-name",
        role: "admin",
        title: "title",
      },
    });
    expect(calls.map((call) => call.action)).toEqual(["get_group_info"]);
  });

  it("caches group profiles across messages", async () => {
    const { converter, calls } = createConverter({
      get_group_info: () => ({ group_id: GROUP_ID, group_name: "缓存群" }),
    });
    await converter.convert(groupMessage({ message_id: 1 }));
    await converter.convert(groupMessage({ message_id: 2 }));
    expect(calls).toHaveLength(1);
  });

  it("falls back to placeholder group data when the lookup fails", async () => {
    const { converter } = createConverter({
      get_group_info: () => {
        throw new Error("boom");
      },
    });
    const event = await converter.convert(groupMessage());
    if (event?.event_type !== "message_receive") throw new Error("no event");
    if (event.data.message_scene !== "group") throw new Error("not a group");
    expect(event.data.group).toMatchObject({
      group_id: GROUP_ID,
      group_name: "",
      member_count: 0,
    });
    expect(event.data.segments).toHaveLength(1);
  });

  it("converts a private message into a friend scene with friend entity", async () => {
    const { converter } = createConverter();
    const event = await converter.convert(
      groupMessage({
        message_type: "private",
        sub_type: "friend",
        group_id: undefined,
        user_id: MEMBER_ID,
        sender: { user_id: MEMBER_ID, nickname: "好友", sex: "female" },
      }),
    );
    if (event?.event_type !== "message_receive") throw new Error("no event");
    expect(event.data).toMatchObject({
      message_scene: "friend",
      peer_id: MEMBER_ID,
      sender_id: MEMBER_ID,
      friend: { user_id: MEMBER_ID, nickname: "好友", sex: "female" },
    });
  });

  it("keeps group temporary sessions as temp messages", async () => {
    const { converter } = createConverter();
    const event = await converter.convert(
      groupMessage({
        message_type: "private",
        sub_type: "group",
        group_id: undefined,
      }),
    );
    if (event?.event_type !== "message_receive") throw new Error("no event");
    expect(event.data.message_scene).toBe("temp");
  });

  it("parses CQ string messages", async () => {
    const { converter } = createConverter({
      get_group_info: () => ({ group_id: GROUP_ID, group_name: "g" }),
    });
    const event = await converter.convert(
      groupMessage({
        message: `[CQ:at,qq=${SELF_ID}] look [CQ:face,id=14]`,
      }),
    );
    if (event?.event_type !== "message_receive") throw new Error("no event");
    expect(event.data.segments).toEqual([
      { type: "mention", data: { user_id: SELF_ID, name: "" } },
      { type: "text", data: { text: " look " } },
      { type: "face", data: { face_id: "14", is_large: false } },
    ]);
  });

  it("resolves a quoted message through get_msg", async () => {
    const { converter, calls } = createConverter({
      get_group_info: () => ({ group_id: GROUP_ID, group_name: "g" }),
      get_msg: () => ({
        post_type: "message",
        time: 1_699_999_000,
        self_id: SELF_ID,
        message_type: "group",
        message_id: 500,
        group_id: GROUP_ID,
        user_id: SELF_ID,
        sender: { user_id: SELF_ID, nickname: "bot" },
        message: [{ type: "text", data: { text: "quoted" } }],
      }),
    });
    const event = await converter.convert(
      groupMessage({
        message: [
          { type: "reply", data: { id: "500" } },
          { type: "text", data: { text: "答" } },
        ],
      }),
    );
    if (event?.event_type !== "message_receive") throw new Error("no event");
    expect(event.data.segments[0]).toEqual({
      type: "reply",
      data: {
        message_seq: 500,
        sender_id: SELF_ID,
        sender_name: "bot",
        time: 1_699_999_000,
        segments: [{ type: "text", data: { text: "quoted" } }],
      },
    });
    expect(calls.filter((call) => call.action === "get_msg")).toHaveLength(1);
  });

  it("keeps the message when the quoted lookup fails", async () => {
    const { converter } = createConverter({
      get_group_info: () => ({ group_id: GROUP_ID, group_name: "g" }),
      get_msg: () => {
        throw new Error("no such message");
      },
    });
    const event = await converter.convert(
      groupMessage({
        message: [
          { type: "reply", data: { id: "404" } },
          { type: "text", data: { text: "答" } },
        ],
      }),
    );
    if (event?.event_type !== "message_receive") throw new Error("no event");
    expect(event.data.segments[0]).toEqual({
      type: "reply",
      data: { message_seq: 404, sender_id: 0, time: 0, segments: [] },
    });
  });

  it("maps a group poke notice to group_nudge", async () => {
    const { converter } = createConverter();
    const event = await converter.convert({
      post_type: "notice",
      notice_type: "notify",
      sub_type: "poke",
      time: 1_700_000_100,
      self_id: SELF_ID,
      group_id: GROUP_ID,
      user_id: MEMBER_ID,
      target_id: SELF_ID,
    });
    expect(event).toEqual({
      event_type: "group_nudge",
      time: 1_700_000_100,
      self_id: SELF_ID,
      data: {
        group_id: GROUP_ID,
        sender_id: MEMBER_ID,
        receiver_id: SELF_ID,
        display_action: "",
        display_suffix: "",
        display_action_img_url: "",
      },
    });
  });

  it("maps recalls and whole-group mutes", async () => {
    const { converter } = createConverter();
    expect(
      await converter.convert({
        post_type: "notice",
        notice_type: "group_recall",
        time: 1,
        self_id: SELF_ID,
        group_id: GROUP_ID,
        user_id: MEMBER_ID,
        operator_id: MEMBER_ID,
        message_id: 42,
      }),
    ).toMatchObject({
      event_type: "message_recall",
      data: {
        message_scene: "group",
        peer_id: GROUP_ID,
        message_seq: 42,
        sender_id: MEMBER_ID,
      },
    });
    expect(
      await converter.convert({
        post_type: "notice",
        notice_type: "group_ban",
        sub_type: "ban",
        time: 2,
        self_id: SELF_ID,
        group_id: GROUP_ID,
        user_id: 0,
        operator_id: MEMBER_ID,
        duration: 600,
      }),
    ).toMatchObject({
      event_type: "group_whole_mute",
      data: { group_id: GROUP_ID, operator_id: MEMBER_ID, is_mute: true },
    });
  });

  it("keeps the caller peer when a history row omits group_id", async () => {
    const { converter } = createConverter({
      get_group_info: () => ({ group_id: GROUP_ID, group_name: "g" }),
    });
    const message = await converter.message(
      {
        post_type: "message",
        time: 5,
        self_id: SELF_ID,
        message_id: 900,
        user_id: MEMBER_ID,
        sender: { user_id: MEMBER_ID, nickname: "n" },
        message: [{ type: "text", data: { text: "history" } }],
      } as unknown as OneBotMessageEvent,
      { scene: "group", peerId: GROUP_ID },
    );
    expect(message).toMatchObject({
      message_scene: "group",
      peer_id: GROUP_ID,
      sender_id: MEMBER_ID,
    });
  });

  it("ignores self echoes, heartbeats and unknown events", async () => {
    const { converter } = createConverter();
    expect(
      await converter.convert(groupMessage({ post_type: "message_sent" })),
    ).toBeNull();
    expect(
      await converter.convert({
        post_type: "meta_event",
        meta_event_type: "heartbeat",
        time: 1,
        self_id: SELF_ID,
        interval: 5000,
      }),
    ).toBeNull();
    expect(await converter.convert({ post_type: "weird" })).toBeNull();
    expect(await converter.convert("not an object")).toBeNull();
  });
});
