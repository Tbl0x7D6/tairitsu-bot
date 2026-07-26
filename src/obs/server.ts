import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import type { Obs } from "./bus.js";
import type { ObsRun } from "./events.js";
import type { Memory } from "../memory/index.js";
import type { MemoryFact } from "../memory/types.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

/** Lightweight summary for list view: no events, avoids loading hundreds of complete event streams at once. */
function summarize(r: ObsRun) {
  return {
    runId: r.runId,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    scene: r.scene,
    peerId: r.peerId,
    senderId: r.senderId,
    userName: r.userName,
    input: r.input,
    ok: r.ok,
    eventCount: r.events.length,
  };
}

/**
 * Dependency-free observability dashboard: node:http + SSE push.
 * - GET /                 → frontend SPA (webDist), plain text fallback if missing
 * - GET /api/snapshot      → full historical runs (with complete events) + current seq
 * - GET /api/runs         → recent run list (summary)
 * - GET /api/runs/:id     → all events for a specific run
 * - GET /events           → SSE real-time event stream (supports Last-Event-ID resume)
 */
export function startObsServer(
  obs: Obs,
  port: number,
  webDist: string | null = null,
  bind: string = "127.0.0.1",
  /** Memory system accessor. May not exist at startup (bootObs comes before Memory), so deferred via getter.
   *  When empty, /api/memory/* returns 503. */
  getMemory: (() => Memory | undefined) | null = null,
): Server {
  const clients = new Set<ServerResponse>();
  const distExists = webDist ? existsSync(webDist) : false;

  const unsub = obs.subscribe((e) => broadcast(e.seq, e));

  function broadcast(seq: number, e: unknown) {
    const payload = `id: ${seq}\nevent: obs\ndata: ${JSON.stringify(e)}\n\n`;
    for (const res of clients) {
      try {
        res.write(payload);
      } catch {
        clients.delete(res);
      }
    }
  }

  const server = createServer((req, res) => {
    const url = (req.url ?? "/").split("?")[0];
    if (url === "/events") return handleSSE(req, res);
    if (url === "/api/snapshot") return handleSnapshot(res);
    if (url === "/api/runs" && req.method === "DELETE")
      return handleBulkDelete(req, res);
    if (url === "/api/runs") return handleRuns(res);
    const m = url.match(/^\/api\/runs\/(.+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (req.method === "DELETE") return handleDelete(id, res);
      return handleRun(id, res);
    }
    // Memory management (manual editing). Paths contain "/api/memory", separate from /api/runs.
    if (url.startsWith("/api/memory")) {
      void handleMemoryRoute(req, res, url, getMemory).catch((error) => {
        if (res.headersSent) return res.end();
        res.writeHead(500, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      });
      return;
    }
    if (url === "/" || url === "/index.html") return handleIndex(res);
    // Static assets
    if (distExists && webDist) return handleStatic(url, webDist, res);
    res.writeHead(404);
    res.end("not found");
  });

  function handleSSE(req: IncomingMessage, res: ServerResponse) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 2000\n\n");
    // Last-Event-ID resume: replay buffered events with seq > lastSeen.
    const lastSeen = Number(req.headers["last-event-id"] ?? -1);
    for (const e of obs.eventsSince(lastSeen)) {
      res.write(`id: ${e.seq}\nevent: obs\ndata: ${JSON.stringify(e)}\n\n`);
    }
    clients.add(res);
    req.on("close", () => clients.delete(res));
  }

  function handleSnapshot(res: ServerResponse) {
    // Return summaries only (no events): for list rendering; details fetched on demand via /api/runs/:id.
    // Otherwise hundreds of runs × full event streams could reach hundreds of MB.
    const all = obs.listRuns();
    const runs = all.map(summarize);
    const seq = lastSeq(all);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ runs, seq }));
  }

  function handleRuns(res: ServerResponse) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(obs.listRuns().map(summarize)));
  }

  function handleRun(runId: string, res: ServerResponse) {
    const run = obs.getRun(runId);
    res.writeHead(run ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(run ?? { error: "not found" }));
  }

  function handleDelete(runId: string, res: ServerResponse) {
    const existed = obs.deleteRun(runId);
    res.writeHead(existed ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify({ deleted: existed, runId }));
  }

  async function handleBulkDelete(req: IncomingMessage, res: ServerResponse) {
    // body: {"runIds":["id1","id2",...]}; delete one by one, return success count.
    let body = "";
    for await (const chunk of req) body += chunk;
    let runIds: string[] = [];
    try {
      const parsed = JSON.parse(body || "{}");
      if (Array.isArray(parsed?.runIds))
        runIds = parsed.runIds.filter(
          (x: unknown): x is string => typeof x === "string",
        );
    } catch {
      /* malformed */
    }
    let n = 0;
    for (const id of runIds) if (obs.deleteRun(id)) n += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ deleted: n, requested: runIds.length }));
  }

  function handleIndex(res: ServerResponse) {
    if (distExists && webDist)
      return serveFile(join(webDist, "index.html"), res);
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end(
      "tairitsu-bot: web not built (webDist unconfigured or missing). API: /api/snapshot /api/runs /api/runs/:id /events",
    );
  }

  function handleStatic(url: string, root: string, res: ServerResponse) {
    // Prevent traversal: after normalization, path must still be under root.
    const rel = normalize(decodeURIComponent(url));
    const safe = rel.startsWith("/") ? rel.slice(1) : rel;
    const file = join(root, safe);
    if (!file.startsWith(root)) {
      res.writeHead(403);
      return res.end("forbidden");
    }
    serveFile(file, res, () => serveFile(join(root, "index.html"), res));
  }

  function serveFile(file: string, res: ServerResponse, fallback?: () => void) {
    if (!existsSync(file) || !statSync(file).isFile()) {
      if (fallback) return fallback();
      res.writeHead(404);
      return res.end("not found");
    }
    res.writeHead(200, {
      "content-type": MIME[extname(file)] ?? "application/octet-stream",
    });
    res.end(readFileSync(file));
  }

  // Memory management routes (manual reflection editing).
  // Endpoints map 1:1 to Memory facade methods; shared by HTTP and future QQ commands.
  //   GET    /api/memory/reflections            list person reflection entries (summary)
  //   GET    /api/memory/reflections/:key       read full facts
  //   PUT    /api/memory/reflections/:key       replace facts (body {facts:[{text,ts}]})
  //   DELETE /api/memory/reflections/:key       delete
  //   GET    /api/memory/groups                 list group reflection entries
  //   GET    /api/memory/groups/:peerId         read group facts
  //   PUT    /api/memory/groups/:peerId         replace facts
  //   DELETE /api/memory/groups/:peerId         delete
  async function handleMemoryRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: string,
    getMemory: (() => Memory | undefined) | null,
  ) {
    const mem = getMemory?.();
    if (!mem) {
      res.writeHead(503, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "memory system not enabled" }));
    }
    // Person reflections
    const refList = url === "/api/memory/reflections";
    const refOne = url.match(/^\/api\/memory\/reflections\/(.+)$/);
    if (refList && req.method === "GET") {
      return json(res, await mem.listReflections());
    }
    if (refOne) {
      const key = decodeURIComponent(refOne[1]);
      if (req.method === "GET") {
        const data = await mem.getReflection(key);
        if (!data) return notFound(res);
        return json(res, data);
      }
      if (req.method === "DELETE") {
        return json(res, { deleted: await mem.deleteReflection(key) });
      }
      if (req.method === "PUT")
        return putFacts(req, res, (facts) => mem.updateReflection(key, facts));
    }
    // Group reflections
    const groupList = url === "/api/memory/groups";
    const groupOne = url.match(/^\/api\/memory\/groups\/(.+)$/);
    if (groupList && req.method === "GET") {
      return json(res, await mem.listGroupReflections());
    }
    if (groupOne) {
      const peerId = Number(decodeURIComponent(groupOne[1]));
      if (!Number.isFinite(peerId)) return badRequest(res, "invalid peerId");
      if (req.method === "GET") {
        const data = await mem.getGroupReflection(peerId);
        if (!data) return notFound(res);
        return json(res, data);
      }
      if (req.method === "DELETE") {
        return json(res, {
          deleted: await mem.deleteGroupReflection(peerId),
        });
      }
      if (req.method === "PUT")
        return putFacts(req, res, (facts) =>
          mem.updateGroupReflection(peerId, facts),
        );
    }
    notFound(res);
  }

  /** Parse PUT body {facts:[{text,ts}]}; cb returns success status. */
  async function putFacts(
    req: IncomingMessage,
    res: ServerResponse,
    cb: (facts: MemoryFact[]) => Promise<boolean>,
  ) {
    let body = "";
    for await (const chunk of req) body += chunk;
    let facts: unknown;
    try {
      facts = JSON.parse(body || "{}").facts;
    } catch {
      return badRequest(res, "JSON parse failed");
    }
    if (
      !Array.isArray(facts) ||
      !facts.every(
        (x) => x && typeof x.text === "string" && typeof x.ts === "number",
      )
    )
      return badRequest(res, "facts must be an array of {text, ts}");
    const ok = await cb(facts as MemoryFact[]);
    res.writeHead(ok ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok }));
  }

  function json(res: ServerResponse, data: unknown) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  }
  function notFound(res: ServerResponse) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  }
  function badRequest(res: ServerResponse, msg: string) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: msg }));
  }

  server.on("close", unsub);
  server.listen(port, bind, () => {
    const host = bind === "0.0.0.0" ? "localhost" : bind;
    const noWeb = distExists ? "" : " (web not built)";
    const localOnly =
      bind === "127.0.0.1"
        ? " (localhost only)"
        : " (WARNING: no auth, exposed)";
    console.log(
      `[tairitsu] obs dashboard: http://${host}:${port}${noWeb}${localOnly}`,
    );
  });
  return server;
}

function lastSeq(runs: { events: { seq: number }[] }[]): number {
  let max = -1;
  for (const r of runs) for (const e of r.events) if (e.seq > max) max = e.seq;
  return max;
}
