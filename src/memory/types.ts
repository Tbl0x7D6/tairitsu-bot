/** Long-term memory belongs either to a QQ person or to a group session. */
export type MemoryOwnerType = "person" | "session";
export type MemoryScene = "group" | "friend";

/** `*` means the item can follow its owner across sessions. */
export const GLOBAL_VISIBILITY = "*";

export interface MemoryItem {
  id: number;
  ownerType: MemoryOwnerType;
  ownerKey: string;
  content: string;
  sourceSessionKey?: string;
  sourceMessageSeq?: number;
  visibilitySessionKey: string;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryPerson {
  senderId: number;
  senderName: string;
}

export interface InjectedPersonMemory extends MemoryPerson {
  items: MemoryItem[];
}

export interface MemorySectionData {
  section: string;
  sessionKey?: string;
  sessionItems: MemoryItem[];
  people: InjectedPersonMemory[];
}

export type MemoryEditOperation =
  | { op: "add"; content: string }
  | { op: "update"; id: number; content: string }
  | { op: "delete"; id: number };

export interface MemoryPatchResult {
  changed: number;
  items: MemoryItem[];
}

/** Dashboard list projection, grouped by one memory owner. */
export interface MemoryOwnerEntry {
  key: string;
  ownerType: MemoryOwnerType;
  ownerKey: string;
  personId?: number;
  peerId?: number;
  updatedAt: number;
  itemCount: number;
}

export interface ReplaceMemoryItem {
  id?: number;
  content: string;
  pinned?: boolean;
  visibilitySessionKey?: string;
}

export class MemoryRevisionConflictError extends Error {
  constructor() {
    super("memory owner changed since it was loaded");
    this.name = "MemoryRevisionConflictError";
  }
}

export function personOwnerKey(personId: number): string {
  return `qq:${personId}`;
}

export function groupSessionKey(peerId: number): string {
  return `group:${peerId}`;
}

export function friendSessionKey(personId: number): string {
  return `friend:${personId}`;
}

export function parseOwnerNumber(
  key: string,
  prefix: string,
): number | undefined {
  if (!key.startsWith(prefix)) return undefined;
  const value = Number(key.slice(prefix.length));
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
