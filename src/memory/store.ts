import type { KyselyService } from "@fraqjs/plugin-kysely";
import type { MemoryConfig } from "../config.js";
import type {
  ConversationObservation,
  ConversationObsIndexEntry,
  GroupReflection,
  MemoryFact,
  MemoryObservation,
  MemoryReflection,
  ObsIndexEntry,
  ObsKey,
  ReflectionEntry,
  ReflectionScope,
} from "./types.js";
import type { MemoryDatabase } from "./database.js";

type Database = KyselyService["db"];

export interface MemoryTableCounts {
  observations: number;
  conversations: number;
  personReflections: number;
  groupReflections: number;
}

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function scopeKey(
  scope: ReflectionScope,
  senderId: number,
  peerId?: number,
): string {
  return scope === "global" ? String(senderId) : `${peerId}_${senderId}`;
}

function toObservationIndex(row: {
  peer_id: number;
  seq: number;
  sender_id: number;
  sender_name: string;
  scene: string;
  ts: number;
  summary: string;
  reflected: number;
}): ObsIndexEntry {
  return {
    peerId: row.peer_id,
    seq: row.seq,
    senderId: row.sender_id,
    senderName: row.sender_name,
    scene: row.scene as MemoryObservation["scene"],
    ts: row.ts,
    summary: row.summary,
    reflected: Boolean(row.reflected),
  };
}

function toConversationIndex(row: {
  peer_id: number;
  end_seq: number;
  start_seq: number;
  ts: number;
  summary: string;
  reflected: number;
}): ConversationObsIndexEntry {
  return {
    peerId: row.peer_id,
    endSeq: row.end_seq,
    startSeq: row.start_seq,
    ts: row.ts,
    summary: row.summary,
    reflected: Boolean(row.reflected),
  };
}

/** SQLite-backed memory persistence. All ordering, scope filtering, and limits are SQL operations. */
export class MemoryStore {
  constructor(
    private readonly db: Database,
    private readonly config: MemoryConfig,
  ) {}

  /** Schema migration is owned by KyselyPlugin; there is no directory scan or runtime index rebuild. */
  async start(): Promise<void> {}

  async writeObservation(observation: MemoryObservation): Promise<void> {
    await this.db
      .insertInto("memory_interaction_observations")
      .values({
        peer_id: observation.peerId,
        seq: observation.seq,
        run_id: observation.runId,
        sender_id: observation.senderId,
        sender_name: observation.senderName,
        scene: observation.scene,
        ts: observation.ts,
        summary: observation.summary,
        reflected: observation.reflected ? 1 : 0,
        transcript_json: JSON.stringify(observation.transcript),
      })
      .onConflict((conflict) =>
        conflict.columns(["peer_id", "seq"]).doUpdateSet({
          run_id: observation.runId,
          sender_id: observation.senderId,
          sender_name: observation.senderName,
          scene: observation.scene,
          ts: observation.ts,
          summary: observation.summary,
          reflected: observation.reflected ? 1 : 0,
          transcript_json: JSON.stringify(observation.transcript),
        }),
      )
      .execute();
  }

  /** Atomically marks an arbitrary observation batch as reflected. */
  async markReflected(keys: ObsKey[]): Promise<void> {
    if (keys.length === 0) return;
    await this.db.transaction().execute(async (transaction) => {
      for (const key of keys) {
        await transaction
          .updateTable("memory_interaction_observations")
          .set({ reflected: 1 })
          .where("peer_id", "=", key.peerId)
          .where("seq", "=", key.seq)
          .execute();
      }
    });
  }

  async unreflected(
    senderId: number,
    peerId: number,
    limit: number,
  ): Promise<ObsIndexEntry[]> {
    let query = this.db
      .selectFrom("memory_interaction_observations")
      .select([
        "peer_id",
        "seq",
        "sender_id",
        "sender_name",
        "scene",
        "ts",
        "summary",
        "reflected",
      ])
      .where("sender_id", "=", senderId)
      .where("reflected", "=", 0);
    if (this.config.scopeMode === "per_session")
      query = query.where("peer_id", "=", peerId);
    return (await query.orderBy("ts", "desc").limit(limit).execute()).map(
      toObservationIndex,
    );
  }

  async allInScope(senderId: number, peerId: number): Promise<ObsIndexEntry[]> {
    let query = this.db
      .selectFrom("memory_interaction_observations")
      .select([
        "peer_id",
        "seq",
        "sender_id",
        "sender_name",
        "scene",
        "ts",
        "summary",
        "reflected",
      ])
      .where("sender_id", "=", senderId);
    if (this.config.scopeMode === "per_session")
      query = query.where("peer_id", "=", peerId);
    return (await query.orderBy("ts", "asc").execute()).map(toObservationIndex);
  }

