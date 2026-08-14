import type { MockContext } from "@fraqjs/plugin-mock";
import { inseg } from "@fraqjs/plugin-mock";
import { MessageStoreService } from "@fraqjs/plugin-message-store";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Memory } from "../src/memory/index.js";
import { MEMORY_MAINTENANCE_PROMPT } from "../src/prompt/memory.js";
import {
  createAuditModel,
  createBotHarness,
  createFixedModel,
  createSequenceModel,
  createTestConfig,
  FRIEND_ID,
  GROUP_ID,
  MEMBER_ID,
  SELF_ID,
} from "./fixtures.js";

const sandbox = vi.hoisted(() => {
  const manager = {
    create: vi.fn(async () => {
      throw new Error("tests must not create Docker containers");
    }),
    attach: vi.fn(async () => {
      throw new Error("tests must not attach Docker containers");
    }),
    has: vi.fn(() => false),
    ids: vi.fn(() => []),
  };
  return {
    manager,
    registry: { get: vi.fn(() => manager) },
  };
});

vi.mock("../src/sandbox/registry.js", () => ({
  containerRegistry: sandbox.registry,
}));

const contexts: MockContext[] = [];
const tempDirs: string[] = [];

function createKnowledgeFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "sakiko-knowledge-"));
  tempDirs.push(directory);
  const path = join(directory, "chunks.jsonl");
  writeFileSync(
    path,
    `${JSON.stringify({
      id: "campus-1",
      title: "校园手册",
      headings: ["食堂"],
      text: "观畴园营业时间",
    })}\n`,
  );
  return path;
}

