import type { SchemaDefinition } from "@fraqjs/plugin-kysely";
import type { ColumnType } from "kysely";
import { sql } from "kysely";
import type { Migration } from "kysely/migration";

type SqliteBoolean = ColumnType<number, number | boolean, number | boolean>;

export interface InteractionObservationTable {
  peer_id: number;
  seq: number;
  run_id: string;
  sender_id: number;
  sender_name: string;
  scene: string;
  ts: number;
  summary: string;
  reflected: SqliteBoolean;
  transcript_json: string;
}

export interface ConversationObservationTable {
  peer_id: number;
  end_seq: number;
  start_seq: number;
  ts: number;
  summary: string;
  reflected: SqliteBoolean;
  messages_json: string;
}

export interface PersonReflectionTable {
  scope_key: string;
  scope: string;
  peer_id: number | null;
  sender_id: number;
  updated_at: number;
  facts_json: string;
  based_on_json: string;
  version: number;
}

export interface GroupReflectionTable {
  peer_id: number;
  updated_at: number;
  facts_json: string;
  based_on_json: string;
  version: number;
}

export interface MemoryItemTable {
  id: ColumnType<number, never, never>;
  owner_type: string;
  owner_key: string;
  content: string;
  source_session_key: string | null;
  source_message_seq: number | null;
  visibility_session_key: string;
  pinned: SqliteBoolean;
  created_at: number;
  updated_at: number;
}

declare module "@fraqjs/plugin-kysely" {
  interface FraqDatabase {
    memory_items: MemoryItemTable;
  }
}

const initial: Migration = {
  async up(db) {
    await db.schema
      .createTable("memory_interaction_observations")
      .addColumn("peer_id", "integer", (column) => column.notNull())
      .addColumn("seq", "integer", (column) => column.notNull())
      .addColumn("run_id", "text", (column) => column.notNull())
      .addColumn("sender_id", "integer", (column) => column.notNull())
      .addColumn("sender_name", "text", (column) => column.notNull())
      .addColumn("scene", "text", (column) => column.notNull())
      .addColumn("ts", "integer", (column) => column.notNull())
      .addColumn("summary", "text", (column) => column.notNull())
      .addColumn("reflected", "integer", (column) =>
        column.notNull().defaultTo(0),
      )
      .addColumn("transcript_json", "text", (column) => column.notNull())
      .addPrimaryKeyConstraint("memory_interaction_observations_pk", [
        "peer_id",
        "seq",
      ])
      .execute();
    await db.schema
      .createIndex("memory_interaction_sender_scope_idx")
      .on("memory_interaction_observations")
      .columns(["sender_id", "peer_id", "reflected", "ts"])
      .execute();
    await db.schema
      .createIndex("memory_interaction_peer_ts_idx")
      .on("memory_interaction_observations")
      .columns(["peer_id", "ts"])
      .execute();

    await db.schema
      .createTable("memory_conversation_observations")
      .addColumn("peer_id", "integer", (column) => column.notNull())
      .addColumn("end_seq", "integer", (column) => column.notNull())
      .addColumn("start_seq", "integer", (column) => column.notNull())
      .addColumn("ts", "integer", (column) => column.notNull())
      .addColumn("summary", "text", (column) => column.notNull())
      .addColumn("reflected", "integer", (column) =>
        column.notNull().defaultTo(0),
      )
      .addColumn("messages_json", "text", (column) => column.notNull())
      .addPrimaryKeyConstraint("memory_conversation_observations_pk", [
        "peer_id",
        "end_seq",
      ])
      .execute();
    await db.schema
      .createIndex("memory_conversation_peer_reflected_ts_idx")
      .on("memory_conversation_observations")
      .columns(["peer_id", "reflected", "ts"])
      .execute();

    await db.schema
      .createTable("memory_person_reflections")
      .addColumn("scope_key", "text", (column) => column.primaryKey())
      .addColumn("scope", "text", (column) => column.notNull())
      .addColumn("peer_id", "integer")
      .addColumn("sender_id", "integer", (column) => column.notNull())
      .addColumn("updated_at", "integer", (column) => column.notNull())
      .addColumn("facts_json", "text", (column) => column.notNull())
      .addColumn("based_on_json", "text", (column) => column.notNull())
      .addColumn("version", "integer", (column) => column.notNull())
      .execute();
    await db.schema
      .createIndex("memory_person_sender_scope_idx")
      .on("memory_person_reflections")
      .columns(["sender_id", "scope", "peer_id"])
      .execute();
    await db.schema
      .createIndex("memory_person_updated_idx")
      .on("memory_person_reflections")
      .column("updated_at")
      .execute();

    await db.schema
      .createTable("memory_group_reflections")
      .addColumn("peer_id", "integer", (column) => column.primaryKey())
      .addColumn("updated_at", "integer", (column) => column.notNull())
      .addColumn("facts_json", "text", (column) => column.notNull())
      .addColumn("based_on_json", "text", (column) => column.notNull())
      .addColumn("version", "integer", (column) => column.notNull())
      .execute();
    await db.schema
      .createIndex("memory_group_updated_idx")
      .on("memory_group_reflections")
      .column("updated_at")
      .execute();

    await db.schema
      .createTable("memory_legacy_imports")
      .addColumn("source_dir", "text", (column) => column.primaryKey())
      .addColumn("backup_dir", "text", (column) => column.notNull())
      .addColumn("completed_at", "integer", (column) => column.notNull())
      .addColumn("counts_json", "text", (column) => column.notNull())
      .addColumn("errors_json", "text", (column) => column.notNull())
      .execute();
  },
  async down(db) {
    await db.schema.dropTable("memory_legacy_imports").ifExists().execute();
    await db.schema.dropTable("memory_group_reflections").ifExists().execute();
    await db.schema.dropTable("memory_person_reflections").ifExists().execute();
    await db.schema
      .dropTable("memory_conversation_observations")
      .ifExists()
      .execute();
    await db.schema
      .dropTable("memory_interaction_observations")
      .ifExists()
      .execute();
  },
};

