import { Context } from "@fraqjs/fraq";
import { describe, expect, it } from "vitest";
import { OneBot11Client, asMilkyClient } from "../src/onebot/client.js";
import type {
  OneBotTransport,
  TransportSubscription,
} from "../src/onebot/transport.js";
import { startBot } from "../src/bot.js";
import { Obs } from "../src/obs/index.js";
import { createFixedModel, createTestConfig, SELF_ID } from "./fixtures.js";

/** Transport that behaves like the real one: actions require a connected socket. */
class StrictTransport implements OneBotTransport {
  readonly name = "strict";
  started = false;
  readonly calls: string[] = [];
  private settleClosed: () => void = () => {};

  async start(): Promise<TransportSubscription> {
    this.started = true;
    const closed = new Promise<void>((resolve) => {
      this.settleClosed = resolve;
    });
    return { closed, stop: () => this.settleClosed() };
  }

  async call(
    action: string,
    _params: Record<string, unknown> = {},
  ): Promise<unknown> {
    if (!this.started)
      throw new Error(`OneBot v11 action ${action} 失败：WebSocket 尚未连接`);
    this.calls.push(action);
    if (action === "get_login_info")
      return { user_id: SELF_ID, nickname: "test-bot" };
    return {};
  }
}

/** Transport whose socket opens only when the test releases it. */
class SlowTransport implements OneBotTransport {
  readonly name = "slow";
  started = false;
  readonly calls: string[] = [];
  private release: () => void = () => {};
  private readonly connected = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  private settleClosed: () => void = () => {};

  async start(): Promise<TransportSubscription> {
    this.started = true;
    await this.connected;
    const closed = new Promise<void>((resolve) => {
      this.settleClosed = resolve;
    });
    return { closed, stop: () => this.settleClosed() };
  }

  async call(
    action: string,
    _params: Record<string, unknown> = {},
  ): Promise<unknown> {
    if (!this.started)
      throw new Error(`OneBot v11 action ${action} 失败：WebSocket 尚未连接`);
    await this.connected;
    this.calls.push(action);
    if (action === "get_login_info")
      return { user_id: SELF_ID, nickname: "test-bot" };
    return {};
  }

  open(): void {
    this.release();
  }
}

describe("OneBot v11 startup ordering", () => {
  it("connects the transport before calling get_login_info", async () => {
    const transport = new StrictTransport();
    const client = new OneBot11Client({
      wsUrl: "ws://127.0.0.1:1/",
      transport,
    });
    const ctx = Context.fromClient(asMilkyClient(client), {
      reconnect: { initialDelayMs: 10, maxDelayMs: 20 },
    });
    const config = createTestConfig(createFixedModel());
    try {
      const app = await startBot(ctx, config, new Obs());
      expect(transport.started).toBe(true);
      expect(transport.calls).toEqual(["get_login_info"]);
      expect(app.selfId).toBe(SELF_ID);
    } finally {
      await ctx.stop();
    }
  });

  it("waits for the socket instead of failing startup", async () => {
    const transport = new SlowTransport();
    const client = new OneBot11Client({
      wsUrl: "ws://127.0.0.1:1/",
      transport,
    });
    const ctx = Context.fromClient(asMilkyClient(client), {
      reconnect: { initialDelayMs: 10, maxDelayMs: 20 },
    });
    const config = createTestConfig(createFixedModel());
    try {
      // ctx.start() resolves before the event source is connected.
      const starting = startBot(ctx, config, new Obs());
      await new Promise((resolve) => setTimeout(resolve, 20));
      transport.open();
      const app = await starting;
      expect(app.selfId).toBe(SELF_ID);
      expect(transport.calls).toEqual(["get_login_info"]);
    } finally {
      await ctx.stop();
    }
  });

  it("learns selfId from events instead of blocking on login", async () => {
    const transport = new StrictTransport();
    const client = new OneBot11Client({
      wsUrl: "ws://127.0.0.1:1/",
      transport,
    });
    const ctx = Context.fromClient(asMilkyClient(client), {
      reconnect: { initialDelayMs: 10, maxDelayMs: 20 },
    });
    const config = createTestConfig(createFixedModel());
    try {
      const app = await startBot(ctx, config, new Obs());
      expect(app.selfId).toBe(SELF_ID);

      // A temporary-session event is dropped after the gate, so this only asserts
      // that the event's self_id is adopted without waiting for setup().
      app.selfId = 0;
      await app.handle({
        event_type: "message_receive",
        time: 1,
        self_id: 55_555,
        data: {
          message_scene: "temp",
          peer_id: 40_001,
          message_seq: 1,
          sender_id: 40_001,
          time: 1,
          segments: [],
        },
      } as never);
      expect(app.selfId).toBe(55_555);
    } finally {
      await ctx.stop();
    }
  });
});
