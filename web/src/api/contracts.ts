import type {
  ObsEvent,
  ObsRun,
  PromptPart,
  Scene,
  SerializedPromptMessage,
} from "../../../src/obs/events.js";
import type { MemoryFact, ReflectionEntry } from "../../../src/memory/types.js";

export type {
  MemoryFact,
  ObsEvent,
  ObsRun,
  PromptPart,
  ReflectionEntry,
  Scene,
  SerializedPromptMessage,
};

export type RunSummary = Pick<
  ObsRun,
  | "runId"
  | "startedAt"
  | "endedAt"
  | "scene"
  | "peerId"
  | "senderId"
  | "userName"
  | "input"
  | "ok"
> & {
  eventCount: number;
};

export interface Snapshot {
  runs: RunSummary[];
  seq: number;
}

export interface ReflectionFacts {
  facts: MemoryFact[];
}

export interface DeleteRunResponse {
  deleted: boolean;
  runId: string;
}

export interface BulkDeleteResponse {
  deleted: number;
  requested: number;
}
