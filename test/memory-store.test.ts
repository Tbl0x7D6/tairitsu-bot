import { KyselyService } from "@fraqjs/plugin-kysely";
import KyselyPlugin from "@fraqjs/plugin-kysely";
import type { MockContext } from "@fraqjs/plugin-mock";
import { createMockContext } from "@fraqjs/plugin-mock";
import { sql } from "kysely";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySchemaPlugin } from "../src/memory/plugin.js";
import { buildMemorySection } from "../src/memory/inject.js";
import { MemoryStore } from "../src/memory/store.js";
import { MemoryRevisionConflictError } from "../src/memory/types.js";
import { createFixedModel, createTestConfig } from "./fixtures.js";

const contexts: MockContext[] = [];

async function openStore(maxItemsPerPerson = 10) {
  const ctx = createMockContext();
  contexts.push(ctx);
  ctx.install(KyselyPlugin, {
    sqliteUrl: ":memory:",
    autoVacuum: { enabled: false },
  });
  ctx.install(MemorySchemaPlugin);
  await ctx.start();
  const service = ctx.resolve(KyselyService);
  const config = createTestConfig(createFixedModel()).memory;
  config.maxItemsPerPerson = maxItemsPerPerson;
  return { config, service, store: new MemoryStore(service.db, config) };
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map((ctx) => ctx.stop()));
});

