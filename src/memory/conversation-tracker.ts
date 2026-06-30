import type { ChatMessage } from "../preprocess/chat.js";
import type { ConversationConfig } from "../config.js";

/**
 * Buffer and trigger for passive group-chat observation.
 *
 * One pending queue per peer: accumulate messages; trigger observation when reaching
 * W chars or M messages; on failure, keep pending (don't discard); drop oldest when
 * exceeding maxBacklog.
 *
 * Concurrency: per-peer in-flight lock. New messages continue to accumulate while
 * processing; after processing, re-check with a while loop to drain all ready batches.
 *
 * Not persisted (like HistoryCache: lost on restart, rebuilt from zero).
 */
export class ConversationTracker {
  private pending = new Map<number, ChatMessage[]>();
  private processing = new Set<number>();

  constructor(
    private readonly config: ConversationConfig,
    private readonly onBatch: (
      peerId: number,
      batch: ChatMessage[],
    ) => Promise<boolean>,
  ) {}

  /** Called for each group message. Accumulates and triggers observation (async, never throws). */
  onMessage(peerId: number, msg: ChatMessage): void {
    if (!this.config.enabled) return;
    let q = this.pending.get(peerId);
    if (!q) {
      q = [];
      this.pending.set(peerId, q);
    }
    q.push(msg);
    // Max backlog guard: drop oldest when exceeding limit (prevents unbounded growth + oversized batches).
    while (q.length > this.config.maxBacklog) q.shift();

    if (this.processing.has(peerId)) return; // already processing, new messages wait for next drain
    void this.drain(peerId);
  }

  private isReady(peerId: number): boolean {
    const q = this.pending.get(peerId);
    if (!q || q.length === 0) return false;
    const chars = q.reduce((n, m) => n + m.content.length, 0);
    return (
      q.length >= this.config.maxMessages || chars >= this.config.charThreshold
    );
  }

  /** Loop-drain ready batches until no more are ready. On failure, put batch back and exit (don't retry same batch). */
  private async drain(peerId: number): Promise<void> {
    this.processing.add(peerId);
    try {
      while (this.isReady(peerId)) {
        const q = this.pending.get(peerId)!;
        const batch = q.splice(0, q.length); // drain all pending
        let ok = false;
        try {
          ok = await this.onBatch(peerId, batch);
        } catch {
          ok = false;
        }
        if (!ok) {
          // On failure, don't clear: put batch back at queue head, exit loop (next message triggers retry).
          this.pending.set(peerId, [...batch, ...q]);
          break;
        }
        // Success: pending was cleared (q is empty or contains new messages arrived during drain).
        // If new messages arrived during drain, they'll be processed on next isReady check.
      }
    } finally {
      this.processing.delete(peerId);
    }
  }
}
