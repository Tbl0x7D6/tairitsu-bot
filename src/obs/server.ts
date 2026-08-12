import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { extname, join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { definePlugin, type Disposable } from "@fraqjs/fraq";
import { HonoService } from "@fraqjs/plugin-hono";
import type { Context as HonoContext } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import { z } from "zod";
import type { Memory } from "../memory/index.js";
import {
  MemoryRevisionConflictError,
  type MemoryOwnerType,
} from "../memory/types.js";
import type { Obs } from "./bus.js";
import type { ObsEvent, ObsRun } from "./events.js";

const SSE_RETRY_MS = 2_000;
const SSE_HEARTBEAT_MS = 15_000;

const runIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/);
const bulkDeleteBody = z
  .object({ runIds: z.array(runIdSchema).max(5_000) })
  .strict();
const memoryItemsBody = z
  .object({
    items: z.array(
      z
        .object({
          id: z.number().int().positive().optional(),
          content: z.string().trim().min(1).max(500),
          pinned: z.boolean().optional(),
          visibilitySessionKey: z.string().min(1).max(64).optional(),
        })
        .strict(),
    ),
  })
  .strict();

export interface ObsHttpPluginOptions {
  obs: Obs;
  webDist?: string | null;
  authToken?: string | null;
  getMemory?: (() => Memory | undefined) | null;
  /** Test override; production uses a 15-second heartbeat. */
  heartbeatIntervalMs?: number;
}

/** Tracks open SSE streams so Fraq shutdown releases subscriptions and sockets before Hono stops. */
export class ObsHttpRuntime implements Disposable {
  private readonly streams = new Set<SSEStreamingApi>();

  constructor(
    readonly webAvailable: boolean,
    readonly authEnabled: boolean,
  ) {}

  get activeSseConnections(): number {
    return this.streams.size;
  }

  register(stream: SSEStreamingApi): () => void {
    this.streams.add(stream);
    return () => this.streams.delete(stream);
  }

  async dispose(): Promise<void> {
    const streams = [...this.streams];
    for (const stream of streams) stream.abort();
    await Promise.all(streams.map((stream) => stream.close()));
    this.streams.clear();
  }
}

export const ObsHttpPlugin = definePlugin({
  name: "tairitsu-obs-http",
  requires: [HonoService],
  provides: [ObsHttpRuntime],
  apply(ctx, options: ObsHttpPluginOptions) {
    const indexPath = options.webDist
      ? join(options.webDist, "index.html")
      : undefined;
    const runtime = new ObsHttpRuntime(
      Boolean(indexPath && existsSync(indexPath)),
      Boolean(options.authToken?.trim()),
    );
    ctx.provide(ObsHttpRuntime, runtime);
    registerRoutes(
      ctx.resolve(HonoService).app,
      runtime,
      options,
      (message, error) => ctx.logger.error(message, error),
    );
  },
  start(ctx) {
    const hono = ctx.resolve(HonoService);
    const runtime = ctx.resolve(ObsHttpRuntime);
    if (hono.port <= 0) return;
    const host = hono.host === "0.0.0.0" ? "localhost" : hono.host;
    const web = runtime.webAvailable ? "" : " (web not built)";
    const access = runtime.authEnabled
      ? " (authenticated)"
      : hono.host === "127.0.0.1" || hono.host === "::1"
        ? " (localhost only)"
        : "";
    console.log(
      `[tairitsu] obs dashboard: http://${host}:${hono.port}${web}${access}`,
    );
  },
});

