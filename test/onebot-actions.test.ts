import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENDPOINTS, ONE_BOT_ENDPOINTS } from "../src/onebot/actions.js";
import { InboundConverter } from "../src/onebot/inbound.js";

const GROUP_ID = 30_001;
const MEMBER_ID = 40_001;
const SELF_ID = 10_001;

type Responder = (params: Record<string, unknown>) => unknown;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function createHarness(responders: Record<string, Responder> = {}) {
  const calls: { action: string; params: Record<string, unknown> }[] = [];
  const call = async (action: string, params: Record<string, unknown> = {}) => {
    calls.push({ action, params });
    const responder = responders[action];
    if (!responder) throw new Error(`unexpected OneBot action: ${action}`);
    return responder(params);
  };
  const inbound = new InboundConverter({ call });
  return { call, inbound, calls };
}

async function run(
  endpoint: string,
  params: Record<string, unknown>,
  responders: Record<string, Responder> = {},
) {
  const harness = createHarness(responders);
  const handler = ENDPOINTS[endpoint];
  if (!handler) throw new Error(`missing handler ${endpoint}`);
  const result = await handler(
    { call: harness.call, inbound: harness.inbound },
    params,
  );
  return { result, calls: harness.calls };
}

describe("OneBot v11 action mapping", () => {
  it("maps get_login_info", async () => {
    const { result, calls } = await run(
      "get_login_info",
      {},
      {
        get_login_info: () => ({ user_id: String(SELF_ID), nickname: "bot" }),
      },
    );
    expect(calls).toEqual([{ action: "get_login_info", params: {} }]);
    expect(result).toEqual({ uin: SELF_ID, nickname: "bot" });
  });

  it("sends a group message and maps message_id to message_seq", async () => {
    const { result, calls } = await run(
      "send_group_message",
      {
        group_id: GROUP_ID,
        message: [
          { type: "reply", data: { message_seq: 99 } },
          { type: "mention", data: { user_id: MEMBER_ID } },
          { type: "text", data: { text: "你好" } },
        ],
      },
      { send_group_msg: () => ({ message_id: 1234 }) },
    );
    expect(calls[0]?.action).toBe("send_group_msg");
    expect(calls[0]?.params).toMatchObject({
      group_id: GROUP_ID,
      auto_escape: false,
      message: [
        { type: "reply", data: { id: "99" } },
        { type: "at", data: { qq: String(MEMBER_ID) } },
        { type: "text", data: { text: "你好" } },
      ],
    });
    expect(result).toMatchObject({ message_seq: 1234 });
  });

  it("sends a private message through send_private_msg", async () => {
    const { calls } = await run(
      "send_private_message",
      { user_id: MEMBER_ID, message: [{ type: "text", data: { text: "hi" } }] },
      { send_private_msg: () => ({ message_id: 5 }) },
    );
    expect(calls[0]).toMatchObject({
      action: "send_private_msg",
      params: { user_id: MEMBER_ID },
    });
  });

  it("converts a merged-forward reply into nodes", async () => {
    const { result, calls } = await run(
      "send_group_message",
      {
        group_id: GROUP_ID,
        message: [
          {
            type: "forward",
            data: {
              summary: "2 messages",
              prompt: "[聊天记录]",
              messages: [
                {
                  user_id: SELF_ID,
                  sender_name: "tairitsu",
                  segments: [{ type: "text", data: { text: "a" } }],
                },
                {
                  user_id: SELF_ID,
                  sender_name: "tairitsu",
                  segments: [{ type: "text", data: { text: "b" } }],
                },
              ],
            },
          },
        ],
      },
      { send_group_forward_msg: () => ({ message_id: 77 }) },
    );
    expect(calls[0]?.action).toBe("send_group_forward_msg");
    expect(calls[0]?.params).toMatchObject({
      group_id: GROUP_ID,
      message: [
        {
          type: "node",
          data: {
            user_id: String(SELF_ID),
            nickname: "tairitsu",
            prompt: "[聊天记录]",
            summary: "2 messages",
            content: [{ type: "text", data: { text: "a" } }],
          },
        },
        { type: "node", data: { nickname: "tairitsu" } },
      ],
    });
    expect(result).toMatchObject({ message_seq: 77 });
  });

  it("retries a forward send with the OneBot `messages` key", async () => {
    const harness = createHarness({
      send_group_forward_msg: () => {
        throw new Error("invalid params");
      },
    });
    const calls: string[] = [];
    const call = async (
      action: string,
      params: Record<string, unknown> = {},
    ) => {
      calls.push(action);
      if (calls.length === 1) throw new Error("invalid params");
      expect(params).toHaveProperty("messages");
      return { message_id: 88 };
    };
    const result = await ENDPOINTS.send_group_message!(
      { call, inbound: harness.inbound },
      {
        group_id: GROUP_ID,
        message: [
          {
            type: "forward",
            data: {
              messages: [
                {
                  user_id: SELF_ID,
                  sender_name: "tairitsu",
                  segments: [{ type: "text", data: { text: "f" } }],
                },
              ],
            },
          },
        ],
      },
    );
    expect(result).toMatchObject({ message_seq: 88 });
    expect(calls).toEqual(["send_group_forward_msg", "send_group_forward_msg"]);
  });

  it("inlines file:// images as base64 for the implementation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "onebot-test-"));
    tempDirs.push(dir);
    const file = join(dir, "a.png");
    writeFileSync(file, Buffer.from("png"));
    const { calls } = await run(
      "send_group_message",
      {
        group_id: GROUP_ID,
        message: [
          {
            type: "image",
            data: { uri: `file://${file}`, sub_type: "normal" },
          },
        ],
      },
      { send_group_msg: () => ({ message_id: 1 }) },
    );
    expect(calls[0]?.params.message).toEqual([
      { type: "image", data: { file: "base64://cG5n" } },
    ]);
  });

  it("maps history with count/message_seq and converts messages", async () => {
    const { result, calls } = await run(
      "get_history_messages",
      {
        message_scene: "group",
        peer_id: GROUP_ID,
        start_message_seq: 100,
        limit: 5,
      },
      {
        get_group_info: () => ({ group_id: GROUP_ID, group_name: "g" }),
        get_group_msg_history: () => ({
          messages: [
            {
              post_type: "message",
              time: 1,
              self_id: SELF_ID,
              message_type: "group",
              message_id: 101,
              group_id: GROUP_ID,
              user_id: MEMBER_ID,
              sender: { user_id: MEMBER_ID, nickname: "n" },
              message: [{ type: "text", data: { text: "old" } }],
            },
          ],
        }),
      },
    );
    expect(calls[0]).toMatchObject({
      action: "get_group_msg_history",
      params: { group_id: GROUP_ID, message_seq: 100, count: 5 },
    });
    expect(result).toMatchObject({
      messages: [
        {
          message_scene: "group",
          message_seq: 101,
          segments: [{ type: "text", data: { text: "old" } }],
        },
      ],
    });
  });

  it("maps recalls to delete_msg", async () => {
    const { calls } = await run(
      "recall_group_message",
      { group_id: GROUP_ID, message_seq: 88 },
      { delete_msg: () => ({}) },
    );
    expect(calls[0]).toEqual({
      action: "delete_msg",
      params: { message_id: 88 },
    });
  });

  it("maps group administration actions", async () => {
    const responders: Record<string, Responder> = {
      set_group_name: () => ({}),
      set_group_ban: () => ({}),
      set_group_whole_ban: () => ({}),
      set_group_kick: () => ({}),
    };
    const harness = createHarness(responders);
    const context = { call: harness.call, inbound: harness.inbound };
    await ENDPOINTS.set_group_name!(context, {
      group_id: GROUP_ID,
      new_group_name: "新群名",
    });
    await ENDPOINTS.set_group_member_mute!(context, {
      group_id: GROUP_ID,
      user_id: MEMBER_ID,
      duration: 60,
    });
    await ENDPOINTS.set_group_whole_mute!(context, {
      group_id: GROUP_ID,
      is_mute: true,
    });
    await ENDPOINTS.kick_group_member!(context, {
      group_id: GROUP_ID,
      user_id: MEMBER_ID,
      reject_add_request: true,
    });
    expect(harness.calls).toEqual([
      {
        action: "set_group_name",
        params: { group_id: GROUP_ID, group_name: "新群名" },
      },
      {
        action: "set_group_ban",
        params: { group_id: GROUP_ID, user_id: MEMBER_ID, duration: 60 },
      },
      {
        action: "set_group_whole_ban",
        params: { group_id: GROUP_ID, enable: true },
      },
      {
        action: "set_group_kick",
        params: {
          group_id: GROUP_ID,
          user_id: MEMBER_ID,
          reject_add_request: true,
        },
      },
    ]);
  });

  it("maps group member info and list", async () => {
    const member = {
      user_id: String(MEMBER_ID),
      nickname: "nick",
      card: "card",
      role: "owner",
      title: "boss",
      level: "7",
      join_time: 1,
      last_sent_time: 2,
      shut_up_timestamp: 3,
    };
    const single = await run(
      "get_group_member_info",
      { group_id: GROUP_ID, user_id: MEMBER_ID, no_cache: false },
      { get_group_member_info: () => member },
    );
    expect(single.result).toMatchObject({
      member: {
        user_id: MEMBER_ID,
        nickname: "nick",
        card: "card",
        role: "owner",
        title: "boss",
        level: 7,
        shut_up_end_time: 3,
      },
    });

    const list = await run(
      "get_group_member_list",
      { group_id: GROUP_ID, no_cache: false },
      { get_group_member_list: () => [member] },
    );
    expect(list.result).toMatchObject({ members: [{ user_id: MEMBER_ID }] });
  });

  it("maps get_message and forwarded messages", async () => {
    const message = {
      post_type: "message",
      time: 10,
      self_id: SELF_ID,
      message_type: "group",
      message_id: 321,
      group_id: GROUP_ID,
      user_id: MEMBER_ID,
      sender: { user_id: MEMBER_ID, nickname: "n" },
      message: [{ type: "text", data: { text: "quoted" } }],
    };
    const single = await run(
      "get_message",
      { message_scene: "group", peer_id: GROUP_ID, message_seq: 321 },
      {
        get_msg: () => message,
        get_group_info: () => ({ group_id: GROUP_ID, group_name: "g" }),
      },
    );
    expect(single.calls[0]).toEqual({
      action: "get_msg",
      params: { message_id: 321 },
    });
    expect(single.result).toMatchObject({
      message: {
        message_scene: "group",
        message_seq: 321,
        sender_id: MEMBER_ID,
      },
    });

    const forwarded = await run(
      "get_forwarded_messages",
      { forward_id: "forward-1" },
      {
        get_forward_msg: () => ({
          messages: [
            {
              type: "node",
              data: {
                user_id: MEMBER_ID,
                nickname: "转发者",
                time: 77,
                content: [{ type: "text", data: { text: "inner" } }],
              },
            },
          ],
        }),
      },
    );
    expect(forwarded.calls[0]).toEqual({
      action: "get_forward_msg",
      params: { message_id: "forward-1" },
    });
    expect(forwarded.result).toMatchObject({
      messages: [
        {
          message_seq: 1,
          sender_name: "转发者",
          time: 77,
          segments: [{ type: "text", data: { text: "inner" } }],
        },
      ],
    });
  });

  it("falls back to send_poke when a dedicated poke action is missing", async () => {
    const harness = createHarness({
      send_poke: () => ({}),
    });
    await ENDPOINTS.send_group_nudge!(
      { call: harness.call, inbound: harness.inbound },
      { group_id: GROUP_ID, user_id: MEMBER_ID },
    );
    expect(harness.calls.map((call) => call.action)).toEqual([
      "group_poke",
      "send_poke",
    ]);
    expect(harness.calls[1]?.params).toEqual({
      group_id: GROUP_ID,
      user_id: MEMBER_ID,
    });
  });

  it("maps file upload and download links", async () => {
    const dir = mkdtempSync(join(tmpdir(), "onebot-test-"));
    tempDirs.push(dir);
    const file = join(dir, "report.txt");
    writeFileSync(file, Buffer.from("ok"));
    const upload = await run(
      "upload_group_file",
      {
        group_id: GROUP_ID,
        parent_folder_id: "/",
        file_uri: `file://${file}`,
        file_name: "report.txt",
      },
      { upload_group_file: () => ({ file_id: "f-1" }) },
    );
    expect(upload.calls[0]).toMatchObject({
      action: "upload_group_file",
      params: { group_id: GROUP_ID, folder: "/", name: "report.txt" },
    });
    expect(upload.result).toEqual({ file_id: "f-1" });

    const groupUrl = await run(
      "get_group_file_download_url",
      { group_id: GROUP_ID, file_id: "f-1" },
      { get_group_file_url: () => ({ url: "https://example.test/1" }) },
    );
    expect(groupUrl.result).toEqual({ download_url: "https://example.test/1" });

    const privateUrl = await run(
      "get_private_file_download_url",
      { user_id: MEMBER_ID, file_id: "f-2", file_hash: "hash" },
      { get_private_file_url: () => ({ url: "https://example.test/2" }) },
    );
    expect(privateUrl.result).toEqual({
      download_url: "https://example.test/2",
    });
  });

  it("refreshes resource URLs through get_image then get_record", async () => {
    const image = await run(
      "get_resource_temp_url",
      { resource_id: "abc" },
      { get_image: () => ({ url: "https://example.test/img" }) },
    );
    expect(image.result).toEqual({ url: "https://example.test/img" });

    const record = await run(
      "get_resource_temp_url",
      { resource_id: "xyz" },
      {
        get_image: () => {
          throw new Error("not an image");
        },
        get_record: () => ({ url: "https://example.test/audio" }),
      },
    );
    expect(record.result).toEqual({ url: "https://example.test/audio" });

    await expect(
      run("get_resource_temp_url", { resource_id: "none" }, {}),
    ).rejects.toThrow(/无法刷新资源临时链接/);
  });

  it("accepts NapCat message-shaped forward rows", async () => {
    const { result } = await run(
      "get_forwarded_messages",
      { forward_id: "forward-2" },
      {
        get_forward_msg: () => ({
          messages: [
            {
              message_id: 9,
              time: 1_700_000_500,
              sender: { user_id: MEMBER_ID, nickname: "昵称", card: "名片" },
              message: [{ type: "text", data: { text: "inner" } }],
            },
          ],
        }),
      },
    );
    expect(result).toMatchObject({
      messages: [
        {
          message_seq: 1,
          sender_name: "名片",
          time: 1_700_000_500,
          segments: [{ type: "text", data: { text: "inner" } }],
        },
      ],
    });
  });

  it("maps NapCat stranger info field names", async () => {
    const { result } = await run(
      "get_user_profile",
      { user_id: MEMBER_ID },
      {
        get_stranger_info: () => ({
          uin: String(MEMBER_ID),
          nick: "NapCat 昵称",
          uid: "u_abc",
          sex: "female",
          age: 20,
        }),
      },
    );
    expect(result).toMatchObject({
      nickname: "NapCat 昵称",
      qid: "u_abc",
      sex: "female",
      age: 20,
    });
  });

  it("reports unmapped endpoints loudly", async () => {
    expect(ONE_BOT_ENDPOINTS).toContain("send_group_message");
    for (const endpoint of [
      "send_group_message_reaction",
      "get_group_notifications",
      "accept_friend_request",
    ]) {
      await expect(run(endpoint, {})).rejects.toThrow(/未实现 endpoint/);
    }
    expect(() => ENDPOINTS.not_a_real_endpoint).not.toThrow();
    expect(ENDPOINTS.not_a_real_endpoint).toBeUndefined();
  });
});
