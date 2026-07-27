import type { ObsEvent, ObsRun, RunSummary } from "../api/contracts.js";
import { errorMessage } from "../api/http.js";
import { createObservabilityApi } from "../api/observability.js";
import { ResumableEventSource, type SseEventSourceLike } from "./sse.js";

export type ConnectionStatus =
  "idle" | "connecting" | "connected" | "reconnecting" | "error";

export interface DashboardState {
  runs: RunSummary[];
  connection: ConnectionStatus;
  error: string | null;
}

export type DetailState =
  | { status: "loading"; run: null; error: null }
  | { status: "ready"; run: ObsRun; error: null }
  | { status: "error"; run: null; error: string };

export interface ObservabilityDependencies {
  fetcher?: typeof fetch;
  eventSourceFactory?: (url: string, lastEventId: number) => SseEventSourceLike;
}

type StateListener = (state: DashboardState) => void;
type DetailListener = (state: DetailState) => void;

export class ObservabilityStore {
  private readonly fetcher: typeof fetch;
  private readonly eventSourceFactory: (
    url: string,
    lastEventId: number,
  ) => SseEventSourceLike;
  private readonly api: ReturnType<typeof createObservabilityApi>;
  private readonly summaries = new Map<string, RunSummary>();
  private readonly details = new Map<string, DetailState>();
  private readonly pendingBuffers = new Map<string, ObsEvent[]>();
  private readonly detailControllers = new Map<string, AbortController>();
  private readonly listeners = new Set<StateListener>();
  private readonly detailListeners = new Map<string, Set<DetailListener>>();
  private eventSource: SseEventSourceLike | null = null;
  private snapshotController: AbortController | null = null;
  private lastSeq = -1;
  private connection: ConnectionStatus = "idle";
  private error: string | null = null;

