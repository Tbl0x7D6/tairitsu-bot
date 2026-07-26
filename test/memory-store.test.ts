import { KyselyService } from "@fraqjs/plugin-kysely";
import KyselyPlugin from "@fraqjs/plugin-kysely";
import type { MockContext } from "@fraqjs/plugin-mock";
import { createMockContext } from "@fraqjs/plugin-mock";
import { sql } from "kysely";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  importLegacyMemory,
  restoreLegacyBackup,
} from "../src/memory/legacy-import.js";
import { MemorySchemaPlugin } from "../src/memory/plugin.js";
import { MemoryStore } from "../src/memory/store.js";
import type {
  ConversationObservation,
  GroupReflection,
  MemoryObservation,
  MemoryReflection,
} from "../src/memory/types.js";
import { createFixedModel, createTestConfig } from "./fixtures.js";

const contexts: MockContext[] = [];
const tempDirs: string[] = [];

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
  config.importLegacyJson = false;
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

function conversation(peerId: number, endSeq: number): ConversationObservation {
  return {
    peerId,
    startSeq: endSeq - 1,
    endSeq,
    ts: 1_700_000_000_000 + endSeq,
    summary: `conversation ${endSeq}`,
    reflected: false,
    messages: [
      {
        senderId: 42,
        senderName: "sender",
        content: "hello",
        seq: endSeq,
        ts: 1_700_000_000_000 + endSeq,
      },
    ],
  };
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map((ctx) => ctx.stop()));
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("memory schema and SQL access", () => {
  it("applies the append-only schema migration and required indexes", async () => {
    const { service } = await openStore();

    expect(await service.schemas.getStatus("tairitsu_memory")).toEqual([
      {
        name: "tairitsu_memory",
        applied: ["001_initial"],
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

    expect(await store.counts()).toMatchObject({ observations: 3 });
    expect(await store.unreflected(42, 100, 10)).toEqual([
      expect.objectContaining({ seq: 2, summary: "updated summary" }),
      expect.objectContaining({ seq: 1 }),
    ]);
    expect(await store.allInScope(42, 100)).toEqual([
      expect.objectContaining({ seq: 1 }),
      expect.objectContaining({ seq: 2 }),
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

describe("legacy JSON migration", () => {
  async function createLegacyTree(root: string) {
    const legacy = join(root, "memory");
    await Promise.all(
      [
        join(legacy, "observations", "100"),
        join(legacy, "conversations", "100"),
        join(legacy, "reflections"),
        join(legacy, "groups"),
      ].map((dir) => mkdir(dir, { recursive: true })),
    );
    const obs = observation(100, 7, {
      reflected: true,
      ts: 1_700_123_456_789,
    });
    const conv = conversation(100, 9);
    const person: MemoryReflection = {
      senderId: 42,
      updatedAt: 1_700_200_000_000,
      facts: [{ text: "legacy person fact", ts: 1_700_123_456_789 }],
      basedOn: ["100:7"],
      version: 2,
    };
    const group: GroupReflection = {
      peerId: 100,
      updatedAt: 1_700_300_000_000,
      facts: [{ text: "legacy group fact", ts: 1_700_200_000_000 }],
      basedOn: ["100:9"],
      version: 3,
    };
    await Promise.all([
      writeFile(
        join(legacy, "observations", "100", "7.json"),
        JSON.stringify(obs),
      ),
      writeFile(
        join(legacy, "conversations", "100", "9.json"),
        JSON.stringify(conv),
      ),
      writeFile(
        join(legacy, "reflections", "100_42.json"),
        JSON.stringify(person),
      ),
      writeFile(join(legacy, "groups", "100.json"), JSON.stringify(group)),
    ]);
    return { legacy, obs, conv, person, group };
  }

  it("backs up, verifies, and idempotently imports all legacy record types", async () => {
    const root = await mkdtemp(join(tmpdir(), "tairitsu-memory-import-"));
    tempDirs.push(root);
    const fixture = await createLegacyTree(root);
    const { store } = await openStore();

    const first = await importLegacyMemory({
      sourceDir: fixture.legacy,
      store,
      backupRoot: join(root, "backups"),
    });

    expect(first.skipped).toBe(false);
    expect(first.errors).toEqual([]);
    expect(first.imported).toEqual({
      observations: 1,
      conversations: 1,
      personReflections: 1,
      groupReflections: 1,
    });
    expect(first.databaseAfter).toEqual(first.imported);
    await access(join(first.backupDir!, "observations", "100", "7.json"));
    expect(await store.readFull(100, 7)).toEqual(fixture.obs);
    expect(await store.readConversation(100, 9)).toEqual(fixture.conv);
    expect(await store.readReflectionByKey("100_42")).toEqual(fixture.person);
    expect(await store.readGroupReflection(100)).toEqual(fixture.group);
    expect(await store.listAllReflections()).toEqual([
      expect.objectContaining({
        key: "100_42",
        scope: "per_session",
        peerId: 100,
        senderId: 42,
      }),
    ]);

    const second = await importLegacyMemory({
      sourceDir: fixture.legacy,
      store,
      backupRoot: join(root, "backups"),
    });
    expect(second.skipped).toBe(true);
    expect(await store.counts()).toEqual(first.databaseAfter);

    await rm(fixture.legacy, { recursive: true });
    await restoreLegacyBackup(first.backupDir!, fixture.legacy);
    expect(
      JSON.parse(
        await readFile(
          join(fixture.legacy, "observations", "100", "7.json"),
          "utf8",
        ),
      ),
    ).toEqual(fixture.obs);
  });

  it("reports corrupted JSON and leaves the import retryable", async () => {
    const root = await mkdtemp(join(tmpdir(), "tairitsu-memory-corrupt-"));
    tempDirs.push(root);
    const fixture = await createLegacyTree(root);
    await writeFile(
      join(fixture.legacy, "observations", "100", "broken.json"),
      "{not-json",
    );
    const { store } = await openStore();

    const report = await importLegacyMemory({
      sourceDir: fixture.legacy,
      store,
      backupRoot: join(root, "backups"),
    });

    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain("observations/100/broken.json:");
    expect(await store.hasCompletedLegacyImport(report.sourceDir)).toBe(false);
    expect(report.backupDir).toBeTruthy();
  });
});
