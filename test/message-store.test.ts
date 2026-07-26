import KyselyPlugin, { KyselyService } from "@fraqjs/plugin-kysely";
import MessageStorePlugin, {
  MessageStoreService,
} from "@fraqjs/plugin-message-store";
import type { milky } from "@fraqjs/fraq";
import type { MockContext } from "@fraqjs/plugin-mock";
import { createMockContext, inmsg, inseg } from "@fraqjs/plugin-mock";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OutgoingMessageStorePlugin } from "../src/message-store/outbox-plugin.js";
import { FRIEND_ID, GROUP_ID, MEMBER_ID, SELF_ID } from "./fixtures.js";

const contexts: MockContext[] = [];
const tempDirs: string[] = [];

function installStore(
  ctx: MockContext,
  sqliteUrl = ":memory:",
  outbox = false,
): void {
  ctx.install(KyselyPlugin, {
    sqliteUrl,
    autoVacuum: { enabled: false },
  });
  ctx.install(MessageStorePlugin, {
    listenRecall: true,
    autoFlush: { enabled: false, intervalMinutes: 60, maxAgeDays: 30 },
  });
  if (outbox) ctx.install(OutgoingMessageStorePlugin);
}

async function openStore(
  sqliteUrl = ":memory:",
  outbox = false,
): Promise<{ ctx: MockContext; store: MessageStoreService }> {
  const ctx = createMockContext({ selfId: SELF_ID });
  contexts.push(ctx);
  installStore(ctx, sqliteUrl, outbox);
  await ctx.start();
  return { ctx, store: ctx.resolve(MessageStoreService) };
}