function registerRoutes(
  app: HonoService["app"],
  runtime: ObsHttpRuntime,
  options: ObsHttpPluginOptions,
  logError: (message: string, error?: unknown) => void,
): void {
  const { obs } = options;
  const token = options.authToken?.trim();

  if (token) {
    app.use("*", async (c, next) => {
      if (!matchesAuthToken(c.req.header("Authorization"), token)) {
        c.header(
          "WWW-Authenticate",
          'Basic realm="tairitsu dashboard", charset="UTF-8"',
        );
        return c.json({ error: "unauthorized" }, 401);
      }
      return next();
    });
  }

  app.get("/api/snapshot", (c) => {
    const all = obs.listRuns();
    return c.json({ runs: all.map(summarize), seq: lastSeq(all) });
  });
  app.get("/api/runs", (c) => c.json(obs.listRuns().map(summarize)));
  app.get("/api/runs/:runId", (c) => {
    const run = obs.getRun(c.req.param("runId"));
    return run ? c.json(run) : c.json({ error: "not found" } as const, 404);
  });
  app.delete("/api/runs/:runId", (c) => {
    const parsed = runIdSchema.safeParse(c.req.param("runId"));
    if (!parsed.success)
      return c.json({ error: "invalid run id" } as const, 400);
    const runId = parsed.data;
    const deleted = obs.deleteRun(runId);
    return deleted
      ? c.json({ deleted, runId })
      : c.json({ deleted, runId }, 404);
  });
  app.delete("/api/runs", async (c) => {
    const parsed = await parseJson(c, bulkDeleteBody);
    if (!parsed.ok) return parsed.response;
    let deleted = 0;
    for (const runId of parsed.data.runIds)
      if (obs.deleteRun(runId)) deleted += 1;
    return c.json({ deleted, requested: parsed.data.runIds.length });
  });

  registerMemoryRoutes(app, options.getMemory ?? null);

  app.get("/events", (c) => {
    c.header("X-Accel-Buffering", "no");
    return streamSSE(
      c,
      async (stream) => {
        let replaying = true;
        const pending: ObsEvent[] = [];
        let writeChain = Promise.resolve();
        const enqueue = (event: ObsEvent) => {
          writeChain = writeChain.then(() => writeEvent(stream, event));
        };
        const unsubscribe = obs.subscribe((event) => {
          if (replaying) pending.push(event);
          else enqueue(event);
        });
        const unregister = runtime.register(stream);
        let heartbeat: NodeJS.Timeout | undefined;
        let resolveClosed!: () => void;
        const closed = new Promise<void>((resolve) => {
          resolveClosed = resolve;
        });
        let cleaned = false;
        const onRequestAbort = () => stream.abort();
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          if (heartbeat) clearInterval(heartbeat);
          c.req.raw.signal.removeEventListener("abort", onRequestAbort);
          unsubscribe();
          unregister();
          resolveClosed();
        };
        stream.onAbort(cleanup);
        c.req.raw.signal.addEventListener("abort", onRequestAbort, {
          once: true,
        });

        await stream.write(`retry: ${SSE_RETRY_MS}\n\n`);
        const lastSeen = parseLastEventId(c.req.header("Last-Event-ID"));
        const replay = obs.eventsSince(lastSeen);
        let replayHighWater = lastSeen;
        for (const event of replay) {
          await writeEvent(stream, event);
          replayHighWater = Math.max(replayHighWater, event.seq);
        }
        replaying = false;
        for (const event of pending)
          if (event.seq > replayHighWater) enqueue(event);

        const heartbeatInterval =
          options.heartbeatIntervalMs ?? SSE_HEARTBEAT_MS;
        heartbeat = setInterval(() => {
          writeChain = writeChain.then(() =>
            stream.write(": heartbeat\n\n").then(() => undefined),
          );
        }, heartbeatInterval);
        heartbeat.unref?.();

        if (c.req.raw.signal.aborted) stream.abort();
        await closed;
        await writeChain;
      },
      async (error, stream) => {
        logError("Observability SSE stream failed", error);
        stream.abort();
      },
    );
  });
  app.all("/events", (c) => c.json({ error: "method not allowed" }, 405));
  app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  const webRoot = runtime.webAvailable ? options.webDist : null;
  if (webRoot) {
    app.use("*", serveStatic({ root: webRoot }));
    const serveIndex = serveStatic({ root: webRoot, path: "index.html" });
    app.get("*", async (c, next) => {
      // Missing asset-like paths stay 404; only extensionless client routes use SPA fallback.
      if (extname(c.req.path)) return c.notFound();
      return (await serveIndex(c, next)) ?? c.notFound();
    });
  } else {
    app.get("/", (c) =>
      c.text(
        "tairitsu-bot: web not built (webDist unconfigured or missing). API: /api/snapshot /api/runs /api/runs/:id /events",
      ),
    );
  }

  app.notFound((c) => c.text("not found", 404));
  app.onError((error, c) => {
    logError("Observability HTTP request failed", error);
    return c.json({ error: "internal server error" }, 500);
  });
}

