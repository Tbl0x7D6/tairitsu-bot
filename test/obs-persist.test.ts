import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JsonlLog } from "../src/obs/index.js";
import { deleteLog } from "../src/obs/persist.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
  vi.restoreAllMocks();
});

describe("observability persistence", () => {
  it.skipIf(process.platform === "win32")(
    "creates private directories and event logs",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "tairitsu-obs-permissions-"));
      tempDirs.push(root);
      const dir = join(root, "obs");
      new JsonlLog(dir).append({
        type: "run.finish",
        runId: "permission-test",
        ok: true,
        durationMs: 1,
        ts: Date.now(),
        seq: 0,
      });

      expect((await stat(dir)).mode & 0o777).toBe(0o700);
      expect(
        (await stat(join(dir, "permission-test.jsonl"))).mode & 0o777,
      ).toBe(0o600);
    },
  );

  it("refuses run log paths that escape the persistence directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "tairitsu-obs-containment-"));
    tempDirs.push(root);
    const dir = join(root, "obs");
    const outside = join(root, "outside.jsonl");
    await writeFile(outside, "protected", "utf8");
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    new JsonlLog(dir).append({
      type: "run.finish",
      runId: "../outside",
      ok: true,
      durationMs: 1,
      ts: Date.now(),
      seq: 0,
    });

    expect(await readFile(outside, "utf8")).toBe("protected");
    expect(deleteLog(dir, "../outside")).toBe(false);
    expect(await readFile(outside, "utf8")).toBe("protected");
  });
});
