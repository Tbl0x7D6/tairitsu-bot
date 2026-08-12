import type {
  ObsEvent,
  ObsRun,
  PromptPart,
  Scene,
  SerializedPromptMessage,
} from "../../../src/obs/events.js";
import type {
  MemoryItem,
  MemoryOwnerEntry,
  ReplaceMemoryItem,
} from "../../../src/memory/types.js";

export type {
  MemoryItem,
  MemoryOwnerEntry,
  ObsEvent,
  ObsRun,
  PromptPart,
  ReplaceMemoryItem,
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

export interface MemoryItems {
  items: MemoryItem[];
  revision: number;
}

export interface DeleteRunResponse {
  deleted: boolean;
  runId: string;
}

export interface BulkDeleteResponse {
  deleted: number;
  requested: number;
}
