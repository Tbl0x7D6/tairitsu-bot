import type { SchemaDefinition } from "@fraqjs/plugin-kysely";
import type { ColumnType } from "kysely";
import type { Migration } from "kysely/migration";

type SqliteBoolean = ColumnType<number, number | boolean, number | boolean>;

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

/** Clean v2 baseline: fresh and already-cut-over databases converge here. */
const activeMemoryItems: Migration = {
  async up(db) {
    await db.schema
      .createTable("memory_items")
      .ifNotExists()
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
      .ifNotExists()
      .on("memory_items")
      .columns(["owner_type", "owner_key", "pinned", "updated_at"])
      .execute();
    await db.schema
      .createIndex("memory_items_source_idx")
      .ifNotExists()
      .on("memory_items")
      .columns(["source_session_key", "source_message_seq"])
      .execute();
  },
  async down(db) {
    await db.schema.dropTable("memory_items").ifExists().execute();
  },
};

export const memorySchema: SchemaDefinition = {
  name: "tairitsu_memory_v2",
  migrations: {
    "001_active_memory_items": activeMemoryItems,
  },
};
