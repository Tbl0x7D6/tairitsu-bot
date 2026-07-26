import { createMockContext, inseg } from "@fraqjs/plugin-mock";
import type { Context, milky } from "@fraqjs/fraq";
import type { Tool, ToolSet } from "ai";
import { z } from "zod";
import { describe, expect, it, vi } from "vitest";
import { mergeMessages, type ChatMessage } from "../src/preprocess/chat.js";
import { RunScope, type ContainerManager } from "../src/sandbox/manager.js";
import { buildTools } from "../src/tools/index.js";
import { resolveDownloadUrl } from "../src/tools/download.js";
import { createMessageTools } from "../src/tools/qq/message.js";
import { createSystemTools } from "../src/tools/qq/system.js";
import type { QQContext } from "../src/tools/types.js";
import { extractBody, extractContent } from "../src/util/segments.js";
import { HandleRegistry } from "../src/util/handle-registry.js";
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
  client: Context["client"],
  overrides: Partial<QQContext> = {},
): QQContext {
  return {
    client,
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
    const tools = buildTools({ qq: qqContext(ctx.client), scope });

    for (const name of dangerousTools) expect(tools).not.toHaveProperty(name);
  });

  it("mounts admin tools with the current group bound outside model input", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const { scope, create, attach } = fakeScope();
    const tools = buildTools({
      qq: qqContext(ctx.client, { botIsAdmin: true }),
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
    const qq = qqContext(ctx.client);
    const registry = new HandleRegistry();
    const messageTools = createMessageTools(qq, registry);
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
      qqContext(ctx.client),
      new HandleRegistry(),
    );
    const friendTools = createMessageTools(
      qqContext(ctx.client, {
        scene: "friend",
        peerId: FRIEND_ID,
        senderId: FRIEND_ID,
        groupId: undefined,
      }),
      new HandleRegistry(),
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
});

describe("resource handles", () => {
  function chatMessage(message: milky.IncomingMessage): ChatMessage {
    return {
      senderId: message.sender_id,
      senderName: String(message.sender_id),
      content: extractContent(message.segments),
      body: extractBody(message.segments, SELF_ID),
      time: new Date(message.time * 1000),
      seq: message.message_seq,
    };
  }

  it("resolves a rendered forward handle back to the raw forward_id", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const registry = new HandleRegistry();
    const incoming = ctx.mock.inbox.friend({ userId: FRIEND_ID }, [
      inseg.forward({ forwardId: "raw-forward-id-that-model-never-sees" }),
    ]);
    const prompt = mergeMessages(
      [],
      chatMessage(incoming),
      SELF_ID,
      "friend",
      FRIEND_ID,
      registry,
    );
    let forwardedInput: unknown;
    ctx.hookApi("get_forwarded_messages", (input) => {
      forwardedInput = input;
      return { messages: [] };
    });
    const tools = createMessageTools(
      qqContext(ctx.client, {
        scene: "friend",
        peerId: FRIEND_ID,
        senderId: FRIEND_ID,
        groupId: undefined,
      }),
      registry,
    );

    expect(prompt).toContain('forward id="f1"');
    await execute(tools, "get_forwarded_messages", { forwardId: "f1" });

    expect(forwardedInput).toEqual({
      forward_id: "raw-forward-id-that-model-never-sees",
    });
  });

  it("preserves private-file file_hash from rendering through URL resolution", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const registry = new HandleRegistry();
    const incoming = ctx.mock.inbox.friend({ userId: FRIEND_ID }, [
      inseg.file({
        fileId: "raw-private-file-id",
        fileName: "private.txt",
        fileHash: "required-private-file-hash",
      }),
    ]);
    const prompt = mergeMessages(
      [],
      chatMessage(incoming),
      SELF_ID,
      "friend",
      FRIEND_ID,
      registry,
    );
    let downloadInput: unknown;
    ctx.hookApi("get_private_file_download_url", (input) => {
      downloadInput = input;
      return { download_url: "https://example.invalid/private.txt" };
    });
    const entry = registry.resolve("d1");

    expect(prompt).toMatch(/<file\b[^>]*\bid="d1"/);
    expect(entry).toMatchObject({
      kind: "file",
      rawId: "raw-private-file-id",
      meta: { fileHash: "required-private-file-hash" },
    });
    await resolveDownloadUrl(
      qqContext(ctx.client, {
        scene: "friend",
        peerId: FRIEND_ID,
        senderId: FRIEND_ID,
        groupId: undefined,
      }),
      entry!.meta!,
    );

    expect(downloadInput).toEqual({
      user_id: FRIEND_ID,
      file_id: "raw-private-file-id",
      file_hash: "required-private-file-hash",
    });
  });
});
