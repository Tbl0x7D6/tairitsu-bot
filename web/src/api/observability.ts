import type {
  BulkDeleteResponse,
  DeleteRunResponse,
  ObsRun,
  Snapshot,
} from "./contracts.js";
import { requestJson } from "./http.js";

export function createObservabilityApi(fetcher: typeof fetch) {
  return {
    snapshot(signal?: AbortSignal) {
      return requestJson<Snapshot>(fetcher, "/api/snapshot", { signal });
    },
    run(runId: string, signal?: AbortSignal) {
      return requestJson<ObsRun>(
        fetcher,
        `/api/runs/${encodeURIComponent(runId)}`,
        { signal },
      );
    },
    deleteRun(runId: string) {
      return requestJson<DeleteRunResponse>(
        fetcher,
        `/api/runs/${encodeURIComponent(runId)}`,
        { method: "DELETE" },
      );
    },
    deleteRuns(runIds: string[]) {
      return requestJson<BulkDeleteResponse>(fetcher, "/api/runs", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runIds }),
      });
    },
  };
}
