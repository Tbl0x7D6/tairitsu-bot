import type { ObsConfig } from "../config.js";
import type { ObsEvent, ObsEventInput, ObsRun } from "./events.js";
import { consoleSink } from "./console-sink.js";
import { ObsStore } from "./store.js";
import {
  JsonlLog,
  loadDir,
  replayEvents,
  purgeExpired,
  deleteLog,
} from "./persist.js";

type Sink = (e: ObsEvent) => void;

/** Callback to release underlying resources when a run is deleted (delete persisted files, etc.). */
type DeleteHandler = (runId: string) => void;

/** Periodic TTL cleanup interval (6 hours). */
/** Periodic TTL cleanup interval (6 hours). */
const PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * In-process event bus: emit injects `ts`/`seq` → store aggregates → multi-sink dispatch.
 * Business code just calls `obs.emit({...})`; `seq` starts from startup replay, monotonic across restarts.
 */
export class Obs {
  private seq = 0;
  private sinks: Sink[] = [];
  private readonly store: ObsStore;
  private deleteHandler: DeleteHandler | null = null;

  constructor(store = new ObsStore(), initialSeq = 0) {
    this.store = store;
    this.seq = initialSeq;
  }

  /** Inject delete callback (release persisted files, etc.). Called once during createObs assembly. */
  setDeleteHandler(fn: DeleteHandler): void {
    this.deleteHandler = fn;
  }

  emit(input: ObsEventInput): void {
    const e = { ...input, ts: Date.now(), seq: this.seq++ } as ObsEvent;
    this.store.record(e);
    for (const sink of this.sinks) {
      try {
        sink(e);
      } catch {
        /* sink failure doesn't affect main flow */
      }
    }
  }

  subscribe(sink: Sink): () => void {
    this.sinks.push(sink);
    return () => {
      const i = this.sinks.indexOf(sink);
      if (i !== -1) this.sinks.splice(i, 1);
    };
  }

  listRuns(): ObsRun[] {
    return this.store.listRuns();
  }

  getRun(runId: string): ObsRun | undefined {
    return this.store.getRun(runId);
  }

  /** Delete a run: in-memory + persisted file + broadcast run.delete (live frontend removal).
   * Returns whether it existed. */
  deleteRun(runId: string): boolean {
    const existed = this.store.has(runId);
    this.store.delete(runId);
    this.deleteHandler?.(runId);
    // Broadcast control event: emit assigns seq/ts, but store.record and JsonlLog both ignore it
    // (see implementations). Only live SSE clients receive it. After restart the deleted run's file
    // is gone, so loadDir naturally won't reconstruct it — no replay needed.
    this.emit({ type: "run.delete", runId });
    return existed;
  }

  /** SSE Last-Event-ID resume replay. */
  eventsSince(lastSeen: number): ObsEvent[] {
    return this.store.eventsSince(lastSeen);
  }
}

/**
 * Assemble Obs: create store → (if persist, replay + resume seq) → attach sinks → start periodic cleanup.
 * SSE/HTTP dashboard is mounted separately by obs/server.ts.
 */
export function createObs(config: ObsConfig): Obs {
  const store = new ObsStore();
  let initialSeq = 0;

  if (config.persist) {
    // Purge expired files first, then reload (avoids loading stale TTL-exceeded data into memory).
    const purged = purgeExpired(config.dataDir, config.ttlDays);
    if (purged > 0)
      console.log(`[tairitsu] obs: purged ${purged} expired logs on startup`);
    const events = loadDir(config.dataDir);
    const maxSeq = replayEvents(store, events);
    initialSeq = maxSeq + 1;
    if (events.length > 0)
      console.log(
        `[tairitsu] obs: replayed ${events.length} events / ${store.listRuns().length} runs, seq resumed at ${initialSeq}`,
      );
  }

  const obs = new Obs(store, initialSeq);
  if (config.console) obs.subscribe(consoleSink);
  if (config.persist) {
    const dir = config.dataDir;
    const log = new JsonlLog(dir);
    obs.subscribe((e) => log.append(e));
    // Delete also removes the on-disk file
    obs.setDeleteHandler((runId) => deleteLog(dir, runId));
    // Periodic cleanup: delete expired files + sync in-memory.
    const timer = setInterval(() => {
      const n = purgeExpired(config.dataDir, config.ttlDays);
      if (n > 0)
        console.log(`[tairitsu] obs: periodic purge removed ${n} expired logs`);
    }, PURGE_INTERVAL_MS);
    timer.unref?.();
  }
  return obs;
}
