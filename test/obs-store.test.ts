import { describe, expect, it } from "vitest";
import { Obs, ObsStore } from "../src/obs/index.js";

describe("observability store control events", () => {
  it("replays deletion tombstones after a client disconnect", () => {
    const store = new ObsStore();
    const obs = new Obs(store);
    obs.emit({
      type: "run.start",
      runId: "gone",
      scene: "group",
      peerId: 1,
      senderId: 2,
      userName: "Alice",
      input: "hello",
    });
    const snapshotSeq = 0;

    expect(obs.deleteRun("gone")).toBe(true);

    expect(obs.eventsSince(snapshotSeq)).toEqual([
      expect.objectContaining({ type: "run.delete", runId: "gone", seq: 1 }),
    ]);
    expect(obs.getRun("gone")).toBeUndefined();
  });

  it("does not emit a tombstone or touch persistence for an unknown run", () => {
    const store = new ObsStore();
    const obs = new Obs(store);
    let deleted = "";
    obs.setDeleteHandler((runId) => {
      deleted = runId;
    });

    expect(obs.deleteRun("missing")).toBe(false);
    expect(deleted).toBe("");
    expect(obs.eventsSince(-1)).toEqual([]);
  });
});
