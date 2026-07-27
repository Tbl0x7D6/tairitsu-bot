import { describe, expect, it, vi } from "vitest";
import type { ObsEvent, ObsRun, Snapshot } from "../api/contracts.js";
import {
  ObservabilityStore,
  type DashboardState,
  type DetailState,
} from "./store.js";
import type { SseEventSourceLike } from "./sse.js";

class FakeEventSource extends EventTarget implements SseEventSourceLike {
  close = vi.fn();

  send(type: string, data?: unknown) {
    this.dispatchEvent(
      type === "obs"
        ? new MessageEvent(type, { data: JSON.stringify(data) })
        : new Event(type),
    );
  }
}

describe("ObservabilityStore", () => {
  it("loads snapshot, tracks connection and deduplicates SSE events", async () => {
    const source = new FakeEventSource();
    const snapshot: Snapshot = {
      seq: 1,
      runs: [{ runId: "r", startedAt: 1, eventCount: 1 }],
    };
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(snapshot));
    const store = new ObservabilityStore({
      fetcher: fetcher as typeof fetch,
      eventSourceFactory: () => source,
    });
    let state: DashboardState | undefined;
    store.subscribe((next) => (state = next));

    await store.connect();
    source.send("open");
    expect(state?.connection).toBe("connected");

    source.send("error");
    expect(state?.connection).toBe("reconnecting");
    source.send("open");
    expect(state?.connection).toBe("connected");

    source.send("obs", runStart(1));
    expect(state?.runs[0]?.eventCount).toBe(1);
    source.send("obs", { ...runStart(2), input: "new" });
    expect(state?.runs[0]).toMatchObject({ eventCount: 2, input: "new" });
  });

  it("merges events received while detail fetch is pending", async () => {
    const source = new FakeEventSource();
    let resolveRun!: (response: Response) => void;
    const runResponse = new Promise<Response>(
      (resolve) => (resolveRun = resolve),
    );
    const fetcher = vi.fn((input: RequestInfo | URL) => {
      if (String(input) === "/api/snapshot") {
        return Promise.resolve(
          jsonResponse({
            seq: 1,
            runs: [{ runId: "r", startedAt: 1, eventCount: 1 }],
          }),
        );
      }
      return runResponse;
    });
    const store = new ObservabilityStore({
      fetcher: fetcher as typeof fetch,
      eventSourceFactory: () => source,
    });
    await store.connect();
    let detail: DetailState | undefined;
    store.subscribeDetail("r", (next) => (detail = next));
    source.send("obs", { ...runStart(2), input: "arrived live" });

    const historical: ObsRun = {
      runId: "r",
      startedAt: 1,
      events: [runStart(1)],
    };
    resolveRun(jsonResponse(historical));
    await vi.waitFor(() => expect(detail?.status).toBe("ready"));
    expect(
      detail?.status === "ready" && detail.run.events.map((event) => event.seq),
    ).toEqual([1, 2]);
    expect(detail?.status === "ready" && detail.run.input).toBe("arrived live");
  });

  it("removes summaries and loaded details after run.delete", async () => {
    const source = new FakeEventSource();
    const fetcher = vi.fn((input: RequestInfo | URL) =>
      Promise.resolve(
        jsonResponse(
          String(input) === "/api/snapshot"
            ? { seq: 1, runs: [{ runId: "r", startedAt: 1, eventCount: 1 }] }
            : { runId: "r", startedAt: 1, events: [runStart(1)] },
        ),
      ),
    );
    const store = new ObservabilityStore({
      fetcher: fetcher as typeof fetch,
      eventSourceFactory: () => source,
    });
    let state: DashboardState | undefined;
    let detail: DetailState | undefined;
    store.subscribe((next) => (state = next));
    await store.connect();
    store.subscribeDetail("r", (next) => (detail = next));
    await vi.waitFor(() => expect(detail?.status).toBe("ready"));
    source.send("obs", { runId: "r", ts: 3, seq: 3, type: "run.delete" });
    expect(state?.runs).toHaveLength(0);
    expect(detail).toMatchObject({ status: "error", error: "该运行已删除" });
  });
});

function runStart(seq: number): ObsEvent {
  return {
    runId: "r",
    ts: seq,
    seq,
    type: "run.start",
    scene: "group",
    peerId: 1,
    senderId: 2,
    userName: "Alice",
    input: "hello",
  };
}

function jsonResponse(value: unknown) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
