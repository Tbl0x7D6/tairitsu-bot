import type {
  MemoryFact,
  ReflectionEntry,
  ReflectionFacts,
} from "./contracts.js";
import { requestJson } from "./http.js";

export function createMemoryApi(fetcher: typeof fetch = globalThis.fetch) {
  return {
    listReflections(signal?: AbortSignal) {
      return requestJson<ReflectionEntry[]>(
        fetcher,
        "/api/memory/reflections",
        { signal },
      );
    },
    listGroups(signal?: AbortSignal) {
      return requestJson<ReflectionEntry[]>(fetcher, "/api/memory/groups", {
        signal,
      });
    },
    reflection(key: string, signal?: AbortSignal) {
      return requestJson<ReflectionFacts>(
        fetcher,
        `/api/memory/reflections/${encodeURIComponent(key)}`,
        { signal },
      );
    },
    group(peerId: number, signal?: AbortSignal) {
      return requestJson<ReflectionFacts>(
        fetcher,
        `/api/memory/groups/${peerId}`,
        { signal },
      );
    },
    updateReflection(key: string, facts: MemoryFact[]) {
      return replaceFacts(
        fetcher,
        `/api/memory/reflections/${encodeURIComponent(key)}`,
        facts,
      );
    },
    updateGroup(peerId: number, facts: MemoryFact[]) {
      return replaceFacts(fetcher, `/api/memory/groups/${peerId}`, facts);
    },
    deleteReflection(key: string) {
      return requestJson<{ deleted: boolean }>(
        fetcher,
        `/api/memory/reflections/${encodeURIComponent(key)}`,
        { method: "DELETE" },
      );
    },
    deleteGroup(peerId: number) {
      return requestJson<{ deleted: boolean }>(
        fetcher,
        `/api/memory/groups/${peerId}`,
        { method: "DELETE" },
      );
    },
  };
}

function replaceFacts(fetcher: typeof fetch, url: string, facts: MemoryFact[]) {
  return requestJson<{ ok: boolean }>(fetcher, url, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ facts }),
  });
}
