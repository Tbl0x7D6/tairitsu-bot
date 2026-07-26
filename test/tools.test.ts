import { createMockContext, inseg } from "@fraqjs/plugin-mock";
import type { Context } from "@fraqjs/fraq";
import type { Tool, ToolSet } from "ai";
import { z } from "zod";
import { describe, expect, it, vi } from "vitest";
import { createChatMessage, mergeMessages } from "../src/preprocess/chat.js";
import { MessageResources } from "../src/preprocess/resources.js";
import { RunScope, type ContainerManager } from "../src/sandbox/manager.js";
import { buildTools } from "../src/tools/index.js";
import { resolveDownloadUrl } from "../src/tools/download.js";
import { createMessageTools } from "../src/tools/qq/message.js";
import { createSystemTools } from "../src/tools/qq/system.js";
import type { QQContext } from "../src/tools/types.js";
import { FRIEND_ID, GROUP_ID, MEMBER_ID, SELF_ID } from "./fixtures.js";

type ExecutableTool = Tool & {
  execute: (input: unknown, options?: unknown) => Promise<unknown>;
};

function execute(tools: ToolSet, name: string, input: unknown = {}) {
  const selected = tools[name] as ExecutableTool | undefined;
  if (!selected?.execute) throw new Error(`tool ${name} is not executable`);
  return selected.execute(input, {
    toolCallId: "test-call",
    messages: [],
  });
}

function qqContext(
  ctx: Context,
  overrides: Partial<QQContext> = {},
): QQContext {
  return {
    ctx,
    client: ctx.client,
    scene: "group",
    selfId: SELF_ID,
    peerId: GROUP_ID,
    senderId: MEMBER_ID,
    groupId: GROUP_ID,
    botIsAdmin: false,
    ...overrides,
  };
}

function fakeScope(): {
  scope: RunScope;
  create: ReturnType<typeof vi.fn>;
  attach: ReturnType<typeof vi.fn>;
} {
  const create = vi.fn(async () => {
    throw new Error("tests must not create Docker containers");
  });
  const attach = vi.fn(async () => {
    throw new Error("tests must not attach Docker containers");
  });
  const manager = {
    create,
    attach,
    has: vi.fn(() => false),
    ids: vi.fn(() => []),
  } as unknown as ContainerManager;
  return { scope: new RunScope(manager), create, attach };
}

describe("QQ tool permissions", () => {
  const dangerousTools = [
    "set_group_name",
    "kick_group_member",
    "set_group_whole_mute",
    "set_group_member_mute",
  ];

  it("does not mount dangerous group tools for a non-admin bot", () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const { scope } = fakeScope();
    const tools = buildTools({ qq: qqContext(ctx), scope });

    for (const name of dangerousTools) expect(tools).not.toHaveProperty(name);
  });

  it("mounts admin tools with the current group bound outside model input", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const { scope, create, attach } = fakeScope();
    const tools = buildTools({
      qq: qqContext(ctx, { botIsAdmin: true }),
      scope,
    });
    let setNameInput: unknown;
    ctx.hookApi("set_group_name", (input) => {
      setNameInput = input;
      return {};
    });

    for (const name of dangerousTools) expect(tools).toHaveProperty(name);
    const setName = tools.set_group_name as ExecutableTool & {
      inputSchema: z.ZodType;
    };
    const jsonSchema = z.toJSONSchema(setName.inputSchema);
    expect(jsonSchema.properties).not.toHaveProperty("group_id");

    await execute(tools, "set_group_name", {
      name: "new group name",
      group_id: 999_999,
    });

    expect(setNameInput).toEqual({
      group_id: GROUP_ID,
      new_group_name: "new group name",
    });
    expect(create).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
  });
});

