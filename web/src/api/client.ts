import type { ObsEvent, ObsRun, RunSummary, Snapshot } from "../types.js";

/**
 * 三层数据流：
 * 1. 摘要层（summaries）：打开页面一次性载入所有 run 的摘要（不含 events），
 *    列表渲染只用这层——避免一次拉数百 MB 的完整事件流。
 * 2. 详情层（details）：点开某个 trace 才 GET /api/runs/:id 拉完整 run，
 *    按 runId 缓存；实时增量事件会追加进已缓存的 detail。
 * 3. SSE 增量：snapshot 播种摘要后，/events 推增量事件——更新摘要字段
 *    （run.start 新增、run.finish 收尾、普通事件 +1 eventCount），
 *    并把事件追加进已加载的 detail（若有）。
 */
export class DashboardClient {
  private summaries = new Map<string, RunSummary>();
  private details = new Map<string, ObsRun>();
  private lastSeq = -1;
  private listeners = new Set<(s: DashboardState) => void>();
  private detailListeners = new Map<
    string,
    Set<(run: ObsRun | null) => void>
  >();
  private es: EventSource | null = null;

  async connect(): Promise<void> {
    const res = await fetch("/api/snapshot");
    const snap = (await res.json()) as Snapshot;
    this.summaries.clear();
    for (const r of snap.runs) this.summaries.set(r.runId, r);
    this.lastSeq = snap.seq;
    this.emit();

    this.es = new EventSource("/events");
    this.es.addEventListener("obs", (ev) => {
      try {
        this.onEvent(JSON.parse((ev as MessageEvent).data) as ObsEvent);
      } catch {
        /* ignore malformed */
      }
    });
    this.es.onerror = () => {
      /* EventSource 自动重连，无需处理 */
    };
  }

  close(): void {
    this.es?.close();
    this.es = null;
  }

  /** 订阅摘要层状态（列表用）。 */
  subscribe(fn: (s: DashboardState) => void): () => void {
    this.listeners.add(fn);
    fn(this.snapshot());
    return () => this.listeners.delete(fn);
  }

  /** 订阅某个 run 的详情（中栏 RunNav / 右栏 RunPanel 用）。拉取按需、增量实时推送。 */
  subscribeDetail(runId: string, fn: (run: ObsRun | null) => void): () => void {
    let set = this.detailListeners.get(runId);
    if (!set) {
      set = new Set();
      this.detailListeners.set(runId, set);
    }
    set.add(fn);
    // 立即触发：已缓存则给缓存，否则发起拉取（拉到后再触发）。
    const cached = this.details.get(runId) ?? null;
    if (cached) fn(cached);
    else this.fetchDetail(runId);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.detailListeners.delete(runId);
    };
  }

  /** 删除单个 run（内存 + 落盘 + 列表移除）。 */
  async deleteRun(runId: string): Promise<void> {
    await fetch(`/api/runs/${runId}`, { method: "DELETE" });
    // 后端会广播 run.delete 事件，onEvent 会清理本地状态；这里无需重复。
  }

  /** 批量删除。 */
  async deleteRuns(runIds: string[]): Promise<number> {
    const res = await fetch("/api/runs", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runIds }),
    });
    const data = (await res.json()) as { deleted: number };
    // run.delete 事件会逐个到达并清理本地状态。
    return data.deleted;
  }

  private async fetchDetail(runId: string): Promise<void> {
    try {
      const res = await fetch(`/api/runs/${runId}`);
      if (!res.ok) {
        this.emitDetail(runId, null);
        return;
      }
      const run = (await res.json()) as ObsRun | { error: string };
      if ("error" in run) {
        this.emitDetail(runId, null);
        return;
      }
      this.details.set(runId, run);
      this.emitDetail(runId, run);
    } catch {
      this.emitDetail(runId, null);
    }
  }

  private onEvent(e: ObsEvent): void {
    if (e.seq <= this.lastSeq) return; // 去重（snapshot 与续传边界）
    this.lastSeq = e.seq;

    // run.delete：从摘要与详情缓存移除，通知详情订阅者消失。
    if (e.type === "run.delete") {
      this.summaries.delete(e.runId);
      if (this.details.delete(e.runId)) this.emitDetail(e.runId, null);
      this.emit();
      return;
    }

    // 摘要层：维护 run 是否存在 + 头部字段 + eventCount。
    let sum = this.summaries.get(e.runId);
    if (!sum) {
      sum = { runId: e.runId, startedAt: e.ts, eventCount: 0 };
      this.summaries.set(e.runId, sum);
    }
    applySummary(sum, e);
    sum.eventCount += 1;

    // 详情层：若该 run 已加载，把事件追加进 detail 并通知订阅者。
    const detail = this.details.get(e.runId);
    if (detail) {
      detail.events.push(e);
      applyAggregate(detail, e);
      this.emitDetail(e.runId, detail);
    }

    this.emit();
  }

  private snapshot(): DashboardState {
    const runs = [...this.summaries.values()].sort(
      (a, b) => b.startedAt - a.startedAt,
    );
    return { runs, lastSeq: this.lastSeq };
  }

  private emit(): void {
    const s = this.snapshot();
    for (const fn of this.listeners) fn(s);
  }

  private emitDetail(runId: string, run: ObsRun | null): void {
    const set = this.detailListeners.get(runId);
    if (set) for (const fn of set) fn(run);
  }
}

export interface DashboardState {
  runs: RunSummary[];
  lastSeq: number;
}

/** 摘要层聚合：只更新列表展示需要的头部字段。 */
function applySummary(sum: RunSummary, e: ObsEvent): void {
  switch (e.type) {
    case "run.start":
      sum.scene = e.scene;
      sum.peerId = e.peerId;
      sum.senderId = e.senderId;
      sum.userName = e.userName;
      sum.input = e.input;
      break;
    case "run.finish":
      sum.endedAt = e.ts;
      sum.ok = e.ok;
      break;
    case "run.error":
      sum.endedAt = e.ts;
      sum.ok = false;
      break;
    default:
      break;
  }
}

/** 详情层聚合（与后端 store.record 同构）：摊到 run 头上便于详情渲染。 */
function applyAggregate(run: ObsRun, e: ObsEvent): void {
  switch (e.type) {
    case "run.start":
      run.scene = e.scene;
      run.peerId = e.peerId;
      run.senderId = e.senderId;
      run.userName = e.userName;
      run.input = e.input;
      run.prompt = e.prompt;
      break;
    case "run.finish":
      run.endedAt = e.ts;
      run.reply = e.reply;
      run.ok = e.ok;
      break;
    case "run.error":
      run.endedAt = e.ts;
      run.ok = false;
      break;
    default:
      break;
  }
}
