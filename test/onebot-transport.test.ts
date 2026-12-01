import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { NapCatTransport } from "../src/onebot/transport.js";

const SELF_ID = 10_001;

interface Harness {
  transport: NapCatTransport;
  server: WebSocketServer;
  httpServer: Server;
  received: {
    action: string;
    params: Record<string, unknown>;
    echo?: unknown;
  }[];
  push(event: unknown): void;
  wsUrl: string;
}

const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function startServer(
  respond: (action: string, params: Record<string, unknown>) => unknown,
): Promise<Harness> {
  const httpServer = createServer();
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const address = httpServer.address();
  if (address === null || typeof address === "string")
    throw new Error("failed to bind test server");

  const server = new WebSocketServer({ server: httpServer });
  const received: Harness["received"] = [];
  let client: WebSocket | undefined;
  server.on("connection", (socket) => {
    client = socket;
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as {
        action: string;
        params: Record<string, unknown>;
        echo?: unknown;
      };
      received.push(message);
      try {
        const data = respond(message.action, message.params);
        socket.send(
          JSON.stringify({
            status: "ok",
            retcode: 0,
            data,
            message: "",
            wording: "",
            echo: message.echo,
          }),
        );
      } catch (error) {
        socket.send(
          JSON.stringify({
            status: "failed",
            retcode: 1200,
            data: null,
            message: (error as Error).message,
            wording: "",
            echo: message.echo,
          }),
        );
      }
    });
  });
  const wsUrl = `ws://127.0.0.1:${address.port}/`;
  const transport = new NapCatTransport({
    wsUrl,
    accessToken: "secret",
    timeoutMs: 2_000,
    connectTimeoutMs: 3_000,
  });

  cleanup.push(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  return {
    transport,
    server,
    httpServer,
    received,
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

describe("node-napcat-ts transport", () => {
  it("connects with the access token, correlates actions and dispatches events", async () => {
    const harness = await startServer((action) =>
      action === "get_login_info"
        ? { user_id: SELF_ID, nickname: "bot" }
        : { message_id: 1 },
    );
    const events: unknown[] = [];
    const subscription = await harness.transport.start((raw) => {
      events.push(raw);
    });

    await expect(harness.transport.call("get_login_info")).resolves.toEqual({
      user_id: SELF_ID,
      nickname: "bot",
    });
    expect(harness.received[0]).toMatchObject({
      action: "get_login_info",
      params: {},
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
      message: [{ type: "text", data: { text: "hi" } }],
    });
    await waitFor(() => events.length === 1);
    expect(events[0]).toMatchObject({
      post_type: "message",
      message_type: "private",
    });

    await subscription.stop();
    await expect(subscription.closed).resolves.toBeUndefined();
  });

  it("maps failed action envelopes onto errors", async () => {
    const harness = await startServer(() => {
      throw new Error("bot muted");
    });
    const subscription = await harness.transport.start(() => {});
    await expect(
      harness.transport.call("send_group_msg", { group_id: 1, message: [] }),
    ).rejects.toThrow(/retcode 1200: bot muted/);
    await subscription.stop();
  });

  it("rejects start when the implementation is unreachable", async () => {
    const httpServer = createServer();
    httpServer.listen(0, "127.0.0.1");
    await once(httpServer, "listening");
    const address = httpServer.address();
    if (address === null || typeof address === "string")
      throw new Error("failed to bind test server");
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));

    const transport = new NapCatTransport({
      wsUrl: `ws://127.0.0.1:${address.port}/`,
      timeoutMs: 1_000,
      connectTimeoutMs: 2_000,
    });
    await expect(transport.start(() => {})).rejects.toThrow(
      /连接失败|连接超时|已关闭/,
    );
  });
});