const removeLegacyImportState: Migration = {
  async up(db) {
    await db.schema.dropTable("memory_legacy_imports").ifExists().execute();
  },
  async down(db) {
    await db.schema
      .createTable("memory_legacy_imports")
      .addColumn("source_dir", "text", (column) => column.primaryKey())
      .addColumn("backup_dir", "text", (column) => column.notNull())
      .addColumn("completed_at", "integer", (column) => column.notNull())
      .addColumn("counts_json", "text", (column) => column.notNull())
      .addColumn("errors_json", "text", (column) => column.notNull())
      .execute();
  },
};

interface LegacyFact {
  text: string;
  ts?: number;
}

const activeMemoryItems: Migration = {
  async up(db) {
    await db.schema
      .createTable("memory_items")
      .addColumn("id", "integer", (column) =>
        column.primaryKey().autoIncrement(),
      )
      .addColumn("owner_type", "text", (column) => column.notNull())
      .addColumn("owner_key", "text", (column) => column.notNull())
      .addColumn("content", "text", (column) => column.notNull())
      .addColumn("source_session_key", "text")
      .addColumn("source_message_seq", "integer")
      .addColumn("visibility_session_key", "text", (column) =>
        column.notNull().defaultTo("*"),
      )
      .addColumn("pinned", "integer", (column) => column.notNull().defaultTo(0))
      .addColumn("created_at", "integer", (column) => column.notNull())
      .addColumn("updated_at", "integer", (column) => column.notNull())
      .addUniqueConstraint("memory_items_content_unique", [
        "owner_type",
        "owner_key",
        "visibility_session_key",
        "content",
      ])
      .execute();
    await db.schema
      .createIndex("memory_items_owner_updated_idx")
      .on("memory_items")
      .columns(["owner_type", "owner_key", "pinned", "updated_at"])
      .execute();
    await db.schema
      .createIndex("memory_items_source_idx")
      .on("memory_items")
      .columns(["source_session_key", "source_message_seq"])
      .execute();

    const people = await sql<{
      scope: string;
      peer_id: number | null;
      sender_id: number;
      updated_at: number;
      facts_json: string;
    }>`select scope, peer_id, sender_id, updated_at, facts_json
       from memory_person_reflections`.execute(db);
    for (const row of people.rows) {
      const sessionKey =
        row.scope === "global" || row.peer_id == null
          ? "*"
          : row.peer_id === row.sender_id
            ? `friend:${row.peer_id}`
            : `group:${row.peer_id}`;
      const facts = JSON.parse(row.facts_json) as LegacyFact[];
      for (const fact of facts) {
        const content = fact.text?.trim();
        if (!content) continue;
        const createdAt = Number.isFinite(fact.ts) ? fact.ts! : row.updated_at;
        await db
          .insertInto("memory_items")
          .values({
            owner_type: "person",
            owner_key: `qq:${row.sender_id}`,
            content,
            source_session_key: sessionKey === "*" ? null : sessionKey,
            source_message_seq: null,
            visibility_session_key: sessionKey,
            pinned: 0,
            created_at: createdAt,
            updated_at: row.updated_at,
          })
          .onConflict((conflict) => conflict.doNothing())
          .execute();
      }
    }

    const groups = await sql<{
      peer_id: number;
      updated_at: number;
      facts_json: string;
    }>`select peer_id, updated_at, facts_json
       from memory_group_reflections`.execute(db);
    for (const row of groups.rows) {
      const sessionKey = `group:${row.peer_id}`;
      const facts = JSON.parse(row.facts_json) as LegacyFact[];
      for (const fact of facts) {
        const content = fact.text?.trim();
        if (!content) continue;
        const createdAt = Number.isFinite(fact.ts) ? fact.ts! : row.updated_at;
        await db
          .insertInto("memory_items")
          .values({
            owner_type: "session",
            owner_key: sessionKey,
            content,
            source_session_key: sessionKey,
            source_message_seq: null,
            visibility_session_key: sessionKey,
            pinned: 0,
            created_at: createdAt,
            updated_at: row.updated_at,
          })
          .onConflict((conflict) => conflict.doNothing())
          .execute();
      }
    }

    await db.schema.dropTable("memory_group_reflections").execute();
    await db.schema.dropTable("memory_person_reflections").execute();
    await db.schema.dropTable("memory_conversation_observations").execute();
    await db.schema.dropTable("memory_interaction_observations").execute();
  },
};

/** Append new migration keys; never rewrite an applied migration. */
export const memorySchema: SchemaDefinition = {
  name: "tairitsu_memory",
  migrations: {
    "001_initial": initial,
    "002_remove_legacy_import_state": removeLegacyImportState,
    "003_active_memory_items": activeMemoryItems,
  },
};
