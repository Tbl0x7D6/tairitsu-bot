import type { ObsEvent, ObsRun } from "./events.js";

/**
 * Per-runId aggregated event store: `runs` Map + `order` (insertion order, newest at tail).
 * Record responsibility separated from obs/bus.ts for reuse by persistence replay and SSE resume.
 *
 * Retention policy is not at this layer — just record and return; cleanup is handled by persist's TTL.
 */
export class ObsStore {
  private runs = new Map<string, ObsRun>();
  private order: string[] = [];
  private controlEvents: ObsEvent[] = [];

  record(e: ObsEvent): void {
    // Keep bounded deletion tombstones outside run aggregates so SSE resume can remove stale rows.
    if (e.type === "run.delete") {
      this.controlEvents.push(e);
      if (this.controlEvents.length > 10_000) this.controlEvents.shift();
      return;
    }
    let run = this.runs.get(e.runId);
    if (!run) {
      run = { runId: e.runId, startedAt: e.ts, events: [] };
      this.runs.set(e.runId, run);
      this.order.push(e.runId);
    }
    run.events.push(e);
    if (e.type === "run.start") {
      run.scene = e.scene;
      run.peerId = e.peerId;
      run.senderId = e.senderId;
      run.userName = e.userName;
      run.input = e.input;
      run.prompt = e.prompt;
    } else if (e.type === "run.finish") {
      run.endedAt = e.ts;
      run.reply = e.reply;
      run.ok = e.ok;
    } else if (e.type === "run.error") {
      run.endedAt = e.ts;
      run.ok = false;
    }
  }

  /** Delete by runId during persistence replay (sync memory after TTL cleanup). */
  delete(runId: string): void {
    if (this.runs.delete(runId)) {
      const i = this.order.indexOf(runId);
      if (i !== -1) this.order.splice(i, 1);
    }
  }

  /** Whether this run exists in memory. */
  has(runId: string): boolean {
    return this.runs.has(runId);
  }

  listRuns(): ObsRun[] {
    return this.order.map((id) => this.runs.get(id)!).filter(Boolean);
  }

  getRun(runId: string): ObsRun | undefined {
    return this.runs.get(runId);
  }

  /** SSE Last-Event-ID resume: return events with seq > lastSeen, in seq ascending order. */
  eventsSince(lastSeen: number): ObsEvent[] {
    const out: ObsEvent[] = [];
    for (const run of this.runs.values()) {
      for (const e of run.events) if (e.seq > lastSeen) out.push(e);
    }
    for (const e of this.controlEvents) if (e.seq > lastSeen) out.push(e);
    out.sort((a, b) => a.seq - b.seq);
    return out;
  }
}