function flushEventQueue(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function harness(
  ...args: Parameters<typeof createBotHarness>
): ReturnType<typeof createBotHarness> {
  const result = await createBotHarness(...args);
  contexts.push(result.ctx);
  return result;
}

beforeEach(() => {
  sandbox.registry.get.mockImplementation(() => sandbox.manager);
});

afterEach(async () => {
  await Promise.all(contexts.splice(0).map((ctx) => ctx.stop()));
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("message trigger gates", () => {
  it("runs the agent for a friend text message", async () => {
    const { ctx, model } = await harness();

    await ctx.mock.receiveFriend({ userId: FRIEND_ID }, [inseg.text("你好")]);

    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    expect(
      ctx.mock.apiCalls.some(
        (call) => call.endpoint === "send_private_message",
      ),
    ).toBe(true);
  });

  it("allows private chats regardless of the group session allowlist", async () => {
    const model = createFixedModel();
    const config = createTestConfig(model, {
      sessions: { [FRIEND_ID]: { enabled: false } },
    });
    const { ctx } = await harness({ model, config });

    await ctx.mock.receiveFriend({ userId: FRIEND_ID }, [inseg.text("你好")]);

    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
  });

  it("denies groups that are not enabled in the session allowlist", async () => {
    const model = createFixedModel();
    const config = createTestConfig(model, {
      sessions: { [GROUP_ID]: { enabled: false } },
    });
    const { ctx } = await harness({ model, config });

    await ctx.mock.receiveGroup({ groupId: GROUP_ID, userId: MEMBER_ID }, [
      inseg.mention(SELF_ID, "test-bot"),
      inseg.text("你好"),
    ]);

    await vi.waitFor(() =>
      expect(
        ctx.mock.apiCalls.some(
          (call) => call.endpoint === "get_history_messages",
        ),
      ).toBe(true),
    );
    expect(model.doStreamCalls).toHaveLength(0);
  });

  it.each([
    ["image", [inseg.image({ resourceId: "image-raw-id" })]],
    [
      "file",
      [
        inseg.file({
          fileId: "file-raw-id",
          fileName: "report.txt",
          fileHash: "private-file-hash",
        }),
      ],
    ],
    ["mention only", [inseg.mention(SELF_ID, "test-bot")]],
  ])(
    "does not run the agent for a friend %s message",
    async (_name, segments) => {
      const { ctx, model } = await harness();

      await ctx.mock.receiveFriend({ userId: FRIEND_ID }, segments);

      await vi.waitFor(() =>
        expect(
          ctx.mock.apiCalls.some(
            (call) => call.endpoint === "get_history_messages",
          ),
        ).toBe(true),
      );
      expect(model.doStreamCalls).toHaveLength(0);
    },
  );

  it("runs the agent when mentioned in a group", async () => {
    const { ctx, model } = await harness();

    await ctx.mock.receiveGroup({ groupId: GROUP_ID, userId: MEMBER_ID }, [
      inseg.mention(SELF_ID, "test-bot"),
      inseg.text("在吗"),
    ]);

    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
  });

  it("nudges a friend before sending the triggered reply", async () => {
    const model = createFixedModel();
    const config = createTestConfig(model, {
      bot: { nudgeOnTrigger: true },
    });
    const { ctx } = await harness({ model, config });

    await ctx.mock.receiveFriend({ userId: FRIEND_ID }, [inseg.text("你好")]);
    await vi.waitFor(() =>
      expect(
        ctx.mock.apiCalls.some(
          (call) => call.endpoint === "send_private_message",
        ),
      ).toBe(true),
    );

    const endpoints = ctx.mock.apiCalls.map((call) => call.endpoint);
    expect(endpoints.indexOf("send_friend_nudge")).toBeLessThan(
      endpoints.indexOf("send_private_message"),
    );
    expect(
      ctx.mock.apiCalls.find((call) => call.endpoint === "send_friend_nudge")
        ?.params,
    ).toEqual({ user_id: FRIEND_ID, is_self: false });
  });

  it("nudges the group sender, but never nudges a non-triggering group message", async () => {
    const model = createFixedModel();
    const config = createTestConfig(model, {
      bot: { nudgeOnTrigger: true },
    });
    const { ctx } = await harness({ model, config });

    await ctx.mock.receiveGroup({ groupId: GROUP_ID, userId: MEMBER_ID }, [
      inseg.text("普通群聊"),
    ]);
    expect(
      ctx.mock.apiCalls.some((call) => call.endpoint === "send_group_nudge"),
    ).toBe(false);

    await ctx.mock.receiveGroup({ groupId: GROUP_ID, userId: MEMBER_ID }, [
      inseg.mention(SELF_ID, "test-bot"),
      inseg.text("在吗"),
    ]);
    await vi.waitFor(() =>
      expect(
        ctx.mock.apiCalls.some(
          (call) => call.endpoint === "send_group_message",
        ),
      ).toBe(true),
    );

    expect(
      ctx.mock.apiCalls.find((call) => call.endpoint === "send_group_nudge")
        ?.params,
    ).toEqual({ group_id: GROUP_ID, user_id: MEMBER_ID });
  });

  it("runs the agent when replying to the bot in a group", async () => {
    const { ctx, model } = await harness();

    await ctx.mock.receiveGroup({ groupId: GROUP_ID, userId: MEMBER_ID }, [
      inseg.reply({
        message_seq: 7,
        sender_id: SELF_ID,
        sender_name: "test-bot",
        time: 1_700_000_000,
        segments: [inseg.text("之前的回复")],
      }),
      inseg.text("继续说"),
    ]);

    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
  });

  it("mounts the selected knowledge base only for its configured group", async () => {
    const model = createFixedModel();
    const knowledgePath = createKnowledgeFile();
    const groupDescription = "只在校园问题需要资料时检索";
    const config = createTestConfig(model, {
      sessions: {
        [GROUP_ID]: {
          enabled: true,
          knowledge: {
            base: "campus",
            toolDescription: groupDescription,
          },
        },
        [FRIEND_ID]: { enabled: true },
      },
      knowledge: {
        bases: {
          campus: {
            path: knowledgePath,
            toolDescription: "base description",
            maxResults: 5,
          },
        },
      },
    });
    const { ctx } = await harness({ model, config });

    await ctx.mock.receiveGroup({ groupId: GROUP_ID, userId: MEMBER_ID }, [
      inseg.mention(SELF_ID, "test-bot"),
      inseg.text("食堂几点开"),
    ]);
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    const groupTool = model.doStreamCalls[0]?.tools?.find(
      (candidate) => candidate.name === "search_knowledge",
    );
    expect(groupTool).toMatchObject({
      type: "function",
      description: groupDescription,
    });

    await ctx.mock.receiveFriend({ userId: FRIEND_ID }, [
      inseg.text("食堂几点开"),
    ]);
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(2));
    expect(model.doStreamCalls[1]?.tools).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "search_knowledge" }),
      ]),
    );
  });

  it("mounts web search globally when enabled", async () => {
    const model = createFixedModel();
    const config = createTestConfig(model, {
      sessions: { [FRIEND_ID]: { enabled: true } },
      webSearch: {
        enabled: true,
        apiKey: "test-key",
        baseURL: "https://api.deepseek.com",
        model: "deepseek-v4-flash",
        maxResults: 5,
        maxOutputTokens: 1500,
        timeoutMs: 30_000,
      },
    });
    const { ctx } = await harness({ model, config });

    await ctx.mock.receiveFriend({ userId: FRIEND_ID }, [
      inseg.text("搜索今天的新闻"),
    ]);
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    expect(model.doStreamCalls[0]?.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "search_web", type: "function" }),
      ]),
    );
  });

  it("does not create memory work for a non-triggering group message", async () => {
    const enqueue = vi.spyOn(Memory.prototype, "enqueueMaintenance");
    const model = createFixedModel();
    const config = createTestConfig(model, { memoryEnabled: true });
    const { ctx, app } = await harness({ model, config });

    await ctx.mock.receiveGroup({ groupId: GROUP_ID, userId: MEMBER_ID }, [
      inseg.text("普通群聊消息"),
    ]);

    await flushEventQueue();
    expect(app.memorySystem).toBeInstanceOf(Memory);
    expect(enqueue).not.toHaveBeenCalled();
    expect(model.doStreamCalls).toHaveLength(0);
  });

  it("continues the same cached request shape for background memory maintenance", async () => {
    const model = createFixedModel("normal draft");
    const config = createTestConfig(model, { memoryEnabled: true });
    const { ctx, obs } = await harness({ model, config });

    await ctx.mock.receiveFriend({ userId: FRIEND_ID }, [
      inseg.text("remember this conversation"),
    ]);

    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(2));
    const [normal, maintenance] = model.doStreamCalls;
    expect(maintenance?.tools).toEqual(normal?.tools);
    expect(maintenance?.prompt.slice(0, normal?.prompt.length)).toEqual(
      normal?.prompt,
    );
    expect(maintenance?.prompt.at(-2)).toMatchObject({ role: "assistant" });
    expect(JSON.stringify(maintenance?.prompt.at(-2))).toContain(
      "normal draft",
    );
    expect(maintenance?.prompt.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "text", text: MEMORY_MAINTENANCE_PROMPT }],
    });

    const sends = ctx.mock.apiCalls.filter(
      (call) => call.endpoint === "send_private_message",
    );
    expect(sends).toHaveLength(1);
    expect(JSON.stringify(sends[0])).toContain("normal draft");
    const maintenanceEvent = obs
      .listRuns()[0]
      ?.events.find((event) => event.type === "memory.maintenance.finish");
    expect(maintenanceEvent).toMatchObject({
      type: "memory.maintenance.finish",
      promptCacheHitTokens: 0,
      promptCacheMissTokens: 1,
      cacheHitRatio: 0,
    });
  });

  it("ignores messages sent by the bot itself", async () => {
    const { ctx, model } = await harness();

    await ctx.mock.receiveFriend(
      { userId: SELF_ID, senderId: SELF_ID, peerId: SELF_ID },
      [inseg.text("self message")],
    );

    await flushEventQueue();
    expect(model.doStreamCalls).toHaveLength(0);
  });

  it("ignores temporary-session messages", async () => {
    const { ctx, model } = await harness();

    await ctx.mock.receiveTemp(
      { userId: MEMBER_ID, peerId: MEMBER_ID, groupId: GROUP_ID },
      [inseg.text("temp message")],
    );

    await flushEventQueue();
    expect(model.doStreamCalls).toHaveLength(0);
  });
});

