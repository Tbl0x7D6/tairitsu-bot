import {
  mkdirSync,
  chmodSync,
  appendFileSync,
  closeSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  unlinkSync,
  existsSync,
} from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ObsEvent } from "./events.js";
import type { ObsStore } from "./store.js";

const DEFAULT_REPLAY_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_REPLAY_MAX_EVENTS = 100_000;

export interface LoadDirOptions {
  maxBytes?: number;
  maxEvents?: number;
}

/**
 * Persistence layer: one JSONL per run (`<dataDir>/<runId>.jsonl`).
 * - `JsonlLog`: append during runtime; errors are swallowed to avoid blocking the main flow.
 * - `loadDir`: startup replay, returns events sorted by ts ascending.
 * - `purgeExpired`: sole retention policy — deletes files with mtime exceeding TTL.
 */

export class JsonlLog {
  private ready = false;
  private lastErrorAt = 0;
  constructor(private readonly dir: string) {}

  append(e: ObsEvent): void {
    // run.delete is a control event; deleted run files are/have been unlinked, never re-created.
    if (e.type === "run.delete") return;
    if (!this.ready) {
      try {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        // mkdir's mode does not change an existing directory.
        chmodSync(this.dir, 0o700);
        this.ready = true;
      } catch (error) {
        this.reportError(error);
        return;
      }
    }
    const file = resolveRunLogPath(this.dir, e.runId);
    if (!file) {
      this.reportError(new Error("invalid observability run id path"));
      return;
    }
    try {
      appendFileSync(file, JSON.stringify(e) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch (error) {
      this.reportError(error);
    }
  }

  /** Keep observability failures non-fatal, but surface them without flooding stderr. */
  private reportError(error: unknown): void {
    const now = Date.now();
    if (now - this.lastErrorAt < 60_000) return;
    this.lastErrorAt = now;
    console.error("[tairitsu] failed to persist observability event", error);
  }
}

/** Load the newest bounded slice of JSONL history, sorted by time (bad lines skipped). */
export function loadDir(dir: string, options: LoadDirOptions = {}): ObsEvent[] {
  if (!existsSync(dir)) return [];
  const maxBytes = options.maxBytes ?? DEFAULT_REPLAY_MAX_BYTES;
  const maxEvents = options.maxEvents ?? DEFAULT_REPLAY_MAX_EVENTS;
  if (maxBytes <= 0 || maxEvents <= 0) return [];
  const events: ObsEvent[] = [];
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => {
      try {
        const stat = statSync(`${dir}/${name}`);
        return [{ name, size: stat.size, mtimeMs: stat.mtimeMs }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  let remainingBytes = maxBytes;
  let truncated = false;

  outer: for (const file of files) {
    if (remainingBytes <= 0 || events.length >= maxEvents) {
      truncated = true;
      break;
    }
    const bytes = Math.min(file.size, remainingBytes);
    const partial = bytes < file.size;
    truncated ||= partial;
    let text: string;
    try {
      text = readTail(`${dir}/${file.name}`, bytes);
    } catch {
      continue;
    }
    remainingBytes -= bytes;
    const lines = text.split("\n");
    // A tail read may begin inside one JSON line; discard that incomplete prefix.
    if (partial) lines.shift();
    for (let index = lines.length - 1; index >= 0; index--) {
      if (events.length >= maxEvents) {
        truncated = true;
        break outer;
      }
      const line = lines[index];
      const s = line.trim();
      if (!s) continue;
      try {
        const e = JSON.parse(s) as ObsEvent;
        if (e && typeof e.runId === "string" && typeof e.seq === "number")
          events.push(e);
        else
          console.warn(
            `[tairitsu] obs: skipping corrupt event line (${file.name})`,
          );
      } catch {
        console.warn(
          `[tairitsu] obs: skipping unparseable line (${file.name})`,
        );
      }
    }
  }
  events.sort((a, b) => a.ts - b.ts);
  if (truncated)
    console.warn(
      `[tairitsu] obs: startup replay capped at ${maxBytes} bytes / ${maxEvents} events`,
    );
  return events;
}

function readTail(path: string, bytes: number): string {
  if (bytes <= 0) return "";
  const fd = openSync(path, "r");
  try {
    const size = statSync(path).size;
    const buffer = Buffer.allocUnsafe(bytes);
    let read = 0;
    while (read < bytes) {
      const count = readSync(
        fd,
        buffer,
        read,
        bytes - read,
        size - bytes + read,
      );
      if (count === 0) break;
      read += count;
    }
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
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
    const file = resolveRunLogPath(dir, runId);
    if (!file) return false;
    if (existsSync(file)) {
      unlinkSync(file);
      return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

/** Resolve one run log beneath dataDir. API validation is the first line of defense;
 * this containment check protects every persistence caller independently. */
function resolveRunLogPath(dir: string, runId: string): string | null {
  const root = resolve(dir);
  const file = resolve(root, `${runId}.jsonl`);
  const child = relative(root, file);
  if (!child || child === ".." || child.startsWith(`..${sep}`)) return null;
  return isAbsolute(child) ? null : file;
}

/** Delete jsonl files with mtime older than now - ttlDays; return deleted run IDs. */
export function purgeExpired(dir: string, ttlDays: number): string[] {
  if (!existsSync(dir) || ttlDays <= 0) return [];
  const cutoff = Date.now() - ttlDays * 86_400_000;
  const deleted: string[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".jsonl")) continue;
    try {
      const st = statSync(`${dir}/${f}`);
      if (st.mtimeMs < cutoff) {
        unlinkSync(`${dir}/${f}`);
        deleted.push(f.slice(0, -".jsonl".length));
      }
    } catch {
      /* ignore */
    }
  }
  return deleted;
}