async function expectStored(
  store: MessageStoreService,
  message: milky.IncomingMessage,
): Promise<void> {
  await vi.waitFor(async () => {
    expect(
      await store.getMessage({
        message_scene: message.message_scene,
        peer_id: message.peer_id,
        message_seq: message.message_seq,
      }),
    ).toEqual({ message });
  });
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map((ctx) => ctx.stop()));
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("official message store integration", () => {
  it("persists received friend and group messages locally", async () => {
    const { ctx, store } = await openStore();
    const friend = await ctx.mock.receiveFriend(
      { userId: FRIEND_ID },
      inmsg`friend message`,
    );
    const group = await ctx.mock.receiveGroup(
      { groupId: GROUP_ID, userId: MEMBER_ID },
      inmsg`group message`,
    );

    await expectStored(store, friend);
    await expectStored(store, group);
  });

  it("marks recalled messages unavailable to local lookups", async () => {
    const { ctx, store } = await openStore();
    const message = await ctx.mock.receiveFriend(
      { userId: FRIEND_ID },
      inmsg`recall me`,
    );
    await expectStored(store, message);

    await ctx.mock.emitEvent({
      event_type: "message_recall",
      time: message.time + 1,
      self_id: SELF_ID,
      data: {
        message_scene: "friend",
        peer_id: message.peer_id,
        message_seq: message.message_seq,
        sender_id: message.sender_id,
        operator_id: message.sender_id,
        display_suffix: "",
      },
    });

    await vi.waitFor(async () => {
      expect(
        await store.getMessage({
          message_scene: "friend",
          peer_id: message.peer_id,
          message_seq: message.message_seq,
        }),
      ).toBeUndefined();
    });
    const row = await ctx
      .resolve(KyselyService)
      .db.selectFrom("message_store_messages")
      .select(["recalled_at", "recall_json"])
      .executeTakeFirstOrThrow();
    expect(row.recalled_at).toBe(message.time + 1);
    expect(row.recall_json).not.toBeNull();
  });

  it("refreshes one rkey per appid when a local message is read", async () => {
    const { ctx, store } = await openStore();
    const message = await ctx.mock.receiveFriend({ userId: FRIEND_ID }, [
      inseg.image({
        resourceId: "image-one",
        tempUrl: "https://old.invalid/one?appid=42&rkey=expired",
      }),
      inseg.image({
        resourceId: "image-two",
        tempUrl: "https://old.invalid/two?appid=42&rkey=expired",
      }),
    ]);
    await expectStored(store, message);
    const refresh = vi.fn(() => ({
      url: "https://new.invalid/one?appid=42&rkey=fresh",
    }));
    ctx.hookApi("get_resource_temp_url", refresh);

    const result = await ctx.client.get_message({
      message_scene: "friend",
      peer_id: message.peer_id,
      message_seq: message.message_seq,
    });

    expect(refresh).toHaveBeenCalledOnce();
    expect(result.message.segments[0]).toMatchObject({
      data: { temp_url: "https://new.invalid/one?appid=42&rkey=fresh" },
    });
    expect(result.message.segments[1]).toMatchObject({
      data: { temp_url: "https://old.invalid/two?appid=42&rkey=fresh" },
    });
  });

  it("paginates local history in ascending order and enforces the 30-message cap", async () => {
    const { ctx, store } = await openStore();
    const messages = Array.from({ length: 32 }, (_, index) =>
      ctx.mock.inbox.group(
        {
          groupId: GROUP_ID,
          userId: MEMBER_ID,
          messageSeq: index + 1,
        },
        inmsg`message ${index + 1}`,
      ),
    );
    for (const message of messages) await store.storeReceived(SELF_ID, message);
    ctx.mock.apiCalls.length = 0;

    const first = await ctx.client.get_history_messages({
      message_scene: "group",
      peer_id: GROUP_ID,
      limit: 30,
    });
    expect(first.messages.map((message) => message.message_seq)).toEqual(
      Array.from({ length: 30 }, (_, index) => index + 3),
    );
    expect(first.next_message_seq).toBe(2);

    const second = await ctx.client.get_history_messages({
      message_scene: "group",
      peer_id: GROUP_ID,
      start_message_seq: first.next_message_seq,
      limit: 30,
    });
    expect(second.messages.map((message) => message.message_seq)).toEqual([
      1, 2,
    ]);
    expect(second.next_message_seq).toBeUndefined();
    expect(ctx.mock.apiCalls).toEqual([]);

    await expect(
      ctx.client.get_history_messages({
        message_scene: "group",
        peer_id: GROUP_ID,
        limit: 31,
      }),
    ).rejects.toThrow("limit must be less than or equal to 30");
  });

  it("persists canonical outgoing messages even without a self receive event", async () => {
    const ctx = createMockContext({ selfId: SELF_ID });
    contexts.push(ctx);
    installStore(ctx, ":memory:", true);
    const friend = ctx.mock.inbox.friend(
      {
        userId: FRIEND_ID,
        senderId: SELF_ID,
        peerId: FRIEND_ID,
        messageSeq: 71,
      },
      inmsg`bot friend reply`,
    );
    const group = ctx.mock.inbox.group(
      {
        groupId: GROUP_ID,
        userId: SELF_ID,
        senderId: SELF_ID,
        messageSeq: 72,
      },
      inmsg`bot group reply`,
    );
    const attempts = new Map<number, number>();
    ctx.hookApi("get_message", (params) => {
      const attempt = (attempts.get(params.message_seq) ?? 0) + 1;
      attempts.set(params.message_seq, attempt);
      if (attempt === 1) throw new Error("message not queryable yet");
      return { message: params.message_scene === "friend" ? friend : group };
    });
    ctx.hookApi("send_private_message", () => ({
      message_seq: friend.message_seq,
      time: friend.time,
    }));
    ctx.hookApi("send_group_message", () => ({
      message_seq: group.message_seq,
      time: group.time,
    }));
    await ctx.start();
    const store = ctx.resolve(MessageStoreService);

    await ctx.client.send_private_message({
      user_id: FRIEND_ID,
      message: [{ type: "text", data: { text: "bot friend reply" } }],
    });
    await ctx.client.send_group_message({
      group_id: GROUP_ID,
      message: [{ type: "text", data: { text: "bot group reply" } }],
    });

    await expectStored(store, friend);
    await expectStored(store, group);
    expect(attempts.get(friend.message_seq)).toBe(2);
    expect(attempts.get(group.message_seq)).toBe(2);
  });

  it("restores stored messages after a context restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tairitsu-message-store-"));
    tempDirs.push(dir);
    const databasePath = join(dir, "messages.sqlite");
    const first = await openStore(databasePath);
    const message = await first.ctx.mock.receiveGroup(
      { groupId: GROUP_ID, userId: MEMBER_ID },
      inmsg`survives restart`,
    );
    await expectStored(first.store, message);
    await first.ctx.stop();
    contexts.splice(contexts.indexOf(first.ctx), 1);

    const second = await openStore(databasePath);
    second.ctx.mock.apiCalls.length = 0;
    const restored = await second.ctx.client.get_message({
      message_scene: "group",
      peer_id: GROUP_ID,
      message_seq: message.message_seq,
    });

    expect(restored).toEqual({ message });
    expect(second.ctx.mock.apiCalls).toEqual([]);
  });
});
