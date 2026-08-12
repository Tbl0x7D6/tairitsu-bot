import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MockContext } from "@fraqjs/plugin-mock";
import { createMockContext } from "@fraqjs/plugin-mock";
import { HonoPlugin, HonoService } from "@fraqjs/plugin-hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../src/config.js";
import type { Memory } from "../src/memory/index.js";
import { MemoryRevisionConflictError } from "../src/memory/types.js";
import { Obs, ObsHttpPlugin, ObsHttpRuntime } from "../src/obs/index.js";
import { createFixedModel, createTestConfig } from "./fixtures.js";

const contexts = new Set<MockContext>();
const tempDirs = new Set<string>();

afterEach(async () => {
  for (const ctx of [...contexts]) {
    await ctx.stop();
    contexts.delete(ctx);
  }
  for (const dir of [...tempDirs]) {
    await rm(dir, { recursive: true, force: true });
    tempDirs.delete(dir);
  }
  vi.restoreAllMocks();
});

describe.sequential("observability Hono plugin", () => {
  it("preserves run APIs and validates structured bulk deletion", async () => {
    const obs = new Obs();
    const deleteHandler = vi.fn();
    obs.setDeleteHandler(deleteHandler);
    emitRun(obs, "run-1", "first");
    emitRun(obs, "run-2", "second");
    const { app } = await startObsHttp({ obs });

    const snapshot = await jsonRequest(app, "/api/snapshot");
    expect(snapshot.status).toBe(200);
    expect(snapshot.body).toMatchObject({ seq: 3 });
    expect(snapshot.body.runs).toHaveLength(2);

    const runs = await jsonRequest(app, "/api/runs");
    expect(runs.body).toHaveLength(2);
    expect(runs.body[0]).toMatchObject({
      runId: "run-1",
      input: "first",
      ok: true,
      eventCount: 2,
    });

    const detail = await jsonRequest(app, "/api/runs/run-1");
    expect(detail.body).toMatchObject({ runId: "run-1", input: "first" });
    expect(detail.body.events).toHaveLength(2);
    expect((await app.request("/api/runs/missing")).status).toBe(404);

    const malformed = await app.request("/api/runs", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "invalid request body" });

    const unknownField = await app.request("/api/runs", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["run-1"], extra: true }),
    });
    expect(unknownField.status).toBe(400);

    const invalidBulkRunId = await app.request("/api/runs", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["../outside"] }),
    });
    expect(invalidBulkRunId.status).toBe(400);

    const invalidSingleRunId = await app.request("/api/runs/run.bad", {
      method: "DELETE",
    });
    expect(invalidSingleRunId.status).toBe(400);
    expect(await invalidSingleRunId.json()).toEqual({
      error: "invalid run id",
    });

    const bulk = await app.request("/api/runs", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["run-1", "missing"] }),
    });
    expect(await bulk.json()).toEqual({ deleted: 1, requested: 2 });

    const single = await app.request("/api/runs/run-2", { method: "DELETE" });
    expect(await single.json()).toEqual({ deleted: true, runId: "run-2" });
    expect(
      (await app.request("/api/runs/run-2", { method: "DELETE" })).status,
    ).toBe(404);
    expect(deleteHandler.mock.calls.map(([runId]) => runId)).toEqual([
      "run-1",
      "run-2",
    ]);
  });

  it("serves person and session item CRUD with typed owner routes", async () => {
    const items = [
      {
        id: 1,
        ownerType: "person",
        ownerKey: "qq:42",
        content: "likes tea",
        visibilitySessionKey: "*",
        pinned: true,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    ];
    const memory = {
      listOwners: vi.fn().mockResolvedValue([{ ownerKey: "qq:42" }]),
      readOwner: vi.fn().mockResolvedValue(items),
      replaceOwner: vi.fn().mockResolvedValue(undefined),
      deleteOwner: vi.fn().mockResolvedValue(true),
    } as unknown as Memory;
    const { app } = await startObsHttp({ obs: new Obs(), memory });

    expect(
      (await jsonRequest(app, "/api/memory/owners?type=person")).body,
    ).toEqual([{ ownerKey: "qq:42" }]);
    const encodedKey = encodeURIComponent("qq:42");
    expect(
      (await jsonRequest(app, `/api/memory/owners/person/${encodedKey}`)).body,
    ).toEqual({ items, revision: 1_700_000_000_000 });
    expect(memory.readOwner).toHaveBeenCalledWith("person", "qq:42");

    const replacement = [{ content: "likes tea", pinned: true }];
    const personPut = await putMemoryItems(
      app,
      `/api/memory/owners/person/${encodedKey}`,
      replacement,
      1_700_000_000_000,
    );
    expect(await personPut.json()).toEqual({
      ok: true,
      revision: 1_700_000_000_000,
    });
    expect(memory.replaceOwner).toHaveBeenCalledWith(
      "person",
      "qq:42",
      replacement,
      1_700_000_000_000,
    );
    expect(
      await (
        await app.request(`/api/memory/owners/person/${encodedKey}`, {
          method: "DELETE",
        })
      ).json(),
    ).toEqual({ deleted: true });
    expect(memory.deleteOwner).toHaveBeenCalledWith("person", "qq:42");

    expect(
      (await app.request("/api/memory/owners/session/not-a-group")).status,
    ).toBe(400);
    const invalidItems = await app.request(
      `/api/memory/owners/person/${encodedKey}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: [{ pinned: true }] }),
      },
    );
    expect(invalidItems.status).toBe(400);
  });

  it("rejects memory saves that omit or use a stale revision", async () => {
    const memory = {
      readOwner: vi
        .fn()
        .mockResolvedValue([{ updatedAt: 9, id: 1, content: "current" }]),
      replaceOwner: vi
        .fn()
        .mockRejectedValue(new MemoryRevisionConflictError()),
    } as unknown as Memory;
    const { app } = await startObsHttp({ obs: new Obs(), memory });
    const path = `/api/memory/owners/person/${encodeURIComponent("qq:42")}`;

    const missing = await app.request(path, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ content: "stale" }] }),
    });
    expect(missing.status).toBe(428);

    const stale = await putMemoryItems(app, path, [{ content: "stale" }], 8);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      error: "memory owner changed; reload before saving",
    });
  });

  it("returns 503 when the memory system is disabled", async () => {
    const { app } = await startObsHttp({ obs: new Obs() });
    const response = await app.request("/api/memory/owners");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "memory system not enabled",
    });
  });

  it("requires a timing-safe API or browser token when authentication is enabled", async () => {
    const { app, runtime } = await startObsHttp({
      obs: new Obs(),
      authToken: "dashboard-secret",
    });

    expect(runtime.authEnabled).toBe(true);
    const unauthorized = await app.request("/api/snapshot");
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("www-authenticate")).toContain("Basic");
    expect(
      (
        await app.request("/api/snapshot", {
          headers: { Authorization: "Bearer wrong" },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request("/api/snapshot", {
          headers: { Authorization: "Bearer dashboard-secret" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request("/api/snapshot", {
          headers: {
            Authorization: `Basic ${Buffer.from(
              "dashboard:dashboard-secret",
            ).toString("base64")}`,
          },
        })
      ).status,
    ).toBe(200);
  });

  it("rejects non-loopback configuration without an auth token", () => {
    const base = createTestConfig(createFixedModel());
    expect(() =>
      resolveConfig({
        ...base,
        obs: {
          ...base.obs,
          enabled: true,
          port: 9321,
          bind: "0.0.0.0",
          authToken: null,
        },
      }),
    ).toThrow("obs.authToken is required");
    expect(
      resolveConfig({
        ...base,
        obs: {
          ...base.obs,
          enabled: true,
          port: 9321,
          bind: "0.0.0.0",
          authToken: "secret",
        },
      }).obs.authToken,
    ).toBe("secret");
  });

  it("serves built assets, keeps SPA fallback, and blocks traversal", async () => {
    const webRoot = await makeTempDir("tairitsu-web-");
    const outsideSecret = join(webRoot, "..", `secret-${Date.now()}.txt`);
    await writeFile(join(webRoot, "index.html"), "<main>dashboard</main>");
    await writeFile(join(webRoot, "app.js"), "globalThis.dashboard = true;");
    await writeFile(outsideSecret, "must-not-leak");
    const { app, runtime } = await startObsHttp({ obs: new Obs(), webRoot });

    expect(runtime.webAvailable).toBe(true);
    expect(await (await app.request("/app.js")).text()).toContain("dashboard");
    expect(
      await (await app.request("/runs/%E6%B5%8B%E8%AF%95")).text(),
    ).toContain("<main>dashboard</main>");
    expect((await app.request("/missing.js")).status).toBe(404);

    const traversal = await app.request(
      `/%2e%2e/${encodeURIComponent(outsideSecret.split("/").at(-1)!)}`,
    );
    expect(traversal.status).toBe(404);
    expect(await traversal.text()).not.toContain("must-not-leak");
    await rm(outsideSecret, { force: true });
  });

  it("replays SSE from Last-Event-ID, streams live events, and cleans disconnects", async () => {
    const obs = new Obs();
    emitRun(obs, "run-sse", "stream");
    const { app, runtime } = await startObsHttp({
      obs,
      heartbeatIntervalMs: 15,
    });
    const controller = new AbortController();
    const response = await app.request("/events", {
      headers: { "Last-Event-ID": "0" },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const reader = response.body!.getReader();

    const replay = await readUntil(reader, (text) => text.includes("id: 1"));
    expect(replay).toContain("retry: 2000");
    expect(replay).not.toContain("id: 0");

    obs.emit({ type: "llm.text", runId: "run-sse", step: 1, delta: "live" });
    expect(await readUntil(reader, (text) => text.includes("id: 2"))).toContain(
      '"delta":"live"',
    );
    expect(
      await readUntil(reader, (text) => text.includes(": heartbeat")),
    ).toContain(": heartbeat");

    controller.abort();
    await waitFor(() => runtime.activeSseConnections === 0);
    expect(runtime.activeSseConnections).toBe(0);
  });

  it("ctx.stop closes SSE first, then the official HTTP and WebSocket service", async () => {
    let address: AddressInfo | undefined;
    const originalListen = HonoService.prototype.listen;
    const listenSpy = vi
      .spyOn(HonoService.prototype, "listen")
      .mockImplementation(async function (this: HonoService) {
        address = await originalListen.call(this);
        return address;
      });
    const disposeSpy = vi.spyOn(HonoService.prototype, "dispose");
    const started = await startObsHttp({ obs: new Obs() });
    expect(listenSpy).toHaveBeenCalledOnce();
    expect(address).toBeDefined();
    const url = `http://127.0.0.1:${address!.port}`;
    expect((await fetch(`${url}/api/snapshot`)).status).toBe(200);

    const sse = await fetch(`${url}/events`);
    const reader = sse.body!.getReader();
    await readUntil(reader, (text) => text.includes("retry: 2000"));
    expect(started.runtime.activeSseConnections).toBe(1);

    await started.ctx.stop();
    contexts.delete(started.ctx);
    expect(started.runtime.activeSseConnections).toBe(0);
    expect(disposeSpy).toHaveBeenCalledOnce();
    await expect(fetch(`${url}/api/snapshot`)).rejects.toThrow();
  });
});