describe("output audit gate", () => {
  it("audits the raw draft before tone starts, then trusts tone output", async () => {
    let releaseAudit!: () => void;
    const auditWait = new Promise<void>((resolve) => {
      releaseAudit = resolve;
    });
    const model = createSequenceModel("原始安全回复", "tone 改写回复");
    const auditModel = createAuditModel(true, "通过", auditWait);
    const config = createTestConfig(model, {
      auditModel,
      tone: { enabled: true, minSegmentGapMs: 0 },
      security: { auditEnabled: true },
    });
    const { ctx, obs } = await harness({ model, config });

    const processing = ctx.mock.receiveFriend({ userId: FRIEND_ID }, [
      inseg.text("请回复"),
    ]);
    await vi.waitFor(() => expect(auditModel.doGenerateCalls).toHaveLength(1));
    expect(model.doStreamCalls).toHaveLength(1);
    expect(
      ctx.mock.apiCalls.some(
        (call) => call.endpoint === "send_private_message",
      ),
    ).toBe(false);

    releaseAudit();
    await processing;
    await vi.waitFor(() =>
      expect(
        ctx.mock.apiCalls.filter(
          (call) => call.endpoint === "send_private_message",
        ),
      ).toHaveLength(1),
    );
    const sent = JSON.stringify(
      ctx.mock.apiCalls.find((call) => call.endpoint === "send_private_message")
        ?.params,
    );
    expect(sent).toContain("tone 改写回复");
    expect(sent).not.toContain("原始安全回复");
    expect(sent).not.toContain('"type":"face"');

    const events = obs.listRuns()[0]?.events ?? [];
    const auditEvent = events.find((event) => event.type === "audit");
    const toneStart = events.find((event) => event.type === "tone.start");
    expect(auditEvent).toMatchObject({
      phase: "output",
      passed: true,
      reason: "通过",
    });
    expect(auditEvent!.seq).toBeLessThan(toneStart!.seq);
    const auditPrompt = JSON.stringify(auditModel.doGenerateCalls[0]?.prompt);
    expect(auditPrompt).toContain("原始安全回复");
    expect(auditPrompt).not.toContain("tone 改写回复");
  });

  it("blocks a rejected raw draft before tone and sends only the configured QQ face", async () => {
    const model = createSequenceModel("有害原始输出", "不应生成的 tone 文本");
    const auditModel = createAuditModel(false, "原始输出有害");
    const config = createTestConfig(model, {
      auditModel,
      tone: { enabled: true, minSegmentGapMs: 0 },
      security: {
        auditEnabled: true,
        auditBlockedFaceId: "66",
      },
    });
    const { ctx, obs } = await harness({ model, config });

    await ctx.mock.receiveFriend({ userId: FRIEND_ID }, [inseg.text("请回复")]);
    await vi.waitFor(() =>
      expect(
        ctx.mock.apiCalls.filter(
          (call) => call.endpoint === "send_private_message",
        ),
      ).toHaveLength(1),
    );

    const sent = JSON.stringify(
      ctx.mock.apiCalls.find((call) => call.endpoint === "send_private_message")
        ?.params,
    );
    expect(sent).toContain('"type":"face"');
    expect(sent).toContain('"face_id":"66"');
    expect(sent).not.toContain("有害原始输出");
    expect(sent).not.toContain("不应生成的 tone 文本");
    expect(model.doStreamCalls).toHaveLength(1);
    expect(
      obs.listRuns()[0]?.events.find((event) => event.type === "audit"),
    ).toMatchObject({
      phase: "output",
      passed: false,
      reason: "原始输出有害",
    });
  });

  it("fails closed when the raw-output audit agent errors", async () => {
    const model = createFixedModel("未经审计的原始回复");
    const auditModel = createAuditModel(true);
    auditModel.doGenerate = async () => {
      throw new Error("audit unavailable");
    };
    const config = createTestConfig(model, {
      auditModel,
      tone: { enabled: false },
      security: {
        auditEnabled: true,
        auditBlockedFaceId: "27",
      },
    });
    const { ctx, obs } = await harness({ model, config });

    await ctx.mock.receiveFriend({ userId: FRIEND_ID }, [inseg.text("测试")]);
    await vi.waitFor(() =>
      expect(
        ctx.mock.apiCalls.filter(
          (call) => call.endpoint === "send_private_message",
        ),
      ).toHaveLength(1),
    );

    const sent = JSON.stringify(
      ctx.mock.apiCalls.find((call) => call.endpoint === "send_private_message")
        ?.params,
    );
    expect(sent).toContain('"face_id":"27"');
    expect(sent).not.toContain("未经审计的原始回复");
    expect(
      obs.listRuns()[0]?.events.find((event) => event.type === "audit"),
    ).toMatchObject({
      passed: false,
      error: "audit unavailable",
    });
  });
});

