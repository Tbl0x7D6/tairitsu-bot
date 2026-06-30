import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { MemoryConfig } from "../config.js";
import type {
  MemoryObservation,
  MemoryReflection,
  ObsIndexEntry,
  ObsKey,
  ConversationObservation,
  ConversationObsIndexEntry,
  GroupReflection,
  MemoryFact,
  ReflectionEntry,
  ReflectionScope,
} from "./types.js";

/**
 * Memory persistence + in-memory index layer.
 *
 * Storage:
 *   observations/<peerId>/<seq>.json     one per trigger (interaction, key = peerId+seq)
 *   conversations/<peerId>/<endSeq>.json  passive group-chat observation (conversation, key = peerId+endSeq)
 *   reflections/<key>.json               sender reflection（key = senderId | peerId_senderId）
 *   groups/<peerId>.json                 group reflection (group portrait)
 *
 * In-memory index (rebuilt by scanning directories at startup; updated synchronously at runtime):
 *   bySender: senderId -> ObsIndexEntry[]           interaction, inject/reflect zero file reads
 *   byPeerConv: peerId -> ConversationObsIndexEntry[] conversation, inject/group-reflect zero file reads
 *
 * scopeMode: per_session (default) scopes inject/reflect to current peer;
 *            global does not limit by peer (merge memories for the same person across scenes).
 */
export class MemoryStore {
  private readonly obsDir: string;
  private readonly refDir: string;
  private readonly convDir: string;
  private readonly groupDir: string;
  private bySender = new Map<number, ObsIndexEntry[]>();
  private byPeerConv = new Map<number, ConversationObsIndexEntry[]>();

  constructor(private readonly config: MemoryConfig) {
    this.obsDir = join(config.storageDir, "observations");
    this.refDir = join(config.storageDir, "reflections");
    this.convDir = join(config.storageDir, "conversations");
    this.groupDir = join(config.storageDir, "groups");
  }

  /** Scan observations/ + conversations/ at startup to rebuild in-memory index. Idempotent. */
  start(): void {
    mkdirSync(this.obsDir, { recursive: true });
    mkdirSync(this.refDir, { recursive: true });
    mkdirSync(this.convDir, { recursive: true });
    mkdirSync(this.groupDir, { recursive: true });
    this.bySender.clear();
    this.byPeerConv.clear();
    this.scanObservations();
    this.scanConversations();
  }

  private scanObservations(): void {
    if (!existsSync(this.obsDir)) return;
    for (const peerDir of readdirSync(this.obsDir, { withFileTypes: true })) {
      if (!peerDir.isDirectory()) continue;
      const peerId = Number(peerDir.name);
      if (!Number.isFinite(peerId)) continue;
      for (const f of readdirSync(join(this.obsDir, peerDir.name))) {
        if (!f.endsWith(".json")) continue;
        const seq = Number(f.slice(0, -5));
        if (!Number.isFinite(seq)) continue;
        try {
          const obs = JSON.parse(
            readFileSync(join(this.obsDir, peerDir.name, f), "utf-8"),
          ) as MemoryObservation;
          this.index({
            peerId: obs.peerId,
            seq: obs.seq,
            senderId: obs.senderId,
            senderName: obs.senderName,
            scene: obs.scene,
            ts: obs.ts,
            summary: obs.summary,
            reflected: obs.reflected,
          });
        } catch {
          /* corrupted files skipped; don't block startup */
        }
      }
    }
  }

  private scanConversations(): void {
    if (!existsSync(this.convDir)) return;
    for (const peerDir of readdirSync(this.convDir, { withFileTypes: true })) {
      if (!peerDir.isDirectory()) continue;
      const peerId = Number(peerDir.name);
      if (!Number.isFinite(peerId)) continue;
      for (const f of readdirSync(join(this.convDir, peerDir.name))) {
        if (!f.endsWith(".json")) continue;
        const endSeq = Number(f.slice(0, -5));
        if (!Number.isFinite(endSeq)) continue;
        try {
          const c = JSON.parse(
            readFileSync(join(this.convDir, peerDir.name, f), "utf-8"),
          ) as ConversationObservation;
          this.indexConv({
            peerId: c.peerId,
            endSeq: c.endSeq,
            startSeq: c.startSeq,
            ts: c.ts,
            summary: c.summary,
            reflected: c.reflected,
          });
        } catch {
          /* corrupted file skipped */
        }
      }
    }
  }

