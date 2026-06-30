import type { FileMeta } from "./segments.js";

/** Handle category: identifies protocol-level long IDs that need short-handle replacement. */
export type HandleKind = "forward" | "file" | "image" | "record" | "video";

export interface HandleEntry {
  kind: HandleKind;
  /** Original protocol ID (forward_id / file_id / resource_id). */
  rawId: string;
  /** Only present for files (private-chat download needs file_hash); undefined for other kinds. */
  meta?: FileMeta;
}

/** Category → handle prefix (single letter, token-efficient, non-overlapping). */
const PREFIX: Record<HandleKind, string> = {
  forward: "f",
  file: "d",
  image: "i",
  record: "r",
  video: "v",
};

/**
 * Per-run handle registry: swaps long opaque protocol IDs (forward_id/file_id/resource_id,
 * often dozens to hundreds of chars) for short, regular local handles (f1/d2/i3),
 * enabling the model to reproduce them verbatim in tool parameters.
 *
 * - Context rendering calls {@link register} to write handles into cards; tools call {@link resolve}.
 * - Content-addressed de-duplication: same (kind, rawId) always maps to the same handle.
 *
 * Problem solved: LLMs struggle to reproduce long opaque strings verbatim; original IDs
 * get truncated/modified/mangled, causing tool call failures and full-turn retries.
 * Stable short identifiers (seq=int, container=12hex) don't enter the registry — they're
 * already short and regular; mention QQ numbers are identity anchors and must not be swapped.
 */
export class HandleRegistry {
  /** `${kind}:${rawId}` → handle, content-addressed de-duplication. */
  private readonly byRaw = new Map<string, string>();
  /** Handle → entry, used by tools for reverse lookup. */
  private readonly byHandle = new Map<string, HandleEntry>();
  private readonly counters: Record<HandleKind, number> = {
    forward: 0,
    file: 0,
    image: 0,
    record: 0,
    video: 0,
  };

  /**
   * Register a raw ID and return a local handle. Same (kind, rawId) returns the same handle.
   * Files carry meta (with private-chat file_hash); meta is ignored for other kinds.
   * Empty rawId is returned as-is (protocol may occasionally lack an ID).
   */
  register(kind: HandleKind, rawId: string, meta?: FileMeta): string {
    if (!rawId) return rawId;
    const key = `${kind}:${rawId}`;
    const existing = this.byRaw.get(key);
    if (existing) return existing;
    const n = ++this.counters[kind];
    const handle = `${PREFIX[kind]}${n}`;
    this.byRaw.set(key, handle);
    this.byHandle.set(handle, { kind, rawId, meta });
    return handle;
  }

  /** Resolve handle to get the original ID (and file meta). Returns undefined if not registered. */
  resolve(handle: string): HandleEntry | undefined {
    return this.byHandle.get(handle);
  }

  /** Check if a handle has been registered (used to distinguish "unknown" from "type mismatch" errors). */
  has(handle: string): boolean {
    return this.byHandle.has(handle);
  }
}
