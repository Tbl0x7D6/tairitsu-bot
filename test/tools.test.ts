import { createMockContext, inseg } from "@fraqjs/plugin-mock";
import type { Context } from "@fraqjs/fraq";
import type { Tool, ToolSet } from "ai";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { describe, expect, it, vi } from "vitest";
import { createChatMessage, mergeMessages } from "../src/preprocess/chat.js";
import type { Memory } from "../src/memory/index.js";
import { MessageResources } from "../src/preprocess/resources.js";
import { RunScope, type ContainerManager } from "../src/sandbox/manager.js";
import { buildTools, guardToolExecutions } from "../src/tools/index.js";
import { resolveDownloadUrl } from "../src/tools/download.js";
import { MEMORY_WRITE_TOOLS } from "../src/tools/memory.js";
import { createMessageTools } from "../src/tools/qq/message.js";
import { createSystemTools } from "../src/tools/qq/system.js";
import { createSendTools } from "../src/tools/send.js";
import type { QQContext } from "../src/tools/types.js";
import type { DockerSandbox } from "../src/sandbox/docker.js";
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
    senderIsMaster: false,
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
      qq: qqContext(ctx, { botIsAdmin: true, senderIsMaster: true }),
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

  it("does not expose destructive group tools to ordinary members", () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const { scope } = fakeScope();
    const tools = buildTools({
      qq: qqContext(ctx, { botIsAdmin: true, senderIsMaster: false }),
      scope,
    });

    for (const name of [...dangerousTools, "recall_group_message"])
      expect(tools).not.toHaveProperty(name);
  });

  it("rechecks master authorization inside destructive tool execute", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const { scope } = fakeScope();
    const qq = qqContext(ctx, { botIsAdmin: true, senderIsMaster: true });
    const tools = buildTools({ qq, scope });
    const setName = vi.fn();
    const recall = vi.fn();
    ctx.hookApi("set_group_name", setName);
    ctx.hookApi("recall_group_message", recall);

    qq.senderIsMaster = false;
    await expect(
      execute(tools, "set_group_name", { name: "unauthorized" }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      execute(tools, "recall_group_message", { messageSeq: 81 }),
    ).resolves.toMatchObject({ recalled: false });
    expect(setName).not.toHaveBeenCalled();
    expect(recall).not.toHaveBeenCalled();
  });
});

describe("phase execution guard", () => {
  it("keeps provider-visible definitions stable while blocking execute", async () => {
    const executeAllowed = vi.fn(async () => ({ ok: true }));
    const executeDenied = vi.fn(async () => ({ ok: true }));
    const tools: ToolSet = {
      allowed: {
        description: "allowed description",
        inputSchema: z.object({ value: z.string() }),
        execute: executeAllowed,
      },
      denied: {
        description: "denied description",
        inputSchema: z.object({ value: z.string() }),
        execute: executeDenied,
      },
    };
    const onDenied = vi.fn();
    const guarded = guardToolExecutions(
      tools,
      (name) =>
        name === "denied"
          ? { allowed: false, reason: "wrong phase" }
          : { allowed: true },
      onDenied,
    );

    expect(Object.keys(guarded)).toEqual(Object.keys(tools));
    expect(guarded.allowed?.description).toBe(tools.allowed?.description);
    expect(guarded.allowed?.inputSchema).toBe(tools.allowed?.inputSchema);
    expect(guarded.denied?.inputSchema).toBe(tools.denied?.inputSchema);

    await expect(
      execute(guarded, "allowed", { value: "yes" }),
    ).resolves.toEqual({ ok: true });
    await expect(execute(guarded, "denied", { value: "no" })).resolves.toEqual({
      ok: false,
      error: "wrong phase",
    });
    expect(executeAllowed).toHaveBeenCalledOnce();
    expect(executeDenied).not.toHaveBeenCalled();
    expect(onDenied).toHaveBeenCalledWith("denied", "wrong phase");
  });

  it("allows only the correct real tools in normal and memory phases", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const { scope } = fakeScope();
    const editPerson = vi.fn().mockResolvedValue({
      changed: 1,
      items: [{ content: "must not be returned to the model" }],
    });
    const memory = { editPerson } as unknown as Memory;
    let phase: "normal" | "memory" = "normal";
    const tools = buildTools({
      qq: qqContext(ctx),
      scope,
      memory,
      allowedPersonIds: new Set([MEMBER_ID]),
      triggerSeq: 7,
      executionGuard: (name) => {
        const memoryTool = MEMORY_WRITE_TOOLS.has(name);
        return phase === "normal"
          ? { allowed: !memoryTool, reason: "normal phase" }
          : { allowed: memoryTool, reason: "memory phase" };
      },
    });

    expect(tools).toHaveProperty("edit_person_memory");
    expect(tools).toHaveProperty("edit_session_memory");
    await expect(
      execute(tools, "edit_person_memory", {
        personId: MEMBER_ID,
        operations: [{ op: "add", content: "fact" }],
      }),
    ).resolves.toEqual({ ok: false, error: "normal phase" });
    expect(editPerson).not.toHaveBeenCalled();

    phase = "memory";
    await expect(
      execute(tools, "edit_person_memory", {
        personId: MEMBER_ID,
        operations: [{ op: "add", content: "fact" }],
      }),
    ).resolves.toEqual({ ok: true, changed: 1 });
    expect(editPerson).toHaveBeenCalledWith({
      personId: MEMBER_ID,
      operations: [{ op: "add", content: "fact" }],
      scene: "group",
      peerId: GROUP_ID,
      triggerSeq: 7,
    });
    await expect(
      execute(tools, "edit_person_memory", {
        personId: MEMBER_ID + 1,
        operations: [{ op: "add", content: "outsider" }],
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: "只能整理本轮最近上下文中出现过的人",
    });
    expect(editPerson).toHaveBeenCalledOnce();
    await expect(execute(tools, "bash", { command: "pwd" })).resolves.toEqual({
      ok: false,
      error: "memory phase",
    });
  });
});

