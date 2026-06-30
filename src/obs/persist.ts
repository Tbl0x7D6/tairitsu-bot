import {
  mkdirSync,
  appendFileSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  existsSync,
} from "node:fs";
import type { ObsEvent } from "./events.js";
import type { ObsStore } from "./store.js";

/**
 * Persistence layer: one JSONL per run (`<dataDir>/<runId>.jsonl`).
 * - `JsonlLog`: append during runtime; errors are swallowed to avoid blocking the main flow.
 * - `loadDir`: startup replay, returns events sorted by ts ascending.
 * - `purgeExpired`: sole retention policy — deletes files with mtime exceeding TTL.
 */

export class JsonlLog {
  private ready = false;
  constructor(private readonly dir: string) {}

  append(e: ObsEvent): void {
    // run.delete is a control event; deleted run files are/have been unlinked, never re-created.
    if (e.type === "run.delete") return;
    if (!this.ready) {
      mkdirSync(this.dir, { recursive: true });
      this.ready = true;
    }
    try {
      appendFileSync(`${this.dir}/${e.runId}.jsonl`, JSON.stringify(e) + "\n");
    } catch {
      /* ignore */
    }
  }
}

/** Re-read all `*.jsonl` files from dataDir, return events sorted by ts ascending (bad lines skipped). */
export function loadDir(dir: string): ObsEvent[] {
  if (!existsSync(dir)) return [];
  const events: ObsEvent[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".jsonl")) continue;
    let text: string;
    try {
      text = readFileSync(`${dir}/${f}`, "utf-8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      const s = line.trim();
      if (!s) continue;
      try {
        const e = JSON.parse(s) as ObsEvent;
        if (e && typeof e.runId === "string" && typeof e.seq === "number")
          events.push(e);
        else console.warn(`[tairitsu] obs: skipping corrupt event line (${f})`);
      } catch {
        console.warn(`[tairitsu] obs: skipping unparseable line (${f})`);
      }
    }
  }
  events.sort((a, b) => a.ts - b.ts);
  return events;
}

/** Feed loadDir results into store; return max historical seq (for Bus to resume from; -1 = empty). */
export function replayEvents(store: ObsStore, events: ObsEvent[]): number {
  let max = -1;
  for (const e of events) {
    store.record(e);
    if (e.seq > max) max = e.seq;
  }
  return max;
}

/** Delete a run's persisted file (called during manual delete). Returns whether deletion succeeded. */
export function deleteLog(dir: string, runId: string): boolean {
  try {
    const file = `${dir}/${runId}.jsonl`;
    if (existsSync(file)) {
      unlinkSync(file);
      return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

/** Delete jsonl files with mtime older than now - ttlDays; return count deleted. */
export function purgeExpired(dir: string, ttlDays: number): number {
  if (!existsSync(dir) || ttlDays <= 0) return 0;
  const cutoff = Date.now() - ttlDays * 86_400_000;
  let n = 0;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".jsonl")) continue;
    try {
      const st = statSync(`${dir}/${f}`);
      if (st.mtimeMs < cutoff) {
        unlinkSync(`${dir}/${f}`);
        n += 1;
      }
    } catch {
      /* ignore */
    }
  }
  return n;
}