describe("Milky API parameter mapping", () => {
  it("maps group_id, peer_id, user_id, and message_seq explicitly", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const qq = qqContext(ctx);
    const resources = new MessageResources();
    const messageTools = createMessageTools(qq, resources);
    const systemTools = createSystemTools(qq);
    const seen: Record<string, unknown> = {};
    ctx.hookApi("get_history_messages", (input) => {
      seen.history = input;
      return { messages: [] };
    });
    ctx.hookApi("get_user_profile", (input) => {
      seen.profile = input;
      return {
        nickname: "member",
        qid: "qid",
        age: 0,
        sex: "unknown",
        remark: "",
        bio: "",
        level: 0,
        country: "",
        city: "",
        school: "",
      };
    });
    ctx.hookApi("recall_group_message", (input) => {
      seen.recall = input;
      return {};
    });

    await execute(messageTools, "get_recent_messages", { count: 12 });
    expect(seen.history).toEqual({
      message_scene: "group",
      peer_id: GROUP_ID,
      limit: 12,
    });

    await execute(systemTools, "get_user_profile", { userId: MEMBER_ID });
    expect(seen.profile).toEqual({ user_id: MEMBER_ID });

    await execute(messageTools, "recall_group_message", { messageSeq: 81 });
    expect(seen.recall).toEqual({ group_id: GROUP_ID, message_seq: 81 });
  });

  it("uses different recall endpoints and identifiers for group and friend scenes", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    let groupRecall: unknown;
    let privateRecall: unknown;
    ctx.hookApi("recall_group_message", (input) => {
      groupRecall = input;
      return {};
    });
    ctx.hookApi("recall_private_message", (input) => {
      privateRecall = input;
      return {};
    });
    const groupTools = createMessageTools(
      qqContext(ctx),
      new MessageResources(),
    );
    const friendTools = createMessageTools(
      qqContext(ctx, {
        scene: "friend",
        peerId: FRIEND_ID,
        senderId: FRIEND_ID,
        groupId: undefined,
      }),
      new MessageResources(),
    );

    expect(groupTools).toHaveProperty("recall_group_message");
    expect(groupTools).not.toHaveProperty("recall_private_message");
    expect(friendTools).toHaveProperty("recall_private_message");
    expect(friendTools).not.toHaveProperty("recall_group_message");

    await execute(groupTools, "recall_group_message", { messageSeq: 11 });
    await execute(friendTools, "recall_private_message", { messageSeq: 12 });

    expect(groupRecall).toEqual({ group_id: GROUP_ID, message_seq: 11 });
    expect(privateRecall).toEqual({ user_id: FRIEND_ID, message_seq: 12 });
  });

  it("preserves focus semantics in official history XML", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const focused = ctx.mock.inbox.group(
      { groupId: GROUP_ID, userId: MEMBER_ID, messageSeq: 81 },
      [inseg.text("focused message")],
    );
    ctx.hookApi("get_history_messages", () => ({ messages: [focused] }));
    const tools = createMessageTools(qqContext(ctx), new MessageResources());

    const result = await execute(tools, "get_message_context", {
      messageSeq: 81,
      window: 10,
    });

    expect(result).toEqual({
      text: expect.stringMatching(/<message\b[^>]*seq="81"[^>]*focus="true"/),
    });
  });
});

describe("official message resources", () => {
  it("resolves forward IDs and keeps nested forwards in the same namespace", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const resources = new MessageResources();
    const incoming = ctx.mock.inbox.friend({ userId: FRIEND_ID }, [
      inseg.forward({ forwardId: "raw-forward-id-that-model-never-sees" }),
    ]);
    const prompt = await mergeMessages(
      ctx,
      [],
      createChatMessage(incoming),
      "friend",
      FRIEND_ID,
      resources,
    );
    let forwardedInput: unknown;
    ctx.hookApi("get_forwarded_messages", (input) => {
      forwardedInput = input;
      return {
        messages: [
          {
            message_seq: 2,
            sender_name: "forward sender",
            avatar_url: "",
            time: 1_700_000_100,
            segments: [
              {
                type: "forward",
                data: {
                  forward_id: "nested-raw-forward-id",
                  title: "nested",
                  preview: [],
                  summary: "",
                },
              },
            ],
          },
        ],
      };
    });
    const tools = createMessageTools(
      qqContext(ctx, {
        scene: "friend",
        peerId: FRIEND_ID,
        senderId: FRIEND_ID,
        groupId: undefined,
      }),
      resources,
    );

    expect(prompt).toMatch(/<forward\b[^>]*\bid="forward1"/);
    const expanded = await execute(tools, "get_forwarded_messages", {
      forwardId: "forward1",
    });

    expect(forwardedInput).toEqual({
      forward_id: "raw-forward-id-that-model-never-sees",
    });
    expect(expanded).toEqual({
      text: expect.stringContaining('id="forward2"'),
    });
    expect(resources.forward("forward2")?.forward_id).toBe(
      "nested-raw-forward-id",
    );
  });

  it("preserves private-file file_hash from rendering through URL resolution", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const resources = new MessageResources();
    const incoming = ctx.mock.inbox.friend({ userId: FRIEND_ID }, [
      inseg.file({
        fileId: "raw-private-file-id",
        fileName: "private.txt",
        fileHash: "required-private-file-hash",
      }),
    ]);
    const prompt = await mergeMessages(
      ctx,
      [],
      createChatMessage(incoming),
      "friend",
      FRIEND_ID,
      resources,
    );
    let downloadInput: unknown;
    ctx.hookApi("get_private_file_download_url", (input) => {
      downloadInput = input;
      return { download_url: "https://example.invalid/private.txt" };
    });
    const file = resources.file("file1");

    expect(prompt).toMatch(/<file\b[^>]*\bid="file1"/);
    expect(file).toMatchObject({
      file_id: "raw-private-file-id",
      file_hash: "required-private-file-hash",
    });
    await resolveDownloadUrl(
      qqContext(ctx, {
        scene: "friend",
        peerId: FRIEND_ID,
        senderId: FRIEND_ID,
        groupId: undefined,
      }),
      file!,
    );

    expect(downloadInput).toEqual({
      user_id: FRIEND_ID,
      file_id: "raw-private-file-id",
      file_hash: "required-private-file-hash",
    });
  });
});