type HonoApp = HonoService["app"];

async function startObsHttp(options: {
  obs: Obs;
  memory?: Memory;
  webRoot?: string;
  authToken?: string;
  heartbeatIntervalMs?: number;
}): Promise<{
  ctx: MockContext;
  app: HonoApp;
  runtime: ObsHttpRuntime;
}> {
  const ctx = createMockContext();
  contexts.add(ctx);
  ctx.install(HonoPlugin, { host: "127.0.0.1", port: 0 });
  ctx.install(ObsHttpPlugin, {
    obs: options.obs,
    webDist: options.webRoot,
    authToken: options.authToken,
    getMemory: options.memory ? () => options.memory : undefined,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
  });
  await ctx.start();
  return {
    ctx,
    app: ctx.resolve(HonoService).app,
    runtime: ctx.resolve(ObsHttpRuntime),
  };
}

function emitRun(obs: Obs, runId: string, input: string): void {
  obs.emit({
    type: "run.start",
    runId,
    scene: "friend",
    peerId: 20_001,
    senderId: 20_001,
    userName: "tester",
    input,
  });
  obs.emit({ type: "run.finish", runId, ok: true, durationMs: 25 });
}

async function jsonRequest(
  app: HonoApp,
  path: string,
): Promise<{
  status: number;
  body: any;
}> {
  const response = await app.request(path);
  return { status: response.status, body: await response.json() };
}

async function putMemoryItems(
  app: HonoApp,
  path: string,
  items: { content: string; pinned?: boolean }[],
  revision = 0,
): Promise<Response> {
  return await app.request(path, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "If-Match": String(revision),
    },
    body: JSON.stringify({ items }),
  });
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
  timeoutMs = 1_000,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (!predicate(text)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out reading stream: ${text}`);
    const chunk = await withTimeout(reader.read(), remaining);
    if (chunk.done) throw new Error(`Stream ended before match: ${text}`);
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text;
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline)
      throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out")), timeoutMs);
    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
