export type SessionScene = "group" | "friend";
export type SessionKey = `${SessionScene}:${number}`;

/** Stable key for resources that must be isolated between group and friend sessions. */
export function sessionKey(scene: SessionScene, peerId: number): SessionKey {
  return `${scene}:${peerId}`;
}
