import { ToolLoopAgent, type ToolSet, type LanguageModel } from "ai";
import type { ThinkingPreset } from "../config.js";
import type { AgentPhase } from "./phase.js";

export interface MainAgentOptions {
  model: LanguageModel;
  instructions: string;
  tools: ToolSet;
  maxSteps: number;
  maintenanceMaxSteps?: number;
  getPhase?: () => AgentPhase;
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
): ToolLoopAgent<never, ToolSet> {
  const providerOptions = providerOptionsFor(o.thinking);
  return new ToolLoopAgent({
    model: o.model,
    instructions: o.instructions,
    tools: o.tools,
    stopWhen: ({ steps }) =>
      steps.length >=
      (o.getPhase?.() === "memory"
        ? (o.maintenanceMaxSteps ?? o.maxSteps)
        : o.maxSteps),
    ...(providerOptions ? { providerOptions } : {}),
  });
}
