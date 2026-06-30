import {
  ToolLoopAgent,
  stepCountIs,
  type ToolSet,
  type LanguageModel,
} from "ai";
import type { ThinkingPreset } from "../config.js";

export interface MainAgentOptions {
  model: LanguageModel;
  instructions: string;
  tools: ToolSet;
  maxSteps: number;
  thinking?: ThinkingPreset;
}

function providerOptionsFor(thinking?: ThinkingPreset) {
  if (!thinking) return undefined;
  return {
    deepseek: {
      thinking: { type: thinking.enabled ? "enabled" : "disabled" },
      ...(thinking.reasoningEffort
        ? { reasoningEffort: thinking.reasoningEffort }
        : {}),
    },
  };
}

/** Construct the main conversation Agent. Tools are pre-assembled by scene/permissions (see tools/index.ts buildTools). */
export function createMainAgent(
  o: MainAgentOptions,
): ToolLoopAgent<never, ToolSet, never> {
  const providerOptions = providerOptionsFor(o.thinking);
  return new ToolLoopAgent({
    model: o.model,
    instructions: o.instructions,
    tools: o.tools,
    stopWhen: stepCountIs(o.maxSteps),
    ...(providerOptions ? { providerOptions } : {}),
  });
}
