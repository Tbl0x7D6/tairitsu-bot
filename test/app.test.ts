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
  createBotHarness,
  createFixedModel,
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
    expect(sandbox.registry.get).toHaveBeenCalledWith(FRIEND_ID);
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
});
