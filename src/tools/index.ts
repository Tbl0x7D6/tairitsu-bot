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
import { HandleRegistry } from "../util/handle-registry.js";
import { createRecallMemoryTool } from "./memory.js";
import type { Memory } from "../memory/index.js";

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
  /** Per-run handle registry: register media/file/forward handles during fixed context rendering / tool message fetch,
   *  download_file / get_forwarded_messages resolve via the same instance. */
  handles?: HandleRegistry;
  /** Memory system; when provided, recall_memory tool is mounted. */
  memory?: Memory;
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
  handles,
  memory,
  visionModel,
}: BuildToolsOptions): ToolSet {
  // Per-run unified handle registry: register short handles during fixed context rendering, tools resolve to recover
  // raw protocol IDs. Must be the same instance shared between mergeMessages and all tools — otherwise handles won't match.
  const registry = handles ?? new HandleRegistry();
  return {
    ...createSandboxTools(scope),
    ...createSwitchContainerTool(scope),
    ...createSystemTools(qq),
    ...createMessageTools(qq, registry),
    ...createSendTools(qq, scope),
    ...createDownloadFileTool(qq, scope, registry),
    ...(qq.botIsAdmin ? createGroupAdminTools(qq) : {}),
    ...(memory ? createRecallMemoryTool(memory, qq) : {}),
    ...(visionModel ? createDescribeImageTool(qq, registry, visionModel) : {}),
  };
}
