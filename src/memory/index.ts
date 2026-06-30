import type { LanguageModel } from "ai";
import type { MemoryConfig } from "../config.js";
import type { Obs } from "../obs/index.js";
import type { ChatMessage } from "../preprocess/chat.js";
import { MemoryStore } from "./store.js";
import { buildObservation } from "./observe.js";
import { reflectForUser } from "./reflect.js";
import { buildMemorySection } from "./inject.js";
import { buildConversationObservation } from "./converse.js";
import { reflectGroup } from "./group-reflect.js";
import { ConversationTracker } from "./conversation-tracker.js";
import type {
  CompactTranscript,
  MemoryScene,
  MemorySectionData,
  ReflectionEntry,
  MemoryFact,
} from "./types.js";

export interface MemoryDeps {
  config: MemoryConfig;
  obs: Obs;
  /** Model alias resolver (injected by app.ts via this.ai.model.bind). */
  resolveModel: (alias: string) => LanguageModel;
}

export interface RecallResult {
  ok: boolean;
  observation?: {
    senderId: number;
    senderName: string;
    ts: number;
    summary: string;
  };
  transcript?: CompactTranscript;
  error?: string;
}

/**
 * Memory system top-level facade: wraps store + observe + reflect + inject + recall + conversation.
 * app.ts holds a singleton; observe/reflect/converse are fully async, never block replies, never throw.
 */
export class Memory {
  private readonly store: MemoryStore;
  private readonly convTracker: ConversationTracker;

  constructor(private readonly deps: MemoryDeps) {
    this.store = new MemoryStore(deps.config);
    // Conversation batch callback: summarize + write + check group reflection trigger.
    this.convTracker = new ConversationTracker(
      deps.config.conversation,
      (peerId, batch) => this.observeConversation(peerId, batch),
    );
  }

  /** Called at startup: scan directories and build indexes. */
  start(): void {
    this.store.start();
  }

  /** Build the injection section before a run. Returns undefined if no content. */
  buildSection(
    senderId: number,
    peerId: number,
    senderName: string,
    scene: MemoryScene,
  ): MemorySectionData | undefined {
    return buildMemorySection({
      senderId,
      peerId,
      senderName,
      scene,
      store: this.store,
      config: this.deps.config,
    });
  }

  /** Passive group-chat observation: accumulate every group message (triggered or not). Never throws. */
  onGroupMessage(peerId: number, msg: ChatMessage): void {
    this.convTracker.onMessage(peerId, msg);
  }

  /** Async after-run: generate interaction observation + check reflection trigger. Never throws. */
  async observe(runId: string, seq: number): Promise<void> {
    const { config, resolveModel } = this.deps;
    let model: LanguageModel;
    try {
      model = resolveModel(config.observationModel);
    } catch {
      return;
    }
    let built;
    try {
      built = await buildObservation({
        runId,
        seq,
        obs: this.deps.obs,
        model,
        config,
      });
    } catch {
      return;
    }
    if (!built) return;
    this.store.writeObservation(built);

    const count = this.store.unreflectedCount(built.senderId, built.peerId);
    if (count >= config.reflectThreshold) {
      void this.reflect(built.senderId, built.peerId);
    }
  }

  /** Conversation observation: summarize batch of group messages + write + check group reflection trigger. */
  private async observeConversation(
    peerId: number,
    batch: ChatMessage[],
  ): Promise<boolean> {
    const { config, resolveModel } = this.deps;
    let model: LanguageModel;
    try {
      model = resolveModel(config.conversation.model);
    } catch {
      return false;
    }
    try {
      const built = await buildConversationObservation({
        peerId,
        batch,
        model,
        config: config.conversation,
      });
      this.store.writeConversation(built);
      const count = this.store.unreflectedConversationCount(peerId);
      if (count >= config.conversation.reflectThreshold) {
        void this.reflectGroup(peerId);
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Reflect: recompute sender reflection for a user in a scope. Never throws. */
  async reflect(senderId: number, peerId: number): Promise<void> {
    const { config, resolveModel } = this.deps;
    let model: LanguageModel;
    try {
      model = resolveModel(config.reflectionModel);
    } catch {
      return;
    }
    try {
      await reflectForUser({
        senderId,
        peerId,
        store: this.store,
        model,
        config,
      });
    } catch {
      /* silent failure, retry next time */
    }
  }

  /** Group reflect: recompute group portrait. Never throws. */
  private async reflectGroup(peerId: number): Promise<void> {
    const { config, resolveModel } = this.deps;
    let model: LanguageModel;
    try {
      model = resolveModel(config.conversation.model);
    } catch {
      return;
    }
    try {
      await reflectGroup({
        peerId,
        store: this.store,
        model,
        config: config.conversation,
      });
    } catch {
      /* silent failure, retry next time */
    }
  }

  /** Recall tool: fetch interaction observation + transcript by (peerId, seq). */
  recall(peerId: number, seq: number): RecallResult {
    const obs = this.store.readFull(peerId, seq);
    if (!obs) return { ok: false, error: `没有 seq=${seq} 的记忆记录` };
    return {
      ok: true,
      observation: {
        senderId: obs.senderId,
        senderName: obs.senderName,
        ts: obs.ts,
        summary: obs.summary,
      },
      transcript: obs.transcript,
    };
  }

  // Memory management (manual editing): shared by HTTP and future QQ command transports.
  // Only reflection editing (the user's core need); observations/conversations are intermediate
  // artifacts that get overwritten on next reflect. Edits are silent, not in obs event stream.

  /** List all person reflection entries (summary only, no full facts). */
  listReflections(): ReflectionEntry[] {
    return this.store.listAllReflections();
  }

  /** Read full facts for a person reflection. */
  getReflection(key: string): { facts: MemoryFact[] } | undefined {
    const ref = this.store.readReflectionByKey(key);
    return ref ? { facts: ref.facts } : undefined;
  }

  /** Replace all facts for a person reflection (entire array submitted at once). */
  updateReflection(key: string, facts: MemoryFact[]): boolean {
    return this.store.writeReflectionFacts(key, facts);
  }

  /** Delete a person reflection. */
  deleteReflection(key: string): boolean {
    return this.store.deleteReflectionByKey(key);
  }

  /** List all group reflection entries (summary). */
  listGroupReflections(): ReflectionEntry[] {
    return this.store.listAllGroupReflections();
  }

  /** Read full facts for a group reflection. */
  getGroupReflection(peerId: number): { facts: MemoryFact[] } | undefined {
    const ref = this.store.readGroupReflection(peerId);
    return ref ? { facts: ref.facts } : undefined;
  }

  /** Replace all facts for a group reflection. */
  updateGroupReflection(peerId: number, facts: MemoryFact[]): boolean {
    return this.store.writeGroupReflectionFacts(peerId, facts);
  }

  /** Delete a group reflection. */
  deleteGroupReflection(peerId: number): boolean {
    return this.store.deleteGroupReflectionByKey(peerId);
  }
}