describe("isolated runtime and history", () => {
  it("keeps the current message and remote prime deterministic while storing concurrently", async () => {
    const model = createFixedModel();
    const config = createTestConfig(model, { messageStoreEnabled: true });
    let previousSeq = 0;
    const { ctx, obs } = await harness({
      model,
      config,
      beforeStart: (mockCtx) => {
        previousSeq = mockCtx.mock.inbox.friend(
          { userId: FRIEND_ID, messageSeq: 40 },
          [inseg.text("previous remote message")],
        ).message_seq;
      },
    });

    const current = await ctx.mock.receiveFriend(
      { userId: FRIEND_ID, messageSeq: 41 },
      [inseg.text("current message")],
    );

    await vi.waitFor(() => expect(obs.listRuns()).toHaveLength(1));
    const prompt = obs.listRuns()[0]?.prompt ?? "";
    expect(prompt).toContain(`seq="${previousSeq}"`);
    expect(prompt).toContain(
      `<current>\n    <message seq="${current.message_seq}"`,
    );
    await vi.waitFor(async () => {
      expect(
        await ctx.resolve(MessageStoreService).getMessage({
          message_scene: "friend",
          peer_id: FRIEND_ID,
          message_seq: current.message_seq,
        }),
      ).toEqual({ message: current });
    });
  });

  it("uses the Fraq mock service, fixed model, and fake sandbox manager only", async () => {
    const { ctx, model } = await harness();

    await ctx.mock.receiveFriend({ userId: FRIEND_ID }, [
      inseg.text("isolated"),
    ]);

    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    expect(ctx.mock.startEventCalls).toBe(1);
    expect(model.provider).toBe("mock-provider");
    expect(sandbox.registry.get).toHaveBeenCalledWith("friend", FRIEND_ID);
    expect(sandbox.manager.create).not.toHaveBeenCalled();
    expect(sandbox.manager.attach).not.toHaveBeenCalled();
  });

  it("sorts primed history by message_seq before building the prompt", async () => {
    let unsortedHistory: ReturnType<MockContext["mock"]["inbox"]["friend"]>[] =
      [];
    const { ctx, obs } = await harness({
      beforeStart: (mockCtx) => {
        const third = mockCtx.mock.inbox.friend(
          { userId: FRIEND_ID, messageSeq: 3 },
          [inseg.text("third")],
        );
        const first = mockCtx.mock.inbox.friend(
          { userId: FRIEND_ID, messageSeq: 1 },
          [inseg.text("first")],
        );
        const second = mockCtx.mock.inbox.friend(
          { userId: FRIEND_ID, messageSeq: 2 },
          [inseg.text("second")],
        );
        unsortedHistory = [third, first, second];
        mockCtx.hookApi("get_history_messages", () => ({
          messages: unsortedHistory,
        }));
      },
    });

    await ctx.mock.receiveFriend({ userId: FRIEND_ID, messageSeq: 4 }, [
      inseg.text("current"),
    ]);

    await vi.waitFor(() => expect(obs.listRuns()).toHaveLength(1));
    const prompt = obs.listRuns()[0]?.prompt ?? "";
    expect(prompt.indexOf('seq="1"')).toBeLessThan(prompt.indexOf('seq="2"'));
    expect(prompt.indexOf('seq="2"')).toBeLessThan(prompt.indexOf('seq="3"'));
    expect(prompt.indexOf('seq="3"')).toBeLessThan(prompt.indexOf('seq="4"'));
  });

  it("marks a failed history prime so later messages do not retry it", async () => {
    let historyCalls = 0;
    const { ctx } = await harness({
      beforeStart: (mockCtx) => {
        mockCtx.hookApi("get_history_messages", () => {
          historyCalls += 1;
          throw new Error("history unavailable");
        });
      },
    });

    await ctx.mock.receiveFriend({ userId: FRIEND_ID, messageSeq: 100 }, [
      inseg.text("first"),
    ]);
    await vi.waitFor(() => expect(historyCalls).toBe(1));
    await ctx.mock.receiveFriend({ userId: FRIEND_ID, messageSeq: 101 }, [
      inseg.text("second"),
    ]);

    await vi.waitFor(() =>
      expect(
        ctx.mock.apiCalls.filter(
          (call) => call.endpoint === "send_private_message",
        ),
      ).toHaveLength(2),
    );
    expect(historyCalls).toBe(1);
  });

  it("isolates friend and group history when their numeric peer IDs match", async () => {
    const sharedId = GROUP_ID;
    const model = createFixedModel();
    const config = createTestConfig(model, {
      sessions: { [sharedId]: { enabled: true } },
    });
    const { ctx, obs } = await harness({ model, config });

    await ctx.mock.receiveFriend({ userId: sharedId, messageSeq: 700 }, [
      inseg.text("private-only-marker"),
    ]);
    await vi.waitFor(() => expect(obs.listRuns()).toHaveLength(1));

    await ctx.mock.receiveGroup(
      { groupId: sharedId, userId: MEMBER_ID, messageSeq: 701 },
      [inseg.mention(SELF_ID, "test-bot"), inseg.text("group-message")],
    );
    await vi.waitFor(() => expect(obs.listRuns()).toHaveLength(2));

    const groupRun = obs.listRuns().find((run) => run.scene === "group");
    expect(groupRun?.prompt).toContain("group-message");
    expect(groupRun?.prompt).not.toContain("private-only-marker");
    expect(sandbox.registry.get).toHaveBeenCalledWith("friend", sharedId);
    expect(sandbox.registry.get).toHaveBeenCalledWith("group", sharedId);
  });
});