  private index(e: ObsIndexEntry): void {
    let arr = this.bySender.get(e.senderId);
    if (!arr) {
      arr = [];
      this.bySender.set(e.senderId, arr);
    }
    arr.push(e);
    arr.sort((a, b) => a.ts - b.ts);
  }

  private indexConv(e: ConversationObsIndexEntry): void {
    let arr = this.byPeerConv.get(e.peerId);
    if (!arr) {
      arr = [];
      this.byPeerConv.set(e.peerId, arr);
    }
    arr.push(e);
    arr.sort((a, b) => a.ts - b.ts);
  }

  private obsPath(peerId: number, seq: number): string {
    return join(this.obsDir, String(peerId), `${seq}.json`);
  }

  private reflectionPath(senderId: number, peerId: number): string {
    const key =
      this.config.scopeMode === "global"
        ? String(senderId)
        : `${peerId}_${senderId}`;
    return join(this.refDir, `${key}.json`);
  }

  /** Scope filter: per_session limits to peerId, global doesn't limit. */
  private inScope(e: ObsIndexEntry, peerId: number): boolean {
    return this.config.scopeMode === "global" ? true : e.peerId === peerId;
  }

  writeObservation(obs: MemoryObservation): void {
    mkdirSync(join(this.obsDir, String(obs.peerId)), { recursive: true });
    writeFileSync(this.obsPath(obs.peerId, obs.seq), JSON.stringify(obs));
    this.index({
      peerId: obs.peerId,
      seq: obs.seq,
      senderId: obs.senderId,
      senderName: obs.senderName,
      scene: obs.scene,
      ts: obs.ts,
      summary: obs.summary,
      reflected: obs.reflected,
    });
  }

  /** Batch mark as reflected (update file + index). */
  markReflected(keys: ObsKey[]): void {
    for (const { peerId, seq } of keys) {
      const path = this.obsPath(peerId, seq);
      let obs: MemoryObservation;
      try {
        obs = JSON.parse(readFileSync(path, "utf-8")) as MemoryObservation;
      } catch {
        continue;
      }
      obs.reflected = true;
      writeFileSync(path, JSON.stringify(obs));
      const arr = this.bySender.get(obs.senderId);
      if (arr) {
        const hit = arr.find((e) => e.peerId === peerId && e.seq === seq);
        if (hit) hit.reflected = true;
      }
    }
  }

