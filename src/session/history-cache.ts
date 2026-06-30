import type { ChatMessage } from "../preprocess/chat.js";

/**
 * Per-session (group/friend) rolling history cache.
 * - Capacity limit max, drops oldest when exceeded;
 * - get() returns a shallow copy to avoid races with writes during agent reads;
 * - primed flag tracks whether initial server-side warm-up has been done.
 */
export class HistoryCache {
  private buckets = new Map<number, ChatMessage[]>();
  private primed = new Set<number>();

  constructor(private readonly max: number) {}

  isPrimed(peerId: number): boolean {
    return this.primed.has(peerId);
  }

  markPrimed(peerId: number): void {
    this.primed.add(peerId);
  }

  /** Prime with server history (oldest → newest order). */
  prime(peerId: number, messages: ChatMessage[]): void {
    this.buckets.set(peerId, messages.slice(-this.max));
    this.primed.add(peerId);
  }

  push(peerId: number, msg: ChatMessage): void {
    const bucket = this.buckets.get(peerId) ?? [];
    bucket.push(msg);
    if (bucket.length > this.max) bucket.splice(0, bucket.length - this.max);
    this.buckets.set(peerId, bucket);
  }

  /** Return a shallow-copy snapshot. */
  get(peerId: number): ChatMessage[] {
    return [...(this.buckets.get(peerId) ?? [])];
  }

  reset(peerId?: number): void {
    if (peerId === undefined) {
      this.buckets.clear();
      this.primed.clear();
    } else {
      this.buckets.delete(peerId);
      this.primed.delete(peerId);
    }
  }
}
