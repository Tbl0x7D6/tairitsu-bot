import type { ToolSet, LanguageModel } from "ai";
import type { RunScope } from "../sandbox/manager.js";
import type { QQContext } from "./types.js";
import { createReadTool } from "./read.js";
import { createWriteTool } from "./write.js";
import { createBashTool } from "./bash.js";
import { createSwitchContainerTool } from "./container.js";
import { createSystemTools } from "./qq/system.js";
import { createMessageTools } from "./qq/message.js";
import { createGroupAdminTools } from "./qq/group.js";
import { createSendTools } from "./send.js";
import { createDownloadFileTool } from "./download.js";
import { createDescribeImageTool } from "./vision.js";
import { MessageResources } from "../preprocess/resources.js";
import { createMemoryTools } from "./memory.js";
import type { Memory } from "../memory/index.js";
import type { ToolExecutionGuard } from "../agent/phase.js";
import {
  createKnowledgeSearchTool,
  type KnowledgeToolOptions,
} from "./knowledge.js";
import {
  createWebSearchTool,
  type WebSearchToolOptions,
} from "./web-search.js";

export { createReadTool } from "./read.js";
export { createWriteTool } from "./write.js";
export { createBashTool } from "./bash.js";
export type { QQContext, Scene } from "./types.js";

/** Sandbox toolkit (read/write/bash), dynamically resolves current container via RunScope. */
export function createSandboxTools(scope: RunScope): ToolSet {
  return {
    read: createReadTool(scope),
    write: createWriteTool(scope),
    bash: createBashTool(scope),
  };
}

export interface BuildToolsOptions {
  qq: QQContext;
  scope: RunScope;
  /** Per-run official resource maps shared by fixed context and message tools. */
  resources?: MessageResources;
  /** Memory system; when provided, stable person/session edit tools are mounted. */
  memory?: Memory;
  /** People present in the frozen recent prompt window. */
  allowedPersonIds?: ReadonlySet<number>;
  /** Trigger seq used as provenance for memory writes. */
  triggerSeq?: number;
  /** Runtime-only guard. It must not change the provider-visible tool definitions. */
  executionGuard?: ToolExecutionGuard;
  onToolDenied?: (toolName: string, reason: string) => void;
  onMemoryChanged?: (count: number) => void;
  /** Group-selected knowledge base; when provided, search_knowledge is mounted. */
  knowledge?: KnowledgeToolOptions;
  /** DeepSeek-backed public web search; when provided, search_web is mounted. */
  webSearch?: WebSearchToolOptions;
  /** Vision model instance; when provided, describe_image tool (image understanding) is mounted. Not mounted if absent. */
  visionModel?: LanguageModel;
}

/**
 * Compute a tools dictionary for the current session on-the-fly:
 * - Sandbox / container switch / system info / history: always available
 * - Group chat: group info / member list / recall / send images/files
 * - Group chat + bot is admin/owner: group management (rename/kick/mute)
 * - Group chat + bot is admin/owner + session masters configured: obedience instruction injected into prompt
 * groupId/senderId are injected by each factory via closure; they don't appear in LLM schema.
 */
export function buildTools({
  qq,
  scope,
  resources,
  memory,
  allowedPersonIds,
  triggerSeq,
  executionGuard,
  onToolDenied,
  onMemoryChanged,
  knowledge,
  webSearch,
  visionModel,
}: BuildToolsOptions): ToolSet {
  const messageResources = resources ?? new MessageResources();
  const tools: ToolSet = {
    ...createSandboxTools(scope),
    ...createSwitchContainerTool(scope),
    ...createSystemTools(qq),
    ...createMessageTools(qq, messageResources),
    ...createSendTools(qq, scope),
    ...createDownloadFileTool(qq, scope, messageResources),
    ...(qq.botIsAdmin ? createGroupAdminTools(qq) : {}),
    ...(memory && triggerSeq !== undefined
      ? createMemoryTools(
          memory,
          qq,
          allowedPersonIds ?? new Set([qq.senderId]),
          triggerSeq,
          onMemoryChanged,
        )
      : {}),
    ...(knowledge ? createKnowledgeSearchTool(knowledge) : {}),
    ...(webSearch ? createWebSearchTool(webSearch) : {}),
    ...(visionModel
      ? createDescribeImageTool(messageResources, visionModel)
      : {}),
  };
  return executionGuard
    ? guardToolExecutions(tools, executionGuard, onToolDenied)
    : tools;
}

/** Wrap execute only; names, order, descriptions and schemas remain unchanged. */
export function guardToolExecutions(
  tools: ToolSet,
  guard: ToolExecutionGuard,
  onDenied?: (toolName: string, reason: string) => void,
): ToolSet {
  const guarded: ToolSet = {};
  for (const [name, definition] of Object.entries(tools)) {
    const executable = definition as typeof definition & {
      execute?: (...args: unknown[]) => unknown;
    };
    if (!executable.execute) {
      guarded[name] = definition;
      continue;
    }
    const execute = executable.execute;
    guarded[name] = {
      ...definition,
      execute: async (...args: unknown[]) => {
        const decision = guard(name);
        if (!decision.allowed) {
          const reason = decision.reason ?? "tool execution denied";
          onDenied?.(name, reason);
          return { ok: false, error: reason };
        }
        return execute(...args);
      },
    } as typeof definition;
  }
  return guarded;
}
