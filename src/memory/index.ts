import type { MemoryConfig } from "../config.js";
import { buildMemorySection } from "./inject.js";
import { MemoryStore } from "./store.js";
import type {
  MemoryEditOperation,
  MemoryOwnerEntry,
  MemoryOwnerType,
  MemoryPatchResult,
  MemoryPerson,
  MemoryScene,
  MemorySectionData,
  ReplaceMemoryItem,
} from "./types.js";
import { friendSessionKey, groupSessionKey, personOwnerKey } from "./types.js";

export interface MemoryDeps {
  config: MemoryConfig;
  store: MemoryStore;
}

/** Direct long-term memory facade plus a best-effort per-session maintenance queue. */
export class Memory {
  private readonly tails = new Map<number, Promise<void>>();

  constructor(private readonly deps: MemoryDeps) {}

  buildSection(
    peerId: number,
    scene: MemoryScene,
    people: MemoryPerson[],
  ): Promise<MemorySectionData | undefined> {
    return buildMemorySection({
      peerId,
      scene,
      people,
      store: this.deps.store,
      config: this.deps.config,
    });
  }

  editPerson(o: {
    personId: number;
    operations: MemoryEditOperation[];
    scene: MemoryScene;
    peerId: number;
    triggerSeq: number;
  }): Promise<MemoryPatchResult> {
    const sessionKey =
      o.scene === "group"
        ? groupSessionKey(o.peerId)
        : friendSessionKey(o.peerId);
    return this.deps.store.patchOwner(
      "person",
      personOwnerKey(o.personId),
      o.operations,
      {
        sourceSessionKey: sessionKey,
        sourceMessageSeq: o.triggerSeq,
        // Learned person facts stay in their source session unless manually promoted.
        visibilitySessionKey: sessionKey,
      },
    );
  }

  editSession(o: {
    peerId: number;
    triggerSeq: number;
    operations: MemoryEditOperation[];
  }): Promise<MemoryPatchResult> {
    const sessionKey = groupSessionKey(o.peerId);
    return this.deps.store.patchOwner("session", sessionKey, o.operations, {
      sourceSessionKey: sessionKey,
      sourceMessageSeq: o.triggerSeq,
      visibilitySessionKey: sessionKey,
    });
  }

  readPersonForGroup(personId: number, peerId: number) {
    return this.deps.store.readOwner("person", personOwnerKey(personId), {
      visibilitySessionKey: groupSessionKey(peerId),
    });
  }

  readSessionForGroup(peerId: number) {
    const sessionKey = groupSessionKey(peerId);
    return this.deps.store.readOwner("session", sessionKey, {
      visibilitySessionKey: sessionKey,
    });
  }

  editPersonManually(o: {
    personId: number;
    peerId: number;
    triggerSeq: number;
    operations: MemoryEditOperation[];
  }): Promise<MemoryPatchResult> {
    const sessionKey = groupSessionKey(o.peerId);
    return this.deps.store.patchOwnerManually(
      "person",
      personOwnerKey(o.personId),
      o.operations,
      {
        sourceSessionKey: sessionKey,
        sourceMessageSeq: o.triggerSeq,
        visibilitySessionKey: sessionKey,
      },
    );
  }

  editSessionManually(o: {
    peerId: number;
    triggerSeq: number;
    operations: MemoryEditOperation[];
  }): Promise<MemoryPatchResult> {
    const sessionKey = groupSessionKey(o.peerId);
    return this.deps.store.patchOwnerManually(
      "session",
      sessionKey,
      o.operations,
      {
        sourceSessionKey: sessionKey,
        sourceMessageSeq: o.triggerSeq,
        visibilitySessionKey: sessionKey,
      },
    );
  }

  /** Serialize maintenance for one QQ peer without blocking unrelated sessions. */
  enqueueMaintenance(peerId: number, task: () => Promise<void>): Promise<void> {
    const previous = this.tails.get(peerId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(task);
    this.tails.set(peerId, current);
    const cleanup = () => {
      if (this.tails.get(peerId) === current) this.tails.delete(peerId);
    };
    // Do not create a detached rejecting promise (Promise.finally would do so).
    void current.then(cleanup, cleanup);
    return current;
  }

  async drainMaintenance(): Promise<void> {
    await Promise.allSettled([...this.tails.values()]);
  }

  listOwners(ownerType?: MemoryOwnerType): Promise<MemoryOwnerEntry[]> {
    return this.deps.store.listOwners(ownerType);
  }

  readOwner(ownerType: MemoryOwnerType, ownerKey: string) {
    return this.deps.store.readOwner(ownerType, ownerKey);
  }

  replaceOwner(
    ownerType: MemoryOwnerType,
    ownerKey: string,
    items: ReplaceMemoryItem[],
    expectedRevision?: number,
  ): Promise<void> {
    return this.deps.store.replaceOwner(
      ownerType,
      ownerKey,
      items,
      expectedRevision,
    );
  }

  deleteOwner(ownerType: MemoryOwnerType, ownerKey: string): Promise<boolean> {
    return this.deps.store.deleteOwner(ownerType, ownerKey);
  }
}
