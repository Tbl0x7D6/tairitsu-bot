import type { MilkyClient } from "@fraqjs/fraq";

export type Scene = "group" | "friend";

/**
 * QQ tool runtime context. `groupId`/`senderId` etc. are injected into tools via closure (not in LLM schema,
 *  analogous to the old boundParams).
 */
export interface QQContext {
  client: MilkyClient;
  scene: Scene;
  selfId: number;
  /** Group chat = groupId, friend chat = other party's userId */
  peerId: number;
  senderId: number;
  groupId?: number;
  isAdmin: boolean;
}
