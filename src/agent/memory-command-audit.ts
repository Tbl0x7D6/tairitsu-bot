import { ai } from "@fraqjs/plugin-ai";
import type { LanguageModel } from "ai";
import { z } from "zod";
import type { SecurityConfig } from "../config.js";
import { MEMORY_COMMAND_AUDIT_PROMPT } from "../prompt/memory-command-audit.js";

const auditSchema = z.object({
  passed: z.boolean(),
  reason: z.string().trim().min(1).max(240),
});

export interface MemoryCommandAuditResult {
  passed: boolean;
  reason: string;
}

/** Isolated, tool-free, fail-closed audit for user-supplied persistent memory. */
export async function runMemoryCommandAudit(o: {
  model: LanguageModel;
  scope: "person" | "session";
  operation: "add" | "update";
  content: string;
  config: SecurityConfig;
}): Promise<MemoryCommandAuditResult> {
  const result = await ai.generateText({
    model: o.model,
    instructions: MEMORY_COMMAND_AUDIT_PROMPT,
    prompt: JSON.stringify({
      scope: o.scope,
      operation: o.operation,
      content: o.content,
    }),
    output: ai.Output.object({ schema: auditSchema }),
    temperature: 0,
    maxOutputTokens: o.config.auditMaxOutputTokens,
    timeout: o.config.auditTimeoutMs,
    maxRetries: 0,
    providerOptions: {
      deepseek: { thinking: { type: "disabled" as const } },
    },
  });

  return result.output;
}
