/**
 * Memory system type definitions.
 */

export type MemoryScene = "group" | "friend";

/** Stable logical key for an observation. */
export interface ObsKey {
  peerId: number;
  seq: number;
}

/** Compact raw flow: 3 types of entries distilled from one run's event stream. */
export type CompactTranscript = TranscriptEntry[];

export type TranscriptEntry =
  | { k: "input"; text: string }
  | {
      k: "tool";
      name: string;
      input: unknown;
      result: string;
      ok: boolean;
      ms: number;
    }
  | { k: "reply"; text: string };

/** Structured output of buildMemorySection: used for system prompt text assembly and memory.inject event display. */
export interface MemorySectionData {
  section: string;
  /** Sender-level reflection facts (about the current speaker). */
  facts: MemoryFact[];
  /** Sender-level unreflected interaction observations. */
  observations: { ts: number; summary: string }[];
  /** Peer-level group reflection facts (group scene only). */
  groupFacts?: MemoryFact[];
  /** Peer-level unreflected conversation observations (group scene only). */
  groupObservations?: { ts: number; summary: string }[];
}

/** One observation per trigger. Key = (peerId, seq). */
export interface MemoryObservation {
  /** For cross-reference: corresponding obs raw flow filename prefix. */
  runId: string;
  peerId: number;
  seq: number;
  senderId: number;
  senderName: string;
  scene: MemoryScene;
  /** Trigger timestamp (ms). */
  ts: number;
  /** Flash summary: "X asked Y, I did Z". */
  summary: string;
  /** Whether already consumed by reflection. */
  reflected: boolean;
  transcript: CompactTranscript;
}

/**
 * A structured memory fact: content + occurrence time (unix ms).
 *
 * ts is sourced from the observation date (annotated by model during reflect), representing when the fact occurred;
 * For stable facts spanning multiple observations, the most relevant one is chosen. renderMemory renders as date="YYYY-MM-DD".
 */
export interface MemoryFact {
  text: string;
  ts: number;
}

/** Lightweight observation index entry (minus transcript + runId). Used by inject/reflect, zero file reads. */
export interface ObsIndexEntry {
  peerId: number;
  seq: number;
  senderId: number;
  senderName: string;
  scene: MemoryScene;
  ts: number;
  summary: string;
  reflected: boolean;
}

/** One reflection per speaker (+ scope). */
export interface MemoryReflection {
  senderId: number;
  updatedAt: number;
  /** Extracted core facts, ≤ maxFactsPerUser. */
  facts: MemoryFact[];
  /** Consumed observation keys ("peerId:seq"), for traceability. */
  basedOn: string[];
  version: number;
}

// Group chat observation (conversation / group reflection)

/** A single raw message in a conversation observation (lightweight copy for durability + traceability). */
export interface ConvMessage {
  senderId: number;
  senderName: string;
  content: string;
  seq: number;
  ts: number;
}

/**
 * One passive group-chat observation: summary after accumulating a batch of group messages. Key = (peerId, endSeq).
 * Parallel to but independent from interaction MemoryObservation — no runId, no transcript, multiple speakers.
 */
export interface ConversationObservation {
  peerId: number;
  /** Last message seq in batch, serves as stable logical key (monotonic, sortable). */
  endSeq: number;
  /** First message seq in batch (traceability range). */
  startSeq: number;
  /** Timestamp corresponding to endSeq (ms). */
  ts: number;
  /** Flash summary: "what the group talked about during this period". */
  summary: string;
  reflected: boolean;
  /** Lightweight raw copies of the messages in this batch. */
  messages: ConvMessage[];
}

/** Lightweight conversation observation index entry (minus messages). */
export interface ConversationObsIndexEntry {
  peerId: number;
  endSeq: number;
  startSeq: number;
  ts: number;
  summary: string;
  reflected: boolean;
}

/** One group reflection per group (group portrait). */
export interface GroupReflection {
  peerId: number;
  updatedAt: number;
  facts: MemoryFact[];
  /** Consumed conversation keys ("peerId:endSeq"). */
  basedOn: string[];
  version: number;
}

// Memory management list entries (shared by HTTP and future QQ commands).
// Produced by the Memory facade, not exposed directly from file structure.

/** Scope dimension: granularity of person memory (per-session member / global cross-scene). */
export type ReflectionScope = "per_session" | "global";

/**
 * A memory list entry (person or group). Summary only for display, no full facts.
 *
 * key is the stable on-disk key (also used for edit/delete): person per_session is "peerId_senderId",
 * global is "senderId"; group is "peerId". scopeMode determines which key format new memories use,
 * but list/edit/delete treats both key types uniformly (historical data may span scopes).
 */
export interface ReflectionEntry {
  /** On-disk filename (minus .json). Passed back as-is for edit/delete. */
  key: string;
  kind: "person" | "group";
  /** Granularity of person memory ownership. Always undefined for group entries. */
  scope?: ReflectionScope;
  /** Person: the QQ number being remembered. Group: undefined. */
  senderId?: number;
  /** Group: group number. Person per_session: owning scene peer; global: undefined. */
  peerId?: number;
  /** Scene label: group / friend. Person per_session inferred from peerId==senderId; global: undefined. */
  scene?: MemoryScene;
  updatedAt: number;
  factCount: number;
}