  constructor(dependencies: ObservabilityDependencies = {}) {
    this.fetcher = dependencies.fetcher ?? globalThis.fetch.bind(globalThis);
    this.eventSourceFactory =
      dependencies.eventSourceFactory ??
      ((url, lastEventId) =>
        new ResumableEventSource(url, this.fetcher, lastEventId));
    this.api = createObservabilityApi(this.fetcher);
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  subscribeDetail(runId: string, listener: DetailListener): () => void {
    let listeners = this.detailListeners.get(runId);
    if (!listeners) {
      listeners = new Set();
      this.detailListeners.set(runId, listeners);
    }
    listeners.add(listener);
    const cached = this.details.get(runId);
    if (cached) listener(cached);
    else void this.loadDetail(runId);
    return () => {
      listeners?.delete(listener);
      if (listeners?.size === 0) this.detailListeners.delete(runId);
    };
  }

  async connect(): Promise<void> {
    if (this.connection === "connecting" || this.eventSource) return;
    this.connection = "connecting";
    this.error = null;
    this.emit();
    this.snapshotController?.abort();
    const controller = new AbortController();
    this.snapshotController = controller;
    try {
      const snapshot = await this.api.snapshot(controller.signal);
      if (controller.signal.aborted) return;
      this.summaries.clear();
      for (const run of snapshot.runs) this.summaries.set(run.runId, run);
      this.lastSeq = snapshot.seq;
      this.emit();
      this.openEventSource();
    } catch (error) {
      if (controller.signal.aborted) return;
      this.connection = "error";
      this.error = errorMessage(error);
      this.emit();
    } finally {
      if (this.snapshotController === controller)
        this.snapshotController = null;
    }
  }

  retry(): Promise<void> {
    this.eventSource?.close();
    this.eventSource = null;
    return this.connect();
  }

  close(): void {
    this.snapshotController?.abort();
    this.snapshotController = null;
    this.eventSource?.close();
    this.eventSource = null;
    for (const controller of this.detailControllers.values())
      controller.abort();
    this.detailControllers.clear();
    this.pendingBuffers.clear();
    this.connection = "idle";
    this.emit();
  }

  async deleteRun(runId: string): Promise<boolean> {
    return (await this.api.deleteRun(runId)).deleted;
  }

  async deleteRuns(runIds: string[]): Promise<number> {
    return (await this.api.deleteRuns(runIds)).deleted;
  }

  private openEventSource(): void {
    const source = this.eventSourceFactory("/events", this.lastSeq);
    this.eventSource = source;
    source.addEventListener("open", () => {
      this.connection = "connected";
      this.error = null;
      this.emit();
    });
    source.addEventListener("error", () => {
      if (this.eventSource !== source) return;
      this.connection = "reconnecting";
      this.emit();
    });
    source.addEventListener("obs", (raw) => {
      try {
        const event = JSON.parse(
          (raw as MessageEvent<string>).data,
        ) as ObsEvent;
        if (isObsEvent(event)) this.onEvent(event);
      } catch {
        // A malformed event must not stop EventSource from delivering later events.
      }
    });
  }

  private async loadDetail(runId: string): Promise<void> {
    this.detailControllers.get(runId)?.abort();
    const controller = new AbortController();
    this.detailControllers.set(runId, controller);
    this.pendingBuffers.set(runId, []);
    this.setDetail(runId, { status: "loading", run: null, error: null });
    try {
      const run = await this.api.run(runId, controller.signal);
      if (controller.signal.aborted) return;
      const buffered = this.pendingBuffers.get(runId) ?? [];
      const merged = mergeRun(run, buffered);
      this.setDetail(runId, { status: "ready", run: merged, error: null });
    } catch (error) {
      if (controller.signal.aborted) return;
      this.setDetail(runId, {
        status: "error",
        run: null,
        error: errorMessage(error),
      });
    } finally {
      if (this.detailControllers.get(runId) === controller) {
        this.detailControllers.delete(runId);
        this.pendingBuffers.delete(runId);
      }
    }
  }

  private onEvent(event: ObsEvent): void {
    if (event.seq <= this.lastSeq) return;
    this.lastSeq = event.seq;

    if (event.type === "run.delete") {
      this.summaries.delete(event.runId);
      this.details.delete(event.runId);
      this.detailControllers.get(event.runId)?.abort();
      this.detailControllers.delete(event.runId);
      this.pendingBuffers.delete(event.runId);
      this.emitDetail(event.runId, {
        status: "error",
        run: null,
        error: "该运行已删除",
      });
      this.emit();
      return;
    }

    let summary = this.summaries.get(event.runId);
    if (!summary) {
      summary = { runId: event.runId, startedAt: event.ts, eventCount: 0 };
      this.summaries.set(event.runId, summary);
    }
    applySummary(summary, event);
    summary.eventCount += 1;

    this.pendingBuffers.get(event.runId)?.push(event);
    const detail = this.details.get(event.runId);
    if (detail?.status === "ready") {
      if (!detail.run.events.some((item) => item.seq === event.seq)) {
        detail.run.events.push(event);
        detail.run.events.sort((a, b) => a.seq - b.seq);
        applyAggregate(detail.run, event);
        this.emitDetail(event.runId, detail);
      }
    }
    this.emit();
  }

  private snapshot(): DashboardState {
    return {
      runs: [...this.summaries.values()].sort(
        (a, b) => b.startedAt - a.startedAt,
      ),
      connection: this.connection,
      error: this.error,
    };
  }

  private emit(): void {
    const state = this.snapshot();
    for (const listener of this.listeners) listener(state);
  }

  private setDetail(runId: string, state: DetailState): void {
    this.details.set(runId, state);
    this.emitDetail(runId, state);
  }

  private emitDetail(runId: string, state: DetailState): void {
    for (const listener of this.detailListeners.get(runId) ?? [])
      listener(state);
  }
}

function isObsEvent(value: unknown): value is ObsEvent {
  return Boolean(
    value &&
    typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string" &&
    "runId" in value &&
    typeof value.runId === "string" &&
    "seq" in value &&
    typeof value.seq === "number" &&
    "ts" in value &&
    typeof value.ts === "number",
  );
}

function mergeRun(run: ObsRun, buffered: ObsEvent[]): ObsRun {
  const events = new Map(run.events.map((event) => [event.seq, event]));
  for (const event of buffered) events.set(event.seq, event);
  const merged: ObsRun = {
    ...run,
    events: [...events.values()].sort((a, b) => a.seq - b.seq),
  };
  for (const event of merged.events) applyAggregate(merged, event);
  return merged;
}

function applySummary(summary: RunSummary, event: ObsEvent): void {
  if (event.type === "run.start") {
    Object.assign(summary, {
      scene: event.scene,
      peerId: event.peerId,
      senderId: event.senderId,
      userName: event.userName,
      input: event.input,
    });
  } else if (event.type === "run.finish") {
    summary.endedAt = event.ts;
    summary.ok = event.ok;
  } else if (event.type === "run.error") {
    summary.endedAt = event.ts;
    summary.ok = false;
  }
}

function applyAggregate(run: ObsRun, event: ObsEvent): void {
  if (event.type === "run.start") {
    Object.assign(run, {
      scene: event.scene,
      peerId: event.peerId,
      senderId: event.senderId,
      userName: event.userName,
      input: event.input,
      prompt: event.prompt,
    });
  } else if (event.type === "run.finish") {
    run.endedAt = event.ts;
    run.reply = event.reply;
    run.ok = event.ok;
  } else if (event.type === "run.error") {
    run.endedAt = event.ts;
    run.ok = false;
  }
}
