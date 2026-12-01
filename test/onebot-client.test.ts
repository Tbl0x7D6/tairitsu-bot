import { describe, expect, it } from "vitest";
import { Context } from "@fraqjs/fraq";
import { OneBot11Client, asMilkyClient } from "../src/onebot/client.js";
import type { MilkyEvent } from "../src/onebot/inbound.js";
import type {
  OneBotTransport,
  TransportSubscription,
} from "../src/onebot/transport.js";

const SELF_ID = 10_001;
const GROUP_ID = 30_001;
const MEMBER_ID = 40_001;

type Params = Record<string, unknown>;

class FakeTransport implements OneBotTransport {
  readonly name = "fake-transport";
  readonly calls: { action: string; params: Params }[] = [];
  private readonly handlers: ((raw: unknown) => void | Promise<void>)[] = [];
  private settleClosed: () => void = () => {};
  stopped = false;
  responder: (action: string, params: Params) => unknown = () => ({});

  async call(action: string, params: Params = {}): Promise<unknown> {
    this.calls.push({ action, params });
    const result = this.responder(action, params);
    if (result instanceof Error) throw result;
    return result;
  }

  async start(
    onEvent: (raw: unknown) => void | Promise<void>,
  ): Promise<TransportSubscription> {
    this.handlers.push(onEvent);
    const closed = new Promise<void>((resolve) => {
      this.settleClosed = resolve;
    });
    return {
      closed,
      stop: () => {
        this.stopped = true;
        this.settleClosed();
      },
    };
  }

  async emit(raw: unknown): Promise<void> {
    for (const handler of this.handlers) await handler(raw);
  }
}

function createClient(transport: OneBotTransport) {
  return new OneBot11Client({
    wsUrl: "ws://127.0.0.1:3001/",
    accessToken: "secret",
    transport,
  });
}

function groupMessageEvent() {
  return {
    post_type: "message",
    time: 1_700_000_000,
    self_id: SELF_ID,
    message_type: "group",
    sub_type: "normal",
    message_id: 7,
    group_id: GROUP_ID,
    user_id: MEMBER_ID,
    sender: { user_id: MEMBER_ID, nickname: "群友", card: "群名片" },
    message: [{ type: "text", data: { text: "hello" } }],
  };
}

describe("OneBot v11 client on the node-napcat-ts transport", () => {
  it("maps endpoint names onto OneBot actions", async () => {
    const transport = new FakeTransport();
    transport.responder = (action) =>
      action === "get_login_info"
        ? { user_id: String(SELF_ID), nickname: "b" }
        : { message_id: 42 };
    const client = createClient(transport);

    await expect(client.callApi("get_login_info")).resolves.toEqual({
      uin: SELF_ID,
      nickname: "b",
    });
    await expect(
      client.callApi("send_group_message", {
        group_id: GROUP_ID,
        message: [{ type: "text", data: { text: "hi" } }],
      }),
    ).resolves.toMatchObject({ message_seq: 42 });

    expect(transport.calls.map((call) => call.action)).toEqual([
      "get_login_info",
      "send_group_msg",
    ]);
    expect(transport.calls[1]?.params).toMatchObject({
      group_id: GROUP_ID,
      message: [{ type: "text", data: { text: "hi" } }],
    });
  });

  it("propagates action failures and rejects unmapped endpoints", async () => {
    const transport = new FakeTransport();
    transport.responder = () =>
      new Error(
        "OneBot v11 action send_group_msg failed with retcode 1200: muted",
      );
    const client = createClient(transport);
    await expect(
      client.callApi("send_group_message", { group_id: GROUP_ID, message: [] }),
    ).rejects.toThrow(/retcode 1200: muted/);
    await expect(client.callApi("send_group_message_reaction")).rejects.toThrow(
      /未实现 endpoint/,
    );
  });

  it("converts transport events before handing them to the framework", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const events: MilkyEvent[] = [];
    const subscription = await client.start((event) => {
      events.push(event);
    });

    await transport.emit(groupMessageEvent());
    await transport.emit({
      post_type: "meta_event",
      meta_event_type: "heartbeat",
      time: 1,
      self_id: SELF_ID,
      interval: 5_000,
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event_type: "message_receive",
      data: { message_scene: "group", peer_id: GROUP_ID },
    });

    subscription.stop();
    expect(transport.stopped).toBe(true);
    await expect(subscription.closed).resolves.toBeUndefined();
  });

  it("wires a framework Context through the adapter", async () => {
    const transport = new FakeTransport();
    transport.responder = (action) =>
      action === "get_group_info"
        ? { group_id: GROUP_ID, group_name: "接入群" }
        : { message_id: 42 };
    const client = createClient(transport);
    const ctx: Context = Context.fromClient(asMilkyClient(client), {
      reconnect: { initialDelayMs: 10, maxDelayMs: 20 },
    });
    const received: unknown[] = [];
    ctx.on("message_receive", (event) => {
      received.push(event.data);
    });
    await ctx.start();

    await transport.emit(groupMessageEvent());

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      message_scene: "group",
      peer_id: GROUP_ID,
      group: { group_name: "接入群" },
      group_member: { card: "群名片" },
    });

    const sent = await ctx.client.send_group_message({
      group_id: GROUP_ID,
      message: [{ type: "text", data: { text: "reply" } }],
    });
    expect(sent).toMatchObject({ message_seq: 42 });
    await ctx.stop();
  });
});
