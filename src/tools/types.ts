import type { Context, MilkyClient } from "@fraqjs/fraq";

export type Scene = "group" | "friend";

/**
 * QQ tool runtime context. `groupId`/`senderId` etc. are injected into tools via closure (not in LLM schema,
 *  analogous to the old boundParams).
 */
export interface QQContext {
  /** Full Fraq context is needed by official plugin-ai XML rendering. */
  ctx: Context;
  client: MilkyClient;
  scene: Scene;
  selfId: number;
  /** Group chat = groupId, friend chat = other party's userId */
  peerId: number;
  senderId: number;
  groupId?: number;
  /** Whether the bot itself is an admin/owner in this group (gates whether group-management tools mount). Only ever true in a group scene. */
  botIsAdmin: boolean;
  /** Whether the triggering sender is configured as a master for this group. */
  senderIsMaster: boolean;
}
