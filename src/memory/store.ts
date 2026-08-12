import type { KyselyService } from "@fraqjs/plugin-kysely";
import type { MemoryConfig } from "../config.js";
import type {
  MemoryEditOperation,
  MemoryItem,
  MemoryOwnerEntry,
  MemoryOwnerType,
  MemoryPatchResult,
  ReplaceMemoryItem,
} from "./types.js";
import {
  GLOBAL_VISIBILITY,
  MemoryRevisionConflictError,
  parseOwnerNumber,
} from "./types.js";

type Database = KyselyService["db"];

interface PatchContext {
  sourceSessionKey: string;
  sourceMessageSeq: number;
  visibilitySessionKey: string;
}

let lastMutationAt = 0;

/** Monotonic millisecond revision even when multiple writes occur in the same clock tick. */
function mutationTime(): number {
  const now = Date.now();
  lastMutationAt = Math.max(now, lastMutationAt + 1);
  return lastMutationAt;
}

function isVisibleInSession(
  visibilitySessionKey: string,
  currentSessionKey: string,
): boolean {
  return (
    visibilitySessionKey === GLOBAL_VISIBILITY ||
    visibilitySessionKey === currentSessionKey
  );
}

function toItem(row: {
  id: number;
  owner_type: string;
  owner_key: string;
  content: string;
  source_session_key: string | null;
  source_message_seq: number | null;
  visibility_session_key: string;
  pinned: number;
  created_at: number;
  updated_at: number;
}): MemoryItem {
  return {
    id: row.id,
    ownerType: row.owner_type as MemoryOwnerType,
    ownerKey: row.owner_key,
    content: row.content,
    sourceSessionKey: row.source_session_key ?? undefined,
    sourceMessageSeq: row.source_message_seq ?? undefined,
    visibilitySessionKey: row.visibility_session_key,
    pinned: Boolean(row.pinned),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** SQLite persistence for directly maintained person/session memory items. */
export class MemoryStore {
  constructor(
    private readonly db: Database,
    private readonly config: MemoryConfig,
  ) {}

  async readOwner(
    ownerType: MemoryOwnerType,
    ownerKey: string,
    options: { visibilitySessionKey?: string; limit?: number } = {},
  ): Promise<MemoryItem[]> {
    let query = this.db
      .selectFrom("memory_items")
      .selectAll()
      .where("owner_type", "=", ownerType)
      .where("owner_key", "=", ownerKey);
    if (options.visibilitySessionKey) {
      query = query.where((eb) =>
        eb.or([
          eb("visibility_session_key", "=", GLOBAL_VISIBILITY),
          eb("visibility_session_key", "=", options.visibilitySessionKey!),
        ]),
      );
    }
    query = query
      .orderBy("pinned", "desc")
      .orderBy("updated_at", "desc")
      .orderBy("id", "asc");
    if (options.limit !== undefined) query = query.limit(options.limit);
    return (await query.execute()).map(toItem);
  }

  async readPeople(
    personKeys: string[],
    visibilitySessionKey: string,
    perPersonLimit: number,
  ): Promise<Map<string, MemoryItem[]>> {
    const result = new Map<string, MemoryItem[]>();
    if (personKeys.length === 0) return result;
    const rows = await this.db
      .selectFrom("memory_items")
      .selectAll()
      .where("owner_type", "=", "person")
      .where("owner_key", "in", personKeys)
      .where((eb) =>
        eb.or([
          eb("visibility_session_key", "=", GLOBAL_VISIBILITY),
          eb("visibility_session_key", "=", visibilitySessionKey),
        ]),
      )
      .orderBy("pinned", "desc")
      .orderBy("updated_at", "desc")
      .orderBy("id", "asc")
      .execute();
    for (const row of rows) {
      const items = result.get(row.owner_key) ?? [];
      if (items.length < perPersonLimit) items.push(toItem(row));
      result.set(row.owner_key, items);
    }
    return result;
  }

  async patchOwner(
    ownerType: MemoryOwnerType,
    ownerKey: string,
    operations: MemoryEditOperation[],
    context: PatchContext,
  ): Promise<MemoryPatchResult> {
    const maxItems =
      ownerType === "person"
        ? this.config.maxItemsPerPerson
        : this.config.maxItemsPerSession;
    return this.db.transaction().execute(async (transaction) => {
      let changed = 0;
      for (const operation of operations) {
        if (operation.op === "add") {
          const content = operation.content.trim();
          if (!content) continue;
          const now = mutationTime();
          const result = await transaction
            .insertInto("memory_items")
            .values({
              owner_type: ownerType,
              owner_key: ownerKey,
              content,
              source_session_key: context.sourceSessionKey,
              source_message_seq: context.sourceMessageSeq,
              visibility_session_key: context.visibilitySessionKey,
              pinned: 0,
              created_at: now,
              updated_at: now,
            })
            .onConflict((conflict) => conflict.doNothing())
            .executeTakeFirst();
          changed += Number(result.numInsertedOrUpdatedRows ?? 0);
          continue;
        }

        const existing = await transaction
          .selectFrom("memory_items")
          .select([
            "owner_type",
            "owner_key",
            "pinned",
            "visibility_session_key",
          ])
          .where("id", "=", operation.id)
          .executeTakeFirst();
        if (!existing)
          throw new Error(`memory item ${operation.id} does not exist`);
        if (
          existing.owner_type !== ownerType ||
          existing.owner_key !== ownerKey
        )
          throw new Error(
            `memory item ${operation.id} belongs to another owner`,
          );
        if (
          !isVisibleInSession(
            existing.visibility_session_key,
            context.visibilitySessionKey,
          )
        )
          throw new Error(
            `memory item ${operation.id} belongs to another session`,
          );
        if (Boolean(existing.pinned))
          throw new Error(`memory item ${operation.id} is pinned`);

        if (operation.op === "update") {
          const content = operation.content.trim();
          if (!content) throw new Error("memory content must not be empty");
          const result = await transaction
            .updateTable("memory_items")
            .set({ content, updated_at: mutationTime() })
            .where("id", "=", operation.id)
            .executeTakeFirst();
          changed += Number(result.numUpdatedRows);
        } else {
          const result = await transaction
            .deleteFrom("memory_items")
            .where("id", "=", operation.id)
            .executeTakeFirst();
          changed += Number(result.numDeletedRows);
        }
      }

      const count = await transaction
        .selectFrom("memory_items")
        .select(({ fn }) => fn.countAll<number>().as("count"))
        .where("owner_type", "=", ownerType)
        .where("owner_key", "=", ownerKey)
        .executeTakeFirstOrThrow();
      if (Number(count.count) > maxItems)
        throw new Error(
          `${ownerType} memory limit exceeded (${maxItems}); delete or merge old items first`,
        );

      const items = (
        await transaction
          .selectFrom("memory_items")
          .selectAll()
          .where("owner_type", "=", ownerType)
          .where("owner_key", "=", ownerKey)
          .where((eb) =>
            eb.or([
              eb("visibility_session_key", "=", GLOBAL_VISIBILITY),
              eb("visibility_session_key", "=", context.visibilitySessionKey),
            ]),
          )
          .orderBy("pinned", "desc")
          .orderBy("updated_at", "desc")
          .execute()
      ).map(toItem);
      return { changed, items };
    });
  }

  /**
   * Apply a human-confirmed command edit. Adds and updates become pinned so the
   * background maintenance agent cannot silently overwrite them later.
   */
  async patchOwnerManually(
    ownerType: MemoryOwnerType,
    ownerKey: string,
    operations: MemoryEditOperation[],
    context: PatchContext,
  ): Promise<MemoryPatchResult> {
    const maxItems =
      ownerType === "person"
        ? this.config.maxItemsPerPerson
        : this.config.maxItemsPerSession;
    const changed = await this.db.transaction().execute(async (transaction) => {
      let countChanged = 0;
      for (const operation of operations) {
        if (operation.op === "add") {
          const content = operation.content.trim();
          if (!content) continue;
          const now = mutationTime();
          const result = await transaction
            .insertInto("memory_items")
            .values({
              owner_type: ownerType,
              owner_key: ownerKey,
              content,
              source_session_key: context.sourceSessionKey,
              source_message_seq: context.sourceMessageSeq,
              visibility_session_key: context.visibilitySessionKey,
              pinned: 1,
              created_at: now,
              updated_at: now,
            })
            .onConflict((conflict) => conflict.doNothing())
            .executeTakeFirst();
          countChanged += Number(result.numInsertedOrUpdatedRows ?? 0);
          continue;
        }

        const existing = await transaction
          .selectFrom("memory_items")
          .select(["owner_type", "owner_key", "visibility_session_key"])
          .where("id", "=", operation.id)
          .executeTakeFirst();
        if (!existing)
          throw new Error(`memory item ${operation.id} does not exist`);
        if (
          existing.owner_type !== ownerType ||
          existing.owner_key !== ownerKey
        )
          throw new Error(
            `memory item ${operation.id} belongs to another owner`,
          );
        if (
          !isVisibleInSession(
            existing.visibility_session_key,
            context.visibilitySessionKey,
          )
        )
          throw new Error(
            `memory item ${operation.id} belongs to another session`,
          );

        if (operation.op === "update") {
          const content = operation.content.trim();
          if (!content) throw new Error("memory content must not be empty");
          const result = await transaction
            .updateTable("memory_items")
            .set({
              content,
              pinned: 1,
              source_session_key: context.sourceSessionKey,
              source_message_seq: context.sourceMessageSeq,
              updated_at: mutationTime(),
            })
            .where("id", "=", operation.id)
            .executeTakeFirst();
          countChanged += Number(result.numUpdatedRows);
        } else {
          const result = await transaction
            .deleteFrom("memory_items")
            .where("id", "=", operation.id)
            .executeTakeFirst();
          countChanged += Number(result.numDeletedRows);
        }
      }

      const count = await transaction
        .selectFrom("memory_items")
        .select(({ fn }) => fn.countAll<number>().as("count"))
        .where("owner_type", "=", ownerType)
        .where("owner_key", "=", ownerKey)
        .executeTakeFirstOrThrow();
      if (Number(count.count) > maxItems)
        throw new Error(
          `${ownerType} memory limit exceeded (${maxItems}); delete or merge old items first`,
        );
      return countChanged;
    });

    return {
      changed,
      items: await this.readOwner(ownerType, ownerKey, {
        visibilitySessionKey: context.visibilitySessionKey,
      }),
    };
  }

  async listOwners(ownerType?: MemoryOwnerType): Promise<MemoryOwnerEntry[]> {
    let query = this.db
      .selectFrom("memory_items")
      .select(({ fn }) => [
        "owner_type",
        "owner_key",
        fn.max<number>("updated_at").as("updated_at"),
        fn.countAll<number>().as("item_count"),
      ])
      .groupBy(["owner_type", "owner_key"]);
    if (ownerType) query = query.where("owner_type", "=", ownerType);
    const rows = await query.orderBy("updated_at", "desc").execute();
    return rows.map((row) => ({
      key: `${row.owner_type}:${row.owner_key}`,
      ownerType: row.owner_type as MemoryOwnerType,
      ownerKey: row.owner_key,
      personId: parseOwnerNumber(row.owner_key, "qq:"),
      peerId: parseOwnerNumber(row.owner_key, "group:"),
      updatedAt: Number(row.updated_at),
      itemCount: Number(row.item_count),
    }));
  }

  async replaceOwner(
    ownerType: MemoryOwnerType,
    ownerKey: string,
    items: ReplaceMemoryItem[],
    expectedRevision?: number,
  ): Promise<void> {
    const maxItems =
      ownerType === "person"
        ? this.config.maxItemsPerPerson
        : this.config.maxItemsPerSession;
    const normalized = items
      .map((item) => ({ ...item, content: item.content.trim() }))
      .filter((item) => item.content);
    if (normalized.length > maxItems)
      throw new Error(`${ownerType} memory limit exceeded (${maxItems})`);
    await this.db.transaction().execute(async (transaction) => {
      if (expectedRevision !== undefined) {
        const current = await transaction
          .selectFrom("memory_items")
          .select(({ fn }) => fn.max<number>("updated_at").as("revision"))
          .where("owner_type", "=", ownerType)
          .where("owner_key", "=", ownerKey)
          .executeTakeFirst();
        const currentRevision = Number(current?.revision ?? 0);
        if (currentRevision !== expectedRevision)
          throw new MemoryRevisionConflictError();
        // Reserve a revision newer than the value observed by this transaction.
        lastMutationAt = Math.max(lastMutationAt, currentRevision);
      }
      await transaction
        .deleteFrom("memory_items")
        .where("owner_type", "=", ownerType)
        .where("owner_key", "=", ownerKey)
        .execute();
      const now = mutationTime();
      for (const item of normalized) {
        await transaction
          .insertInto("memory_items")
          .values({
            owner_type: ownerType,
            owner_key: ownerKey,
            content: item.content,
            source_session_key: null,
            source_message_seq: null,
            visibility_session_key:
              item.visibilitySessionKey ?? GLOBAL_VISIBILITY,
            pinned: item.pinned === false ? 0 : 1,
            created_at: now,
            updated_at: now,
          })
          .onConflict((conflict) => conflict.doNothing())
          .execute();
      }
    });
  }

  async deleteOwner(
    ownerType: MemoryOwnerType,
    ownerKey: string,
  ): Promise<boolean> {
    const result = await this.db
      .deleteFrom("memory_items")
      .where("owner_type", "=", ownerType)
      .where("owner_key", "=", ownerKey)
      .executeTakeFirst();
    return Number(result.numDeletedRows) > 0;
  }
}
