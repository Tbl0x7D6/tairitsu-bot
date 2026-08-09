import type { MockContext } from "@fraqjs/plugin-mock";
import { createMockContext } from "@fraqjs/plugin-mock";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { startBot } from "../src/bot.js";
import { resolveConfig, type AppConfig } from "../src/config.js";
import { Obs } from "../src/obs/index.js";

export const SELF_ID = 10_001;
export const FRIEND_ID = 20_001;
export const GROUP_ID = 30_001;
export const MEMBER_ID = 40_001;

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

type MockStreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
type MockStreamPart = MockStreamResult extends {
  stream: ReadableStream<infer Part>;
}
  ? Part
  : never;

export function createSequenceModel(...texts: string[]): MockLanguageModelV4 {
  let index = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const text = texts[Math.min(index++, texts.length - 1)] ?? "";
      const chunks: MockStreamPart[] = [
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "text-1" },
        { type: "text-delta", id: "text-1", delta: text },
        { type: "text-end", id: "text-1" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage,
        },
      ];
      return {
        stream: simulateReadableStream({
          chunks,
          initialDelayInMs: null,
          chunkDelayInMs: null,
        }),
      };
    },
  });
}

export function createFixedModel(text = "测试回复"): MockLanguageModelV4 {
  return createSequenceModel(text);
}

export function createAuditModel(
  passed: boolean,
  reason = passed ? "原始输出安全" : "原始输出不符合规则",
  wait?: Promise<void>,
): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: async () => {
      await wait;
      return {
        content: [
          { type: "text" as const, text: JSON.stringify({ passed, reason }) },
        ],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage,
        warnings: [],
      };
    },
  });
}

export function createTestConfig(
  model: MockLanguageModelV4,
  overrides: {
    memoryEnabled?: boolean;
    messageStoreEnabled?: boolean;
    sessions?: AppConfig["sessions"];
    knowledge?: AppConfig["knowledge"];
    webSearch?: AppConfig["webSearch"];
    bot?: Partial<AppConfig["bot"]>;
    tone?: Partial<AppConfig["tone"]>;
    security?: Partial<AppConfig["security"]>;
    auditModel?: MockLanguageModelV4;
  } = {},
): AppConfig {
  return resolveConfig({
    sessions: overrides.sessions ?? {},
    ai: {
      providers: {
        test: {
          models: { main: model, audit: overrides.auditModel ?? model },
        },
      },
      aliases: {
        agent: "test/main",
        tone: "test/main",
        audit: "test/audit",
        memory: "test/main",
        vision: "test/main",
      },
      defaultModel: "agent",
    },
    thinking: { agent: { enabled: false } },
    bot: overrides.bot,
    tone: { enabled: false, ...overrides.tone },
    security: overrides.security,
    database: {
      path: ":memory:",
      autoVacuumIntervalMinutes: 0,
    },
    messageStore: {
      enabled: overrides.messageStoreEnabled ?? false,
      autoFlush: { enabled: false },
    },
    knowledge: overrides.knowledge,
    webSearch: overrides.webSearch,
    memory: {
      enabled: overrides.memoryEnabled ?? false,
    },
    obs: {
      enabled: false,
      port: 0,
      persist: false,
      console: false,
      webDist: null,
    },
  });
}

export async function createBotHarness(
  options: {
    model?: MockLanguageModelV4;
    config?: AppConfig;
    beforeStart?: (ctx: MockContext) => void;
  } = {},
): Promise<{
  ctx: MockContext;
  model: MockLanguageModelV4;
  config: AppConfig;
  obs: Obs;
  app: Awaited<ReturnType<typeof startBot>>;
}> {
  const model = options.model ?? createFixedModel();
  const config = options.config ?? createTestConfig(model);
  const ctx = createMockContext({ selfId: SELF_ID });
  ctx.hookApi("get_login_info", () => ({
    uin: SELF_ID,
    nickname: "test-bot",
  }));
  options.beforeStart?.(ctx);
  const obs = new Obs();
  const app = await startBot(ctx, config, obs);
  return { ctx, model, config, obs, app };
}