function registerMemoryRoutes(
  app: HonoService["app"],
  getMemory: (() => Memory | undefined) | null,
): void {
  const memory = (c: HonoContext): Memory | Response =>
    getMemory?.() ??
    c.json({ error: "memory system not enabled" } as const, 503);

  app.get("/api/memory/owners", async (c) => {
    const mem = memory(c);
    if (mem instanceof Response) return mem;
    const type = c.req.query("type");
    if (type !== undefined && type !== "person" && type !== "session")
      return c.json({ error: "invalid owner type" } as const, 400);
    return c.json(await mem.listOwners(type as MemoryOwnerType | undefined));
  });
  app.get("/api/memory/owners/:ownerType/:ownerKey", async (c) => {
    const mem = memory(c);
    if (mem instanceof Response) return mem;
    const owner = parseMemoryOwner(c);
    if (!owner) return c.json({ error: "invalid memory owner" } as const, 400);
    const items = await mem.readOwner(owner.ownerType, owner.ownerKey);
    const revision = memoryRevision(items);
    return items.length > 0
      ? c.json({ items, revision })
      : c.json({ error: "not found" } as const, 404);
  });
  app.put("/api/memory/owners/:ownerType/:ownerKey", async (c) => {
    const mem = memory(c);
    if (mem instanceof Response) return mem;
    const owner = parseMemoryOwner(c);
    if (!owner) return c.json({ error: "invalid memory owner" } as const, 400);
    const parsed = await parseJson(c, memoryItemsBody);
    if (!parsed.ok) return parsed.response;
    const revisionHeader = c.req.header("If-Match");
    const expectedRevision = Number(revisionHeader);
    if (
      revisionHeader === undefined ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0
    )
      return c.json(
        { error: "missing or invalid memory revision" } as const,
        428,
      );
    try {
      await mem.replaceOwner(
        owner.ownerType,
        owner.ownerKey,
        parsed.data.items,
        expectedRevision,
      );
      const items = await mem.readOwner(owner.ownerType, owner.ownerKey);
      return c.json({ ok: true, revision: memoryRevision(items) });
    } catch (error) {
      if (error instanceof MemoryRevisionConflictError)
        return c.json(
          { error: "memory owner changed; reload before saving" } as const,
          409,
        );
      throw error;
    }
  });
  app.delete("/api/memory/owners/:ownerType/:ownerKey", async (c) => {
    const mem = memory(c);
    if (mem instanceof Response) return mem;
    const owner = parseMemoryOwner(c);
    if (!owner) return c.json({ error: "invalid memory owner" } as const, 400);
    return c.json({
      deleted: await mem.deleteOwner(owner.ownerType, owner.ownerKey),
    });
  });
}

function memoryRevision(items: readonly { updatedAt: number }[]): number {
  return items.reduce((max, item) => Math.max(max, item.updatedAt), 0);
}

function parseMemoryOwner(c: HonoContext): {
  ownerType: MemoryOwnerType;
  ownerKey: string;
} | null {
  const ownerType = c.req.param("ownerType");
  const ownerKey = c.req.param("ownerKey");
  if (ownerType !== "person" && ownerType !== "session") return null;
  if (!ownerKey) return null;
  if (
    (ownerType === "person" && !/^qq:\d+$/.test(ownerKey)) ||
    (ownerType === "session" && !/^group:\d+$/.test(ownerKey))
  )
    return null;
  return { ownerType, ownerKey };
}

async function parseJson<T>(
  c: HonoContext,
  schema: z.ZodType<T>,
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  try {
    const parsed = schema.safeParse(await c.req.json());
    if (parsed.success) return { ok: true, data: parsed.data };
  } catch {
    // Return the same structured response for malformed JSON and invalid fields.
  }
  return {
    ok: false,
    response: c.json({ error: "invalid request body" }, 400),
  };
}

function summarize(run: ObsRun) {
  return {
    runId: run.runId,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    scene: run.scene,
    peerId: run.peerId,
    senderId: run.senderId,
    userName: run.userName,
    input: run.input,
    ok: run.ok,
    eventCount: run.events.length,
  };
}

function lastSeq(
  runs: readonly { events: readonly { seq: number }[] }[],
): number {
  let max = -1;
  for (const run of runs)
    for (const event of run.events) max = Math.max(max, event.seq);
  return max;
}

function parseLastEventId(value: string | undefined): number {
  const parsed = Number(value ?? -1);
  return Number.isFinite(parsed) ? parsed : -1;
}

function writeEvent(stream: SSEStreamingApi, event: ObsEvent): Promise<void> {
  return stream.writeSSE({
    id: String(event.seq),
    event: "obs",
    data: JSON.stringify(event),
  });
}

function matchesAuthToken(
  authorization: string | undefined,
  token: string,
): boolean {
  const actual = authorization ?? "";
  return [
    `Bearer ${token}`,
    `Basic ${Buffer.from(`dashboard:${token}`).toString("base64")}`,
  ].some((candidate) => {
    const expectedBytes = Buffer.from(candidate);
    const actualBytes = Buffer.from(actual);
    return (
      actualBytes.length === expectedBytes.length &&
      timingSafeEqual(actualBytes, expectedBytes)
    );
  });
}
