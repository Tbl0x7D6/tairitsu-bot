import type {
  ModelMessage,
  ProviderMetadata,
  TextStreamPart,
  ToolSet,
} from "ai";
import type { AgentPhase } from "./phase.js";
import type { Obs } from "../obs/index.js";

interface AgentStreamResult {
  fullStream: AsyncIterable<TextStreamPart<ToolSet>>;
  responseMessages: PromiseLike<ModelMessage[]>;
  usage: PromiseLike<{
    inputTokens?: number;
    outputTokens?: number;
    inputTokenDetails?: {
      cacheReadTokens?: number;
      noCacheTokens?: number;
    };
  }>;
  providerMetadata: PromiseLike<ProviderMetadata | undefined>;
}

export interface AgentLike {
  stream(
    opts: { prompt: string } | { messages: ModelMessage[] },
  ): PromiseLike<AgentStreamResult>;
}

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  noCacheTokens?: number;
  promptCacheHitTokens?: number;
  promptCacheMissTokens?: number;
}

export interface RunResult {
  reply: string;
  steps: number;
  usage: RunUsage;
  responseMessages: ModelMessage[];
}

export type RunAgentInput =
  | { prompt: string; messages?: never }
  | { messages: ModelMessage[]; prompt?: never };

export interface RunAgentOptions {
  phase?: AgentPhase;
  captureResponseMessages?: boolean;
  discardTextOutput?: boolean;
}

/** Run one agent call and retain the SDK-native messages needed for a cached continuation. */
export async function runAgent(
  agent: AgentLike,
  input: RunAgentInput,
  obs: Obs,
  runId: string,
  options: RunAgentOptions = {},
): Promise<RunResult> {
  const result = await agent.stream(
    input.messages ? { messages: input.messages } : { prompt: input.prompt },
  );
  const { fullStream } = result;
  const phase = options.phase ?? "normal";

  let step = 0;
  let stepText = "";
  let reply = "";
  const callStart = new Map<string, number>();

  for await (const part of fullStream) {
    switch (part.type) {
      case "start-step":
        step += 1;
        stepText = "";
        obs.emit({ type: "agent.step", runId, agentPhase: phase, step });
        break;
      case "reasoning-delta":
        obs.emit({
          type: "llm.reasoning",
          runId,
          agentPhase: phase,
          step,
          delta: part.text,
        });
        break;
      case "text-delta":
        stepText += part.text;
        obs.emit({
          type: "llm.text",
          runId,
          agentPhase: phase,
          step,
          delta: part.text,
        });
        break;
      case "tool-call":
        callStart.set(part.toolCallId, Date.now());
        obs.emit({
          type: "tool.call",
          runId,
          agentPhase: phase,
          step,
          toolName: part.toolName,
          callId: part.toolCallId,
          input: part.input,
        });
        break;
      case "tool-result":
        obs.emit({
          type: "tool.result",
          runId,
          agentPhase: phase,
          step,
          toolName: part.toolName,
          callId: part.toolCallId,
          ok: true,
          output: part.output,
          durationMs:
            Date.now() - (callStart.get(part.toolCallId) ?? Date.now()),
        });
        break;
      case "tool-error":
        obs.emit({
          type: "tool.result",
          runId,
          agentPhase: phase,
          step,
          toolName: part.toolName,
          callId: part.toolCallId,
          ok: false,
          output: String((part as { error?: unknown }).error ?? "tool error"),
          durationMs:
            Date.now() - (callStart.get(part.toolCallId) ?? Date.now()),
        });
        break;
      case "finish-step":
        obs.emit({
          type: "llm.usage",
          runId,
          agentPhase: phase,
          step,
          inputTokens: part.usage?.inputTokens ?? 0,
          outputTokens: part.usage?.outputTokens ?? 0,
          cacheReadTokens:
            part.usage?.inputTokenDetails?.cacheReadTokens ?? undefined,
          noCacheTokens:
            part.usage?.inputTokenDetails?.noCacheTokens ?? undefined,
        });
        if (stepText.trim()) reply = stepText.trim();
        break;
      default:
        break;
    }
  }

  const [totalUsage, providerMetadata, responseMessages] = await Promise.all([
    Promise.resolve(result.usage),
    Promise.resolve(result.providerMetadata),
    options.captureResponseMessages
      ? Promise.resolve(result.responseMessages)
      : Promise.resolve([] as ModelMessage[]),
  ]);
  const deepseek = providerMetadata?.deepseek as
    | {
        promptCacheHitTokens?: number;
        promptCacheMissTokens?: number;
      }
    | undefined;
  const usage: RunUsage = {
    inputTokens: totalUsage.inputTokens ?? 0,
    outputTokens: totalUsage.outputTokens ?? 0,
    cacheReadTokens: totalUsage.inputTokenDetails?.cacheReadTokens,
    noCacheTokens: totalUsage.inputTokenDetails?.noCacheTokens,
    promptCacheHitTokens: deepseek?.promptCacheHitTokens,
    promptCacheMissTokens: deepseek?.promptCacheMissTokens,
  };

  return {
    reply: options.discardTextOutput ? "" : reply,
    steps: step,
    usage,
    responseMessages,
  };
}
