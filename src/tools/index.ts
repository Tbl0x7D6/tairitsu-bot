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
import { createRecallMemoryTool } from "./memory.js";
import type { Memory } from "../memory/index.js";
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
  /** Memory system; when provided, recall_memory tool is mounted. */
  memory?: Memory;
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
  knowledge,
  webSearch,
  visionModel,
}: BuildToolsOptions): ToolSet {
  const messageResources = resources ?? new MessageResources();
  return {
    ...createSandboxTools(scope),
    ...createSwitchContainerTool(scope),
    ...createSystemTools(qq),
    ...createMessageTools(qq, messageResources),
    ...createSendTools(qq, scope),
    ...createDownloadFileTool(qq, scope, messageResources),
    ...(qq.botIsAdmin ? createGroupAdminTools(qq) : {}),
    ...(memory ? createRecallMemoryTool(memory, qq) : {}),
    ...(knowledge ? createKnowledgeSearchTool(knowledge) : {}),
    ...(webSearch ? createWebSearchTool(webSearch) : {}),
    ...(visionModel
      ? createDescribeImageTool(messageResources, visionModel)
      : {}),
  };
}
