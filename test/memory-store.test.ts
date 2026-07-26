import { KyselyService } from "@fraqjs/plugin-kysely";
import KyselyPlugin from "@fraqjs/plugin-kysely";
import type { MockContext } from "@fraqjs/plugin-mock";
import { createMockContext } from "@fraqjs/plugin-mock";
import { sql } from "kysely";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySchemaPlugin } from "../src/memory/plugin.js";
import { MemoryStore } from "../src/memory/store.js";
import type {
  MemoryObservation,
  MemoryReflection,
} from "../src/memory/types.js";
import { createFixedModel, createTestConfig } from "./fixtures.js";

const contexts: MockContext[] = [];

async function openStore(scopeMode: "per_session" | "global" = "per_session") {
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
  config.scopeMode = scopeMode;
  return {
    ctx,
    service,
    store: new MemoryStore(service.db, config),
  };
}

function observation(
  peerId: number,
  seq: number,
  overrides: Partial<MemoryObservation> = {},
): MemoryObservation {
  return {
    runId: `run-${peerId}-${seq}`,
    peerId,
    seq,
    senderId: 42,
    senderName: "sender",
    scene: "group",
    ts: 1_700_000_000_000 + seq,
    summary: `summary ${seq}`,
    reflected: false,
    transcript: [{ k: "input", text: `input ${seq}` }],
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map((ctx) => ctx.stop()));
});

describe("memory schema and SQL access", () => {
  it("applies the append-only schema migration and required indexes", async () => {
    const { service } = await openStore();

    expect(await service.schemas.getStatus("tairitsu_memory")).toEqual([
      {
        name: "tairitsu_memory",
        applied: ["001_initial", "002_remove_legacy_import_state"],
        pending: [],
      },
    ]);
    const indexes = await sql<{ name: string }>`
      select name from sqlite_master
      where type = 'index' and name like 'memory_%_idx'
      order by name
    `.execute(service.db);
    expect(indexes.rows.map((row) => row.name)).toEqual([
      "memory_conversation_peer_reflected_ts_idx",
      "memory_group_updated_idx",
      "memory_interaction_peer_ts_idx",
      "memory_interaction_sender_scope_idx",
      "memory_person_sender_scope_idx",
      "memory_person_updated_idx",
    ]);
    const removedTables = await sql<{ name: string }>`
      select name from sqlite_master
      where type = 'table' and name = 'memory_legacy_imports'
    `.execute(service.db);
    expect(removedTables.rows).toEqual([]);
  });

  it("upserts stable keys and performs scoped, ordered SQL queries", async () => {
    const { store } = await openStore();
    await Promise.all([
      store.writeObservation(observation(100, 1)),
      store.writeObservation(observation(100, 2)),
      store.writeObservation(observation(200, 3)),
    ]);
    await store.writeObservation(
      observation(100, 2, { summary: "updated summary" }),
    );

    expect(await store.unreflected(42, 100, 10)).toEqual([
      expect.objectContaining({ seq: 2, summary: "updated summary" }),
      expect.objectContaining({ seq: 1 }),
    ]);
    expect(await store.allInScope(42, 100)).toEqual([
      expect.objectContaining({ seq: 1 }),
      expect.objectContaining({ seq: 2 }),
    ]);
    expect(await store.allInScope(42, 200)).toEqual([
      expect.objectContaining({ seq: 3 }),
    ]);
  });

  it("commits reflection replacement and consumed flags atomically under concurrent writes", async () => {
    const { store } = await openStore();
    await store.writeObservation(observation(100, 1));
    await store.writeObservation(observation(100, 2));
    const reflection: MemoryReflection = {
      senderId: 42,
      updatedAt: 1_700_000_100_000,
      facts: [{ text: "likes databases", ts: 1_700_000_000_001 }],
      basedOn: ["100:1", "100:2"],
      version: 1,
    };

    await Promise.all([
      store.writeReflectionAndMark(reflection, 100, [
        { peerId: 100, seq: 1 },
        { peerId: 100, seq: 2 },
      ]),
      store.writeObservation(observation(100, 3)),
      store.writeReflectionFacts("missing-key", []),
    ]);

    expect(await store.readReflection(42, 100)).toEqual(reflection);
    expect(await store.unreflectedCount(42, 100)).toBe(1);
    expect(await store.unreflected(42, 100, 10)).toEqual([
      expect.objectContaining({ seq: 3, reflected: false }),
    ]);
  });

  it("rolls back both reflection and batch flags when a transaction update fails", async () => {
    const { service, store } = await openStore();
    await store.writeObservation(observation(100, 1));
    await store.writeObservation(observation(100, 2));
    await sql`
      create trigger memory_test_fail_reflect
      before update of reflected on memory_interaction_observations
      when new.seq = 2
      begin
        select raise(abort, 'forced transaction failure');
      end
    `.execute(service.db);
    const reflection: MemoryReflection = {
      senderId: 42,
      updatedAt: 1_700_000_100_000,
      facts: [{ text: "must roll back", ts: 1_700_000_000_001 }],
      basedOn: ["100:1", "100:2"],
      version: 1,
    };

    await expect(
      store.writeReflectionAndMark(reflection, 100, [
        { peerId: 100, seq: 1 },
        { peerId: 100, seq: 2 },
      ]),
    ).rejects.toThrow("forced transaction failure");

    expect(await store.readReflection(42, 100)).toBeUndefined();
    expect(await store.unreflectedCount(42, 100)).toBe(2);
  });
});
