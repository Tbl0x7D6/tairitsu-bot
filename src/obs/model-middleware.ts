import type { LanguageModel, LanguageModelMiddleware } from "ai";
import type { PromptPart, SerializedPromptMessage } from "./events.js";
import type { Obs } from "./bus.js";
import type { AgentPhase } from "../agent/phase.js";

/** Object-backed models accepted by AI SDK 7's wrapLanguageModel (string registry IDs are excluded). */
type WrappableLanguageModel = Exclude<LanguageModel, string>;

/**
 * AI SDK model middleware: captures each model call's request prompt at the wire layer,
 * emitting it as a `llm.request` event. Read-only pass-through, does not modify requests.
 *
 * This is the key to debugging context management — you can see how system prompts,
 * merged history, and tool results are encoded into messages sent to the model.
 */
export function createObsMiddleware(
  obs: Obs,
  runId: string,
  getPhase?: () => AgentPhase,
): LanguageModelMiddleware {
  const calls: Record<AgentPhase, number> = { normal: 0, memory: 0 };
  return {
    specificationVersion: "v4",
    transformParams: async ({ params, model }) => {
      const agentPhase = getPhase?.() ?? "normal";
      const callIndex = ++calls[agentPhase];
      obs.emit({
        type: "llm.request",
        runId,
        agentPhase,
        callIndex,
        model: model.modelId,
        provider: model.provider,
        messages: serializePrompt(params.prompt),
      });
      return params;
    },
  };
}

// Minimal wire-level prompt structure mirror (decoupled from @ai-sdk/provider internals)

interface WirePart {
  type: string;
  [k: string]: unknown;
}
interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | WirePart[];
}

/**
 * Serialize wire-level prompt into a JSON-safe renderable shape.
 * Input is loosely typed as `readonly unknown[]` (params.prompt structure is unreachable here);
 * unrecognized parts are mapped to `{type:"unknown"}` so the frontend can always render.
 */
export function serializePrompt(
  prompt: readonly unknown[],
): SerializedPromptMessage[] {
  return prompt.map((m) => serializeMessage(m as WireMessage));
}

function serializeMessage(m: WireMessage): SerializedPromptMessage {
  if (typeof m.content === "string")
    return { role: m.role, content: m.content } as SerializedPromptMessage;
  const parts: PromptPart[] = (m.content as WirePart[]).map(serializePart);
  return { role: m.role, content: parts } as SerializedPromptMessage;
}

function serializePart(p: WirePart): PromptPart {
  switch (p.type) {
    case "text":
    case "reasoning":
      return { type: p.type, text: String(p.text ?? "") };
    case "tool-call":
      return {
        type: "tool-call",
        toolCallId: String(p.toolCallId ?? ""),
        toolName: String(p.toolName ?? ""),
        input: p.input,
      };
    case "tool-result":
      return {
        type: "tool-result",
        toolCallId: String(p.toolCallId ?? ""),
        toolName: String(p.toolName ?? ""),
        output: (p.output ?? p.result) as unknown,
      };
    case "file":
      return {
        type: "file",
        mediaType: String(p.mediaType ?? "application/octet-stream"),
        filename: p.filename as string | undefined,
      };
    default:
      return { type: "unknown", raw: p };
  }
}

/** Runtime check for object-backed AI SDK models that wrapLanguageModel can normalize to V4. */
export function isWrappableLanguageModel(
  model: unknown,
): model is WrappableLanguageModel {
  if (typeof model !== "object" || model === null) return false;
  const version = (model as { specificationVersion?: unknown })
    .specificationVersion;
  return version === "v2" || version === "v3" || version === "v4";
}