  async unreflectedCount(senderId: number, peerId: number): Promise<number> {
    let query = this.db
      .selectFrom("memory_interaction_observations")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("sender_id", "=", senderId)
      .where("reflected", "=", 0);
    if (this.config.scopeMode === "per_session")
      query = query.where("peer_id", "=", peerId);
    return Number((await query.executeTakeFirstOrThrow()).count);
  }

  async hasObservation(peerId: number, seq: number): Promise<boolean> {
    return Boolean(
      await this.db
        .selectFrom("memory_interaction_observations")
        .select("seq")
        .where("peer_id", "=", peerId)
        .where("seq", "=", seq)
        .executeTakeFirst(),
    );
  }

  async readFull(
    peerId: number,
    seq: number,
  ): Promise<MemoryObservation | undefined> {
    const row = await this.db
      .selectFrom("memory_interaction_observations")
      .selectAll()
      .where("peer_id", "=", peerId)
      .where("seq", "=", seq)
      .executeTakeFirst();
    if (!row) return undefined;
    return {
      runId: row.run_id,
      peerId: row.peer_id,
      seq: row.seq,
      senderId: row.sender_id,
      senderName: row.sender_name,
      scene: row.scene as MemoryObservation["scene"],
      ts: row.ts,
      summary: row.summary,
      reflected: Boolean(row.reflected),
      transcript: parseJson(row.transcript_json),
    };
  }

  async readReflection(
    senderId: number,
    peerId: number,
  ): Promise<MemoryReflection | undefined> {
    return this.readReflectionByKey(
      scopeKey(this.config.scopeMode, senderId, peerId),
    );
  }

  async writeReflection(
    reflection: MemoryReflection,
    peerId: number | undefined,
    scope: ReflectionScope = this.config.scopeMode,
  ): Promise<void> {
    const key = scopeKey(scope, reflection.senderId, peerId);
    await this.db
      .insertInto("memory_person_reflections")
      .values({
        scope_key: key,
        scope,
        peer_id: scope === "global" ? null : (peerId ?? null),
        sender_id: reflection.senderId,
        updated_at: reflection.updatedAt,
        facts_json: JSON.stringify(reflection.facts),
        based_on_json: JSON.stringify(reflection.basedOn),
        version: reflection.version,
      })
      .onConflict((conflict) =>
        conflict.column("scope_key").doUpdateSet({
          updated_at: reflection.updatedAt,
          facts_json: JSON.stringify(reflection.facts),
          based_on_json: JSON.stringify(reflection.basedOn),
          version: reflection.version,
        }),
      )
      .execute();
  }

  /** Reflection replacement and its consumed flags commit as one transaction. */
  async writeReflectionAndMark(
    reflection: MemoryReflection,
    peerId: number,
    keys: ObsKey[],
  ): Promise<void> {
    const scope = this.config.scopeMode;
    const key = scopeKey(scope, reflection.senderId, peerId);
    await this.db.transaction().execute(async (transaction) => {
      await transaction
        .insertInto("memory_person_reflections")
        .values({
          scope_key: key,
          scope,
          peer_id: scope === "global" ? null : peerId,
          sender_id: reflection.senderId,
          updated_at: reflection.updatedAt,
          facts_json: JSON.stringify(reflection.facts),
          based_on_json: JSON.stringify(reflection.basedOn),
          version: reflection.version,
        })
        .onConflict((conflict) =>
          conflict.column("scope_key").doUpdateSet({
            updated_at: reflection.updatedAt,
            facts_json: JSON.stringify(reflection.facts),
            based_on_json: JSON.stringify(reflection.basedOn),
            version: reflection.version,
          }),
        )
        .execute();
      for (const observation of keys) {
        await transaction
          .updateTable("memory_interaction_observations")
          .set({ reflected: 1 })
          .where("peer_id", "=", observation.peerId)
          .where("seq", "=", observation.seq)
          .execute();
      }
    });
  }

  async writeConversation(
    conversation: ConversationObservation,
  ): Promise<void> {
    await this.db
      .insertInto("memory_conversation_observations")
      .values({
        peer_id: conversation.peerId,
        end_seq: conversation.endSeq,
        start_seq: conversation.startSeq,
        ts: conversation.ts,
        summary: conversation.summary,
        reflected: conversation.reflected ? 1 : 0,
        messages_json: JSON.stringify(conversation.messages),
      })
      .onConflict((conflict) =>
        conflict.columns(["peer_id", "end_seq"]).doUpdateSet({
          start_seq: conversation.startSeq,
          ts: conversation.ts,
          summary: conversation.summary,
          reflected: conversation.reflected ? 1 : 0,
          messages_json: JSON.stringify(conversation.messages),
        }),
      )
      .execute();
  }

