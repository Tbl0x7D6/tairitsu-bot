import type { TextStreamPart, ToolSet } from "ai";
import type { Obs } from "../obs/index.js";

/** Minimal structural dependency: anything that can `.stream({prompt})` to produce a fullStream (ToolLoopAgent satisfies this). */
export interface AgentLike {
  stream(opts: { prompt: string }): Promise<{
    fullStream: AsyncIterable<TextStreamPart<ToolSet>>;
  }>;
}

export interface RunResult {
  reply: string;
  steps: number;
  usage: { inputTokens: number; outputTokens: number };
}

/**
 * Run one Agent, translating AI SDK's fullStream into observable events at a single point
 * (replaces the old scattered manual span wrapping). Returns final reply + step count + token usage.
 */
export async function runAgent(
  agent: AgentLike,
  prompt: string,
  obs: Obs,
  runId: string,
): Promise<RunResult> {
  const { fullStream } = await agent.stream({ prompt });

  let step = 0;
  let stepText = "";
  let reply = "";
  let inputTokens = 0;
  let outputTokens = 0;
  const callStart = new Map<string, number>();

  for await (const part of fullStream) {
    switch (part.type) {
      case "start-step":
        step += 1;
        stepText = "";
        obs.emit({ type: "agent.step", runId, step });
        break;
      case "reasoning-delta":
        obs.emit({ type: "llm.reasoning", runId, step, delta: part.text });
        break;
      case "text-delta":
        stepText += part.text;
        obs.emit({ type: "llm.text", runId, step, delta: part.text });
        break;
      case "tool-call":
        callStart.set(part.toolCallId, Date.now());
        obs.emit({
          type: "tool.call",
          runId,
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
        inputTokens += part.usage?.inputTokens ?? 0;
        outputTokens += part.usage?.outputTokens ?? 0;
        obs.emit({
          type: "llm.usage",
          runId,
          step,
          inputTokens: part.usage?.inputTokens ?? 0,
          outputTokens: part.usage?.outputTokens ?? 0,
        });
        if (stepText.trim()) reply = stepText.trim();
        break;
      default:
        break;
    }
  }

  return { reply, steps: step, usage: { inputTokens, outputTokens } };
}