  /** For inject: unreflected entries within scope, latest limit (ts descending). */
  unreflected(
    senderId: number,
    peerId: number,
    limit: number,
  ): ObsIndexEntry[] {
    const arr = this.bySender.get(senderId) ?? [];
    return arr
      .filter((e) => this.inScope(e, peerId) && !e.reflected)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit);
  }

  /** For reflect: all observations within scope (recomputation overwrite). ts ascending. */
  allInScope(senderId: number, peerId: number): ObsIndexEntry[] {
    const arr = this.bySender.get(senderId) ?? [];
    return arr
      .filter((e) => this.inScope(e, peerId))
      .sort((a, b) => a.ts - b.ts);
  }

  unreflectedCount(senderId: number, peerId: number): number {
    const arr = this.bySender.get(senderId) ?? [];
    return arr.filter((e) => this.inScope(e, peerId) && !e.reflected).length;
  }

  hasObservation(peerId: number, seq: number): boolean {
    return existsSync(this.obsPath(peerId, seq));
  }

  /** For recall tool: read full observation (including transcript). */
  readFull(peerId: number, seq: number): MemoryObservation | undefined {
    try {
      return JSON.parse(
        readFileSync(this.obsPath(peerId, seq), "utf-8"),
      ) as MemoryObservation;
    } catch {
      return undefined;
    }
  }

  readReflection(
    senderId: number,
    peerId: number,
  ): MemoryReflection | undefined {
    try {
      return JSON.parse(
        readFileSync(this.reflectionPath(senderId, peerId), "utf-8"),
      ) as MemoryReflection;
    } catch {
      return undefined;
    }
  }

  writeReflection(ref: MemoryReflection, peerId: number): void {
    writeFileSync(
      this.reflectionPath(ref.senderId, peerId),
      JSON.stringify(ref),
    );
  }

  // Conversation / group reflection

  private convPath(peerId: number, endSeq: number): string {
    return join(this.convDir, String(peerId), `${endSeq}.json`);
  }

  private groupReflectionPath(peerId: number): string {
    return join(this.groupDir, `${peerId}.json`);
  }

  writeConversation(c: ConversationObservation): void {
    mkdirSync(join(this.convDir, String(c.peerId)), { recursive: true });
    writeFileSync(this.convPath(c.peerId, c.endSeq), JSON.stringify(c));
    this.indexConv({
      peerId: c.peerId,
      endSeq: c.endSeq,
      startSeq: c.startSeq,
      ts: c.ts,
      summary: c.summary,
      reflected: c.reflected,
    });
  }

  /** For inject: unreflected conversations for this group, latest limit (ts descending). */
  unreflectedConversations(
    peerId: number,
    limit: number,
  ): ConversationObsIndexEntry[] {
    const arr = this.byPeerConv.get(peerId) ?? [];
    return arr
      .filter((e) => !e.reflected)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit);
  }

  /** For group-reflect: all conversations for this group (recomputation overwrite). ts ascending. */
  allConversationsInPeer(peerId: number): ConversationObsIndexEntry[] {
    const arr = this.byPeerConv.get(peerId) ?? [];
    return [...arr].sort((a, b) => a.ts - b.ts);
  }

  unreflectedConversationCount(peerId: number): number {
    const arr = this.byPeerConv.get(peerId) ?? [];
    return arr.filter((e) => !e.reflected).length;
  }

  /** Batch mark conversations as reflected (update file + index). */
  markConversationsReflected(keys: { peerId: number; endSeq: number }[]): void {
    for (const { peerId, endSeq } of keys) {
      const path = this.convPath(peerId, endSeq);
      let c: ConversationObservation;
      try {
        c = JSON.parse(readFileSync(path, "utf-8")) as ConversationObservation;
      } catch {
        continue;
      }
      c.reflected = true;
      writeFileSync(path, JSON.stringify(c));
      const arr = this.byPeerConv.get(peerId);
      if (arr) {
        const hit = arr.find((e) => e.endSeq === endSeq);
        if (hit) hit.reflected = true;
      }
    }
  }

  readConversation(
    peerId: number,
    endSeq: number,
  ): ConversationObservation | undefined {
    try {
      return JSON.parse(
        readFileSync(this.convPath(peerId, endSeq), "utf-8"),
      ) as ConversationObservation;
    } catch {
      return undefined;
    }
  }

  readGroupReflection(peerId: number): GroupReflection | undefined {
    try {
      return JSON.parse(
        readFileSync(this.groupReflectionPath(peerId), "utf-8"),
      ) as GroupReflection;
    } catch {
      return undefined;
    }
  }

  writeGroupReflection(ref: GroupReflection): void {
    writeFileSync(this.groupReflectionPath(ref.peerId), JSON.stringify(ref));
  }

  // Memory management: manual editing (shared by HTTP / future QQ commands).
  // Reflections are read from disk on-demand (no in-memory index), so edits/deletes take effect
  // immediately (next inject picks up the new value). All operations use stable keys,
  // treating per_session (peerId_senderId) and global (senderId) keys uniformly.

  /** List all person reflection entries (summary only). */
  listAllReflections(): ReflectionEntry[] {
    if (!existsSync(this.refDir)) return [];
    const out: ReflectionEntry[] = [];
    for (const f of readdirSync(this.refDir)) {
      if (!f.endsWith(".json")) continue;
      const key = f.slice(0, -5);
      let scope: ReflectionScope;
      let senderId: number | undefined;
      let peerId: number | undefined;
      const underscore = key.indexOf("_");
      if (underscore > 0) {
        // per_session: peerId_senderId
        scope = "per_session";
        peerId = Number(key.slice(0, underscore));
        senderId = Number(key.slice(underscore + 1));
      } else {
        // global: senderId
        scope = "global";
        senderId = Number(key);
      }
      if (!Number.isFinite(senderId)) continue;
      let factCount = 0;
      let updatedAt = 0;
      try {
        const ref = JSON.parse(
          readFileSync(join(this.refDir, f), "utf-8"),
        ) as MemoryReflection;
        factCount = ref.facts?.length ?? 0;
        updatedAt = ref.updatedAt ?? 0;
      } catch {
        continue;
      }
      // Scene tag (only inferrable for per_session): friend scene when peerId == senderId (the other QQ).
      const scene =
        scope === "per_session" && peerId !== undefined
          ? peerId === senderId
            ? "friend"
            : "group"
          : undefined;
      out.push({
        key,
        kind: "person",
        scope,
        senderId,
        peerId,
        scene,
        updatedAt,
        factCount,
      });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Read full person reflection by key (including all facts). */
  readReflectionByKey(key: string): MemoryReflection | undefined {
    try {
      return JSON.parse(
        readFileSync(join(this.refDir, `${key}.json`), "utf-8"),
      ) as MemoryReflection;
    } catch {
      return undefined;
    }
  }

  /** Overwrite person reflection facts by key (preserve senderId/basedOn/version, bump updatedAt). */
  writeReflectionFacts(key: string, facts: MemoryFact[]): boolean {
    const ref = this.readReflectionByKey(key);
    if (!ref) return false;
    ref.facts = facts;
    ref.updatedAt = Date.now();
    writeFileSync(join(this.refDir, `${key}.json`), JSON.stringify(ref));
    return true;
  }

  /** Delete person reflection by key. Returns whether deletion succeeded. */
  deleteReflectionByKey(key: string): boolean {
    const path = join(this.refDir, `${key}.json`);
    try {
      if (existsSync(path)) {
        unlinkSync(path);
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  /** List all group reflection entries (summary). */
  listAllGroupReflections(): ReflectionEntry[] {
    if (!existsSync(this.groupDir)) return [];
    const out: ReflectionEntry[] = [];
    for (const f of readdirSync(this.groupDir)) {
      if (!f.endsWith(".json")) continue;
      const peerId = Number(f.slice(0, -5));
      if (!Number.isFinite(peerId)) continue;
      let factCount = 0;
      let updatedAt = 0;
      try {
        const ref = JSON.parse(
          readFileSync(join(this.groupDir, f), "utf-8"),
        ) as GroupReflection;
        factCount = ref.facts?.length ?? 0;
        updatedAt = ref.updatedAt ?? 0;
      } catch {
        continue;
      }
      out.push({
        key: String(peerId),
        kind: "group",
        peerId,
        scene: "group",
        updatedAt,
        factCount,
      });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Overwrite group reflection facts (bump updatedAt). */
  writeGroupReflectionFacts(peerId: number, facts: MemoryFact[]): boolean {
    const ref = this.readGroupReflection(peerId);
    if (!ref) return false;
    ref.facts = facts;
    ref.updatedAt = Date.now();
    writeFileSync(this.groupReflectionPath(peerId), JSON.stringify(ref));
    return true;
  }

  /** Delete group reflection. */
  deleteGroupReflectionByKey(peerId: number): boolean {
    const path = this.groupReflectionPath(peerId);
    try {
      if (existsSync(path)) {
        unlinkSync(path);
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }
}
