import type { ChatMessage } from "../preprocess/chat.js";
import { sessionKey, type SessionKey, type SessionScene } from "./key.js";

/**
 * Per-session (group/friend) rolling history cache.
 * - Capacity limit max, drops oldest when exceeded;
 * - get() returns a shallow copy to avoid races with writes during agent reads;
 * - primed flag tracks whether initial server-side warm-up has been done.
 */
export class HistoryCache {
  private buckets = new Map<SessionKey, ChatMessage[]>();
  private primed = new Set<SessionKey>();

  constructor(private readonly max: number) {}

  isPrimed(scene: SessionScene, peerId: number): boolean {
    return this.primed.has(sessionKey(scene, peerId));
  }

  markPrimed(scene: SessionScene, peerId: number): void {
    this.primed.add(sessionKey(scene, peerId));
  }

  /** Prime with server history (oldest → newest order). */
  prime(scene: SessionScene, peerId: number, messages: ChatMessage[]): void {
    const key = sessionKey(scene, peerId);
    this.buckets.set(key, messages.slice(-this.max));
    this.primed.add(key);
  }

  push(scene: SessionScene, peerId: number, msg: ChatMessage): void {
    const key = sessionKey(scene, peerId);
    const bucket = this.buckets.get(key) ?? [];
    bucket.push(msg);
    if (bucket.length > this.max) bucket.splice(0, bucket.length - this.max);
    this.buckets.set(key, bucket);
  }

  /** Return a shallow-copy snapshot. */
  get(scene: SessionScene, peerId: number): ChatMessage[] {
    return [...(this.buckets.get(sessionKey(scene, peerId)) ?? [])];
  }

  reset(scene?: SessionScene, peerId?: number): void {
    if (scene === undefined || peerId === undefined) {
      this.buckets.clear();
      this.primed.clear();
    } else {
      const key = sessionKey(scene, peerId);
      this.buckets.delete(key);
      this.primed.delete(key);
    }
  }
}