  async unreflectedConversations(
    peerId: number,
    limit: number,
  ): Promise<ConversationObsIndexEntry[]> {
    return (
      await this.db
        .selectFrom("memory_conversation_observations")
        .select([
          "peer_id",
          "end_seq",
          "start_seq",
          "ts",
          "summary",
          "reflected",
        ])
        .where("peer_id", "=", peerId)
        .where("reflected", "=", 0)
        .orderBy("ts", "desc")
        .limit(limit)
        .execute()
    ).map(toConversationIndex);
  }

  async allConversationsInPeer(
    peerId: number,
  ): Promise<ConversationObsIndexEntry[]> {
    return (
      await this.db
        .selectFrom("memory_conversation_observations")
        .select([
          "peer_id",
          "end_seq",
          "start_seq",
          "ts",
          "summary",
          "reflected",
        ])
        .where("peer_id", "=", peerId)
        .orderBy("ts", "asc")
        .execute()
    ).map(toConversationIndex);
  }

  async unreflectedConversationCount(peerId: number): Promise<number> {
    const row = await this.db
      .selectFrom("memory_conversation_observations")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("peer_id", "=", peerId)
      .where("reflected", "=", 0)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  async markConversationsReflected(
    keys: { peerId: number; endSeq: number }[],
  ): Promise<void> {
    if (keys.length === 0) return;
    await this.db.transaction().execute(async (transaction) => {
      for (const key of keys) {
        await transaction
          .updateTable("memory_conversation_observations")
          .set({ reflected: 1 })
          .where("peer_id", "=", key.peerId)
          .where("end_seq", "=", key.endSeq)
          .execute();
      }
    });
  }

  async readConversation(
    peerId: number,
    endSeq: number,
  ): Promise<ConversationObservation | undefined> {
    const row = await this.db
      .selectFrom("memory_conversation_observations")
      .selectAll()
      .where("peer_id", "=", peerId)
      .where("end_seq", "=", endSeq)
      .executeTakeFirst();
    if (!row) return undefined;
    return {
      peerId: row.peer_id,
      endSeq: row.end_seq,
      startSeq: row.start_seq,
      ts: row.ts,
      summary: row.summary,
      reflected: Boolean(row.reflected),
      messages: parseJson(row.messages_json),
    };
  }

  async readGroupReflection(
    peerId: number,
  ): Promise<GroupReflection | undefined> {
    const row = await this.db
      .selectFrom("memory_group_reflections")
      .selectAll()
      .where("peer_id", "=", peerId)
      .executeTakeFirst();
    return row
      ? {
          peerId: row.peer_id,
          updatedAt: row.updated_at,
          facts: parseJson(row.facts_json),
          basedOn: parseJson(row.based_on_json),
          version: row.version,
        }
      : undefined;
  }

  async writeGroupReflection(reflection: GroupReflection): Promise<void> {
    await this.db
      .insertInto("memory_group_reflections")
      .values({
        peer_id: reflection.peerId,
        updated_at: reflection.updatedAt,
        facts_json: JSON.stringify(reflection.facts),
        based_on_json: JSON.stringify(reflection.basedOn),
        version: reflection.version,
      })
      .onConflict((conflict) =>
        conflict.column("peer_id").doUpdateSet({
          updated_at: reflection.updatedAt,
          facts_json: JSON.stringify(reflection.facts),
          based_on_json: JSON.stringify(reflection.basedOn),
          version: reflection.version,
        }),
      )
      .execute();
  }

  async writeGroupReflectionAndMark(
    reflection: GroupReflection,
    keys: { peerId: number; endSeq: number }[],
  ): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await transaction
        .insertInto("memory_group_reflections")
        .values({
          peer_id: reflection.peerId,
          updated_at: reflection.updatedAt,
          facts_json: JSON.stringify(reflection.facts),
          based_on_json: JSON.stringify(reflection.basedOn),
          version: reflection.version,
        })
        .onConflict((conflict) =>
          conflict.column("peer_id").doUpdateSet({
            updated_at: reflection.updatedAt,
            facts_json: JSON.stringify(reflection.facts),
            based_on_json: JSON.stringify(reflection.basedOn),
            version: reflection.version,
          }),
        )
        .execute();
      for (const conversation of keys) {
        await transaction
          .updateTable("memory_conversation_observations")
          .set({ reflected: 1 })
          .where("peer_id", "=", conversation.peerId)
          .where("end_seq", "=", conversation.endSeq)
          .execute();
      }
    });
  }

  async listAllReflections(): Promise<ReflectionEntry[]> {
    const rows = await this.db
      .selectFrom("memory_person_reflections")
      .select([
        "scope_key",
        "scope",
        "peer_id",
        "sender_id",
        "updated_at",
        "facts_json",
      ])
      .orderBy("updated_at", "desc")
      .execute();
    return rows.map((row) => ({
      key: row.scope_key,
      kind: "person",
      scope: row.scope as ReflectionScope,
      senderId: row.sender_id,
      peerId: row.peer_id ?? undefined,
      scene:
        row.scope === "per_session" && row.peer_id != null
          ? row.peer_id === row.sender_id
            ? "friend"
            : "group"
          : undefined,
      updatedAt: row.updated_at,
      factCount: parseJson<MemoryFact[]>(row.facts_json).length,
    }));
  }

  async readReflectionByKey(
    key: string,
  ): Promise<MemoryReflection | undefined> {
    const row = await this.db
      .selectFrom("memory_person_reflections")
      .selectAll()
      .where("scope_key", "=", key)
      .executeTakeFirst();
    return row
      ? {
          senderId: row.sender_id,
          updatedAt: row.updated_at,
          facts: parseJson(row.facts_json),
          basedOn: parseJson(row.based_on_json),
          version: row.version,
        }
      : undefined;
  }

  async writeReflectionFacts(
    key: string,
    facts: MemoryFact[],
  ): Promise<boolean> {
    const result = await this.db
      .updateTable("memory_person_reflections")
      .set({ facts_json: JSON.stringify(facts), updated_at: Date.now() })
      .where("scope_key", "=", key)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  async deleteReflectionByKey(key: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom("memory_person_reflections")
      .where("scope_key", "=", key)
      .executeTakeFirst();
    return Number(result.numDeletedRows) > 0;
  }

  async listAllGroupReflections(): Promise<ReflectionEntry[]> {
    const rows = await this.db
      .selectFrom("memory_group_reflections")
      .select(["peer_id", "updated_at", "facts_json"])
      .orderBy("updated_at", "desc")
      .execute();
    return rows.map((row) => ({
      key: String(row.peer_id),
      kind: "group",
      peerId: row.peer_id,
      scene: "group",
      updatedAt: row.updated_at,
      factCount: parseJson<MemoryFact[]>(row.facts_json).length,
    }));
  }

  async writeGroupReflectionFacts(
    peerId: number,
    facts: MemoryFact[],
  ): Promise<boolean> {
    const result = await this.db
      .updateTable("memory_group_reflections")
      .set({ facts_json: JSON.stringify(facts), updated_at: Date.now() })
      .where("peer_id", "=", peerId)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  async deleteGroupReflectionByKey(peerId: number): Promise<boolean> {
    const result = await this.db
      .deleteFrom("memory_group_reflections")
      .where("peer_id", "=", peerId)
      .executeTakeFirst();
    return Number(result.numDeletedRows) > 0;
  }

  async counts(): Promise<MemoryTableCounts> {
    const count = async (table: keyof MemoryDatabase) => {
      const row = await this.db
        .selectFrom(table)
        .select(({ fn }) => fn.countAll<number>().as("count"))
        .executeTakeFirstOrThrow();
      return Number(row.count);
    };
    return {
      observations: await count("memory_interaction_observations"),
      conversations: await count("memory_conversation_observations"),
      personReflections: await count("memory_person_reflections"),
      groupReflections: await count("memory_group_reflections"),
    };
  }

  async hasCompletedLegacyImport(sourceDir: string): Promise<boolean> {
    return Boolean(
      await this.db
        .selectFrom("memory_legacy_imports")
        .select("source_dir")
        .where("source_dir", "=", sourceDir)
        .where("errors_json", "=", "[]")
        .executeTakeFirst(),
    );
  }

  async recordLegacyImport(
    sourceDir: string,
    backupDir: string,
    counts: MemoryTableCounts,
    errors: readonly string[],
  ): Promise<void> {
    await this.db
      .insertInto("memory_legacy_imports")
      .values({
        source_dir: sourceDir,
        backup_dir: backupDir,
        completed_at: Date.now(),
        counts_json: JSON.stringify(counts),
        errors_json: JSON.stringify(errors),
      })
      .onConflict((conflict) =>
        conflict.column("source_dir").doUpdateSet({
          backup_dir: backupDir,
          completed_at: Date.now(),
          counts_json: JSON.stringify(counts),
          errors_json: JSON.stringify(errors),
        }),
      )
      .execute();
  }
}
