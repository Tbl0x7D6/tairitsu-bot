import type {
  MemoryItems,
  MemoryOwnerEntry,
  ReplaceMemoryItem,
} from "./contracts.js";
import { requestJson } from "./http.js";

export function createMemoryApi(fetcher: typeof fetch = globalThis.fetch) {
  const ownerUrl = (ownerType: "person" | "session", ownerKey: string) =>
    `/api/memory/owners/${ownerType}/${encodeURIComponent(ownerKey)}`;
  return {
    listOwners(ownerType?: "person" | "session", signal?: AbortSignal) {
      const query = ownerType ? `?type=${ownerType}` : "";
      return requestJson<MemoryOwnerEntry[]>(
        fetcher,
        `/api/memory/owners${query}`,
        { signal },
      );
    },
    owner(
      ownerType: "person" | "session",
      ownerKey: string,
      signal?: AbortSignal,
    ) {
      return requestJson<MemoryItems>(fetcher, ownerUrl(ownerType, ownerKey), {
        signal,
      });
    },
    replaceOwner(
      ownerType: "person" | "session",
      ownerKey: string,
      items: ReplaceMemoryItem[],
      revision: number,
    ) {
      return requestJson<{ ok: boolean; revision: number }>(
        fetcher,
        ownerUrl(ownerType, ownerKey),
        {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            "if-match": String(revision),
          },
          body: JSON.stringify({ items }),
        },
      );
    },
    deleteOwner(ownerType: "person" | "session", ownerKey: string) {
      return requestJson<{ deleted: boolean }>(
        fetcher,
        ownerUrl(ownerType, ownerKey),
        { method: "DELETE" },
      );
    },
  };
}
