import type { MemoryConfig } from "../config.js";
import type { MemoryStore } from "./store.js";
import type { MemoryFact, MemoryScene, MemorySectionData } from "./types.js";
import { renderMemory } from "../util/segments.js";

/**
 * Build the "things you remember" injection section for the system prompt.
 *
 * Group scene injects two layers (in order):
 *   1. peer-level (group reflection + unreflected conversation observations) — background, first
 *   2. sender-level (person reflection + unreflected interaction observations) — current speaker
 * Friend scene injects only sender-level.
 *
 * Returns undefined when there's no content (caller omits the entire section).
 */
export function buildMemorySection(o: {
  senderId: number;
  peerId: number;
  senderName: string;
  scene: MemoryScene;
  store: MemoryStore;
  config: MemoryConfig;
}): MemorySectionData | undefined {
  // Sender level (person)
  const reflection = o.store.readReflection(o.senderId, o.peerId);
  const observations = o.store
    .unreflected(o.senderId, o.peerId, o.config.injectMaxObservations)
    .map((e) => ({ ts: e.ts, summary: e.summary }));

  // Peer level (group portrait, group scene only)
  let groupFacts: MemoryFact[] | undefined;
  let groupObservations: { ts: number; summary: string }[] | undefined;
  if (o.scene === "group") {
    const groupReflection = o.store.readGroupReflection(o.peerId);
    if (groupReflection && groupReflection.facts.length > 0) {
      groupFacts = groupReflection.facts;
    }
    const convs = o.store.unreflectedConversations(
      o.peerId,
      o.config.conversation.injectMax,
    );
    if (convs.length > 0) {
      groupObservations = convs.map((e) => ({ ts: e.ts, summary: e.summary }));
    }
  }

  const facts = reflection?.facts ?? [];

  if (
    facts.length === 0 &&
    observations.length === 0 &&
    (!groupFacts || groupFacts.length === 0) &&
    (!groupObservations || groupObservations.length === 0)
  ) {
    return undefined;
  }

  const section = renderMemory({
    peerId: o.peerId,
    groupFacts,
    groupObservations,
    senderId: o.senderId,
    senderName: o.senderName,
    facts,
    observations,
  });

  return {
    section: `## 你记得的事\n${section}`,
    facts,
    observations,
    groupFacts,
    groupObservations,
  };
}
