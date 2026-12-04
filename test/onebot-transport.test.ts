import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { WebSocketTransport } from "../src/onebot/transport.js";

const SELF_ID = 10_001;

interface Frame {
  action: string;
  params: Record<string, unknown>;
  echo?: string;
}

interface Harness {
  transport: WebSocketTransport;
  received: Frame[];
  requests: { url: string; token: string | null }[];
  push(event: unknown): void;
  wsUrl: string;
}

const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function startServer(
  respond: (frame: Frame) => unknown | undefined,
): Promise<Harness> {
  const httpServer = createServer();
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const address = httpServer.address();
  if (address === null || typeof address === "string")
    throw new Error("failed to bind test server");

  const requests: Harness["requests"] = [];
  const server = new WebSocketServer({ server: httpServer });
  const received: Frame[] = [];
  let client: WebSocket | undefined;
  server.on("connection", (socket, request) => {
    client = socket;
    requests.push({
      url: request.url ?? "/",
      token: new URL(request.url ?? "/", "http://localhost").searchParams.get(
        "access_token",
      ),
    });
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      received.push(frame);
      const data = respond(frame);
      if (data === undefined) return;
      socket.send(
        JSON.stringify({
          status: "ok",
          retcode: 0,
          data,
          message: "",
          wording: "",
          echo: frame.echo,
        }),
      );
    });
  });

  const wsUrl = `ws://127.0.0.1:${address.port}/`;
  const transport = new WebSocketTransport({
    wsUrl,
    accessToken: "secret",
    timeoutMs: 300,
    connectTimeoutMs: 2_000,
  });

  cleanup.push(async () => {
    for (const connected of server.clients) connected.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  return {
    transport,
    received,
    requests,
    wsUrl,
    push: (event) => client?.send(JSON.stringify(event)),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("self-implemented OneBot v11 WebSocket transport", () => {
  it("connects with the access token and correlates actions by echo", async () => {
    const harness = await startServer((frame) =>
      frame.action === "get_login_info"
        ? { user_id: SELF_ID, nickname: "bot" }
        : { message_id: 1 },
    );
    const subscription = await harness.transport.start(() => {});

    await expect(harness.transport.call("get_login_info")).resolves.toEqual({
      user_id: SELF_ID,
      nickname: "bot",
    });
    expect(harness.received[0]).toMatchObject({
      action: "get_login_info",
      params: {},
    });
    expect(harness.received[0]?.echo).toBeTruthy();
    expect(harness.requests[0]?.token).toBe("secret");

    await subscription.stop();
    await expect(subscription.closed).resolves.toBeUndefined();
  });

  it("surfaces events unchanged", async () => {
    const harness = await startServer(() => undefined);
    const events: unknown[] = [];
    const subscription = await harness.transport.start((raw) => {
      events.push(raw);
    });

    harness.push({
      post_type: "message",
      time: 1_700_000_000,
      self_id: SELF_ID,
      message_type: "private",
      sub_type: "friend",
      message_id: 3,
      user_id: 20_001,
      sender: { user_id: 20_001, nickname: "好友" },
      message: "hi [CQ:face,id=14]",
    });
    await waitFor(() => events.length === 1);
    expect(events[0]).toMatchObject({
      post_type: "message",
      message_type: "private",
      message: "hi [CQ:face,id=14]",
    });

    await subscription.stop();
  });

  it("waits for the socket while start() is still connecting", async () => {
    const harness = await startServer((frame) =>
      frame.action === "get_login_info"
        ? { user_id: SELF_ID, nickname: "bot" }
        : {},
    );
    // ctx.start() does not await event sources, so actions must wait for the socket.
    const starting = harness.transport.start(() => {});
    const firstCall = harness.transport.call("get_login_info");
    const [, result] = await Promise.all([starting, firstCall]);
    expect(result).toEqual({ user_id: SELF_ID, nickname: "bot" });
    const subscription = await starting;
    await subscription.stop();
  });

  it("resolves actions issued from inside an event handler", async () => {
    const harness = await startServer((frame) =>
      frame.action === "get_login_info"
        ? { user_id: SELF_ID, nickname: "bot" }
        : {},
    );
    const seen: unknown[] = [];
    const subscription = await harness.transport.start(async (raw) => {
      seen.push(raw);
      // Mimics the inbound converter, which queries group/profile data while
      // converting an event; the response must not queue behind this handler.
      seen.push(await harness.transport.call("get_login_info"));
    });

    harness.push({
      post_type: "message",
      time: 1_700_000_000,
      self_id: SELF_ID,
      message_type: "private",
      sub_type: "friend",
      message_id: 5,
      user_id: 20_001,
      sender: { user_id: 20_001, nickname: "好友" },
      message: [{ type: "text", data: { text: "hi" } }],
    });

    await waitFor(() => seen.length === 2);
    expect(seen[1]).toEqual({ user_id: SELF_ID, nickname: "bot" });
    await subscription.stop();
  });

  it("maps failed envelopes onto errors", async () => {
    const harness = await startServer(() => undefined);
    const subscription = await harness.transport.start(() => {});

    // The server never answers: the per-call timeout rejects.
    await expect(
      harness.transport.call("send_group_msg", { group_id: 1, message: [] }),
    ).rejects.toThrow(/超时 \(300ms\)/);

    await subscription.stop();
  });

  it("rejects action envelopes with a failed status", async () => {
    const httpServer = createServer();
    httpServer.listen(0, "127.0.0.1");
    await once(httpServer, "listening");
    const address = httpServer.address();
    if (address === null || typeof address === "string")
      throw new Error("failed to bind test server");

    const server = new WebSocketServer({ server: httpServer });
    server.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as Frame;
        socket.send(
          JSON.stringify({
            status: "failed",
            retcode: 1200,
            data: null,
            message: "bot muted",
            wording: "",
            echo: frame.echo,
          }),
        );
      });
    });
    cleanup.push(async () => {
      for (const connected of server.clients) connected.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });

    const transport = new WebSocketTransport({
      wsUrl: `ws://127.0.0.1:${address.port}/`,
      timeoutMs: 500,
      connectTimeoutMs: 2_000,
    });
    const subscription = await transport.start(() => {});
    await expect(
      transport.call("send_group_msg", { group_id: 1, message: [] }),
    ).rejects.toThrow(/retcode 1200: bot muted/);
    await subscription.stop();
  });

  it("rejects actions before the socket is connected", async () => {
    const transport = new WebSocketTransport({
      wsUrl: "ws://127.0.0.1:1/",
      timeoutMs: 200,
      connectTimeoutMs: 200,
    });
    await expect(transport.call("get_login_info")).rejects.toThrow(
      /WebSocket 尚未连接/,
    );
  });

  it("rejects start when the implementation is unreachable", async () => {
    const httpServer = createServer();
    httpServer.listen(0, "127.0.0.1");
    await once(httpServer, "listening");
    const address = httpServer.address();
    if (address === null || typeof address === "string")
      throw new Error("failed to bind test server");
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));

    const transport = new WebSocketTransport({
      wsUrl: `ws://127.0.0.1:${address.port}/`,
      timeoutMs: 300,
      connectTimeoutMs: 1_500,
    });
    await expect(transport.start(() => {})).rejects.toThrow(
      /连接失败|连接超时|连接被关闭/,
    );
  });

  it("fails pending actions when the socket closes", async () => {
    const harness = await startServer(() => undefined);
    const subscription = await harness.transport.start(() => {});

    const pending = harness.transport.call("get_login_info");
    const expectation = expect(pending).rejects.toThrow(/已断开|连接已关闭/);
    await subscription.stop();
    await expectation;
  });
});
