import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonlLog } from "../src/obs/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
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
});