describe("active memory item store", () => {
  it("rejects a stale dashboard replacement revision", async () => {
    const { store } = await openStore();
    await store.replaceOwner("person", "qq:42", [{ content: "old" }]);
    const loaded = await store.readOwner("person", "qq:42");
    const revision = Math.max(...loaded.map((item) => item.updatedAt));

    await store.patchOwner(
      "person",
      "qq:42",
      [{ op: "add", content: "background update" }],
      {
        sourceSessionKey: "group:100",
        sourceMessageSeq: 1,
        visibilitySessionKey: "group:100",
      },
    );

    await expect(
      store.replaceOwner(
        "person",
        "qq:42",
        [{ content: "stale overwrite" }],
        revision,
      ),
    ).rejects.toBeInstanceOf(MemoryRevisionConflictError);
    expect(
      (await store.readOwner("person", "qq:42")).map((item) => item.content),
    ).toContain("background update");
  });

  it("creates only the clean v2 memory item schema", async () => {
    const { service } = await openStore();
    expect(await service.schemas.getStatus("tairitsu_memory_v2")).toEqual([
      {
        name: "tairitsu_memory_v2",
        applied: ["001_active_memory_items"],
        pending: [],
      },
    ]);
    const tables = await sql<{ name: string }>`
      select name from sqlite_master
      where type = 'table' and name like 'memory_%'
      order by name
    `.execute(service.db);
    expect(tables.rows.map((row) => row.name)).toEqual(["memory_items"]);
    const indexes = await sql<{ name: string }>`
      select name from sqlite_master
      where type = 'index' and name like 'memory_items_%_idx'
      order by name
    `.execute(service.db);
    expect(indexes.rows.map((row) => row.name)).toEqual([
      "memory_items_owner_updated_idx",
      "memory_items_source_idx",
    ]);
  });

  it("patches independent items transactionally and suppresses exact duplicates", async () => {
    const { store } = await openStore();
    const context = {
      sourceSessionKey: "group:100",
      sourceMessageSeq: 7,
      visibilitySessionKey: "group:100",
    };
    const added = await store.patchOwner(
      "person",
      "qq:42",
      [
        { op: "add", content: "喜欢简单架构" },
        { op: "add", content: "喜欢简单架构" },
      ],
      context,
    );
    expect(added.changed).toBe(1);
    expect(added.items).toEqual([
      expect.objectContaining({
        id: expect.any(Number),
        content: "喜欢简单架构",
        sourceSessionKey: "group:100",
        sourceMessageSeq: 7,
        visibilitySessionKey: "group:100",
      }),
    ]);

    const id = added.items[0].id;
    const updated = await store.patchOwner(
      "person",
      "qq:42",
      [{ op: "update", id, content: "喜欢简单且可维护的架构" }],
      context,
    );
    expect(updated.items[0].content).toBe("喜欢简单且可维护的架构");
    const deleted = await store.patchOwner(
      "person",
      "qq:42",
      [{ op: "delete", id }],
      context,
    );
    expect(deleted.items).toEqual([]);
  });

  it("filters person items by visibility and groups owners for the dashboard", async () => {
    const { store } = await openStore();
    await store.patchOwner(
      "person",
      "qq:42",
      [{ op: "add", content: "group A only" }],
      {
        sourceSessionKey: "group:100",
        sourceMessageSeq: 1,
        visibilitySessionKey: "group:100",
      },
    );
    await store.replaceOwner("session", "group:100", [
      { content: "shared project", pinned: true },
    ]);

    const visible = await store.readPeople(["qq:42"], "group:100", 10);
    expect(visible.get("qq:42")?.map((item) => item.content)).toEqual([
      "group A only",
    ]);
    const hidden = await store.readPeople(["qq:42"], "group:200", 10);
    expect(hidden.get("qq:42")).toBeUndefined();
    expect(await store.listOwners()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ownerType: "person",
          ownerKey: "qq:42",
          personId: 42,
          itemCount: 1,
        }),
        expect.objectContaining({
          ownerType: "session",
          ownerKey: "group:100",
          peerId: 100,
          itemCount: 1,
        }),
      ]),
    );
  });

  it("does not return another session's person memory after a patch", async () => {
    const { store } = await openStore();
    await store.patchOwner(
      "person",
      "qq:42",
      [{ op: "add", content: "group B private" }],
      {
        sourceSessionKey: "group:200",
        sourceMessageSeq: 1,
        visibilitySessionKey: "group:200",
      },
    );

    const result = await store.patchOwner(
      "person",
      "qq:42",
      [{ op: "add", content: "group A private" }],
      {
        sourceSessionKey: "group:100",
        sourceMessageSeq: 2,
        visibilitySessionKey: "group:100",
      },
    );

    expect(result.items.map((item) => item.content)).toEqual([
      "group A private",
    ]);
    expect(await store.readOwner("person", "qq:42")).toHaveLength(2);
  });

  it("injects group memory before only the selected recent people", async () => {
    const { config, store } = await openStore();
    config.maxPeople = 1;
    await store.replaceOwner("session", "group:100", [
      { content: "group agreement" },
    ]);
    await store.replaceOwner("person", "qq:42", [
      { content: "Alice preference" },
    ]);
    await store.replaceOwner("person", "qq:99", [
      { content: "Bob preference" },
    ]);

    const result = await buildMemorySection({
      peerId: 100,
      scene: "group",
      people: [
        { senderId: 42, senderName: "Alice" },
        { senderId: 99, senderName: "Bob" },
      ],
      store,
      config,
    });

    expect(result?.people.map((person) => person.senderId)).toEqual([42]);
    expect(result?.section.indexOf("group agreement")).toBeLessThan(
      result?.section.indexOf("Alice preference") ?? -1,
    );
    expect(result?.section).not.toContain("Bob preference");
  });

  it("honors the total injection character budget by dropping person items first", async () => {
    const { config, store } = await openStore();
    config.maxInjectChars = 120;
    await store.replaceOwner("session", "group:100", [{ content: "session" }]);
    await store.replaceOwner("person", "qq:42", [
      { content: "person detail ".repeat(8) },
    ]);

    const result = await buildMemorySection({
      peerId: 100,
      scene: "group",
      people: [{ senderId: 42, senderName: "Alice" }],
      store,
      config,
    });

    expect(result?.section.length).toBeLessThanOrEqual(120);
    expect(result?.section).toContain("session");
    expect(result?.section).not.toContain("person detail");
  });

  it("rejects cross-owner and pinned mutations", async () => {
    const { store } = await openStore();
    await store.replaceOwner("person", "qq:42", [
      { content: "manual fact", pinned: true },
    ]);
    const [item] = await store.readOwner("person", "qq:42");
    const context = {
      sourceSessionKey: "group:100",
      sourceMessageSeq: 1,
      visibilitySessionKey: "group:100",
    };
    await expect(
      store.patchOwner(
        "person",
        "qq:99",
        [{ op: "delete", id: item.id }],
        context,
      ),
    ).rejects.toThrow("another owner");
    await expect(
      store.patchOwner(
        "person",
        "qq:42",
        [{ op: "update", id: item.id, content: "changed" }],
        context,
      ),
    ).rejects.toThrow("pinned");
  });

  it("pins manual edits and confines them to the visible session", async () => {
    const { store } = await openStore();
    const groupA = {
      sourceSessionKey: "group:100",
      sourceMessageSeq: 10,
      visibilitySessionKey: "group:100",
    };
    const added = await store.patchOwnerManually(
      "person",
      "qq:42",
      [{ op: "add", content: "用户确认的偏好" }],
      groupA,
    );
    expect(added.changed).toBe(1);
    expect(added.items[0]).toMatchObject({
      content: "用户确认的偏好",
      pinned: true,
      sourceSessionKey: "group:100",
      sourceMessageSeq: 10,
      visibilitySessionKey: "group:100",
    });

    const id = added.items[0].id;
    await expect(
      store.patchOwner(
        "person",
        "qq:42",
        [{ op: "update", id, content: "后台尝试覆盖" }],
        groupA,
      ),
    ).rejects.toThrow("pinned");

    const updated = await store.patchOwnerManually(
      "person",
      "qq:42",
      [{ op: "update", id, content: "用户再次确认的偏好" }],
      { ...groupA, sourceMessageSeq: 11 },
    );
    expect(updated.items[0]).toMatchObject({
      content: "用户再次确认的偏好",
      pinned: true,
      sourceMessageSeq: 11,
    });

    await expect(
      store.patchOwnerManually("person", "qq:42", [{ op: "delete", id }], {
        sourceSessionKey: "group:200",
        sourceMessageSeq: 12,
        visibilitySessionKey: "group:200",
      }),
    ).rejects.toThrow("another session");
    expect(await store.readOwner("person", "qq:42")).toHaveLength(1);
  });

  it("rolls back a patch that exceeds the configured owner limit", async () => {
    const { store } = await openStore(1);
    const context = {
      sourceSessionKey: "group:100",
      sourceMessageSeq: 1,
      visibilitySessionKey: "group:100",
    };
    await expect(
      store.patchOwner(
        "person",
        "qq:42",
        [
          { op: "add", content: "one" },
          { op: "add", content: "two" },
        ],
        context,
      ),
    ).rejects.toThrow("limit exceeded");
    expect(await store.readOwner("person", "qq:42")).toEqual([]);
  });
});
