import { ai } from "@fraqjs/plugin-ai";
import type { LanguageModel } from "ai";
import { z } from "zod";
import type { SecurityConfig } from "../config.js";
import { OUTPUT_AUDIT_PROMPT } from "../prompt/audit.js";

const auditSchema = z.object({
  passed: z.boolean(),
  reason: z.string().trim().min(1).max(240),
});

export interface OutputAuditResult {
  passed: boolean;
  reason: string;
  usage: { inputTokens: number; outputTokens: number };
  durationMs: number;
}

/** Run an isolated, tool-free structured output audit. Errors intentionally bubble to the fail-closed caller. */
export async function runOutputAudit(o: {
  model: LanguageModel;
  output: string;
  config: SecurityConfig;
}): Promise<OutputAuditResult> {
  const started = Date.now();
  const result = await ai.generateText({
    model: o.model,
    instructions: OUTPUT_AUDIT_PROMPT,
    prompt: JSON.stringify({ output: o.output }),
    output: ai.Output.object({ schema: auditSchema }),
    temperature: 0,
    maxOutputTokens: o.config.auditMaxOutputTokens,
    timeout: o.config.auditTimeoutMs,
    maxRetries: 0,
    providerOptions: {
      deepseek: { thinking: { type: "disabled" as const } },
    },
  });

  return {
    passed: result.output.passed,
    reason: result.output.reason,
    usage: {
      inputTokens: result.usage.inputTokens ?? 0,
      outputTokens: result.usage.outputTokens ?? 0,
    },
    durationMs: Date.now() - started,
  };
}