describe("sandbox artifact sending", () => {
  it("stages regular workspace files and removes the staged copy after upload", async () => {
    const root = await mkdtemp(join(tmpdir(), "sakiko-send-test-"));
    try {
      await writeFile(join(root, "report.txt"), "safe artifact");
      const ctx = createMockContext({ selfId: SELF_ID });
      const sandbox = {
        workspaceContainerPath: "/workspace",
        workspaceHostPath: root,
      } as DockerSandbox;
      const scope = {
        getSandbox: vi.fn(async () => sandbox),
      } as unknown as RunScope;
      let stagedPath = "";
      let uploadedContent = "";
      ctx.hookApi("upload_group_file", async (input) => {
        stagedPath = fileURLToPath(input.file_uri);
        uploadedContent = await readFile(stagedPath, "utf8");
        return { file_id: "uploaded-report" };
      });

      const result = await execute(
        createSendTools(qqContext(ctx), scope),
        "send_file",
        { path: "/workspace/report.txt" },
      );

      expect(result).toEqual({ sent: true, fileName: "report.txt" });
      expect(uploadedContent).toBe("safe artifact");
      expect(stagedPath).not.toContain(root);
      await expect(readFile(stagedPath)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects traversal and symlinks that resolve outside the workspace", async () => {
    const parent = await mkdtemp(join(tmpdir(), "sakiko-send-test-"));
    const root = join(parent, "workspace");
    const outside = join(parent, "secret.txt");
    try {
      await writeFile(outside, "host secret");
      await mkdir(root);
      await symlink(outside, join(root, "escape.txt"));
      const ctx = createMockContext({ selfId: SELF_ID });
      const upload = vi.fn(() => ({ file_id: "should-not-upload" }));
      ctx.hookApi("upload_group_file", upload);
      const sandbox = {
        workspaceContainerPath: "/workspace",
        workspaceHostPath: root,
      } as DockerSandbox;
      const scope = {
        getSandbox: vi.fn(async () => sandbox),
      } as unknown as RunScope;
      const tools = createSendTools(qqContext(ctx), scope);

      await expect(
        execute(tools, "send_file", {
          path: "/workspace/../secret.txt",
        }),
      ).resolves.toMatchObject({
        error: expect.stringContaining("/workspace"),
      });
      await expect(
        execute(tools, "send_file", { path: "/workspace/escape.txt" }),
      ).resolves.toMatchObject({
        error: expect.stringContaining("/workspace"),
      });
      expect(upload).not.toHaveBeenCalled();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});

describe("Milky API parameter mapping", () => {
  it("maps group_id, peer_id, user_id, and message_seq explicitly", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    const qq = qqContext(ctx, { botIsAdmin: true, senderIsMaster: true });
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
      qqContext(ctx, { botIsAdmin: true, senderIsMaster: true }),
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
