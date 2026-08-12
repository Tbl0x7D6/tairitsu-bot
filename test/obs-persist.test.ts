import {
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JsonlLog, loadDir, purgeExpired } from "../src/obs/index.js";
import { deleteLog } from "../src/obs/persist.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
  vi.restoreAllMocks();
});

it("returns run IDs removed by TTL cleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "tairitsu-obs-ttl-"));
  tempDirs.push(root);
  const file = join(root, "expired-run.jsonl");
  await writeFile(file, "{}\n");
  const old = new Date(Date.now() - 3 * 86_400_000);
  await utimes(file, old, old);

  expect(purgeExpired(root, 1)).toEqual(["expired-run"]);
});

describe("observability persistence", () => {
  it("loads only the newest events within explicit replay limits", async () => {
    const root = await mkdtemp(join(tmpdir(), "tairitsu-obs-replay-"));
    tempDirs.push(root);
    const lines = Array.from({ length: 6 }, (_, seq) =>
      JSON.stringify({
        type: "run.finish",
        runId: "bounded",
        ok: true,
        durationMs: 1,
        ts: seq,
        seq,
      }),
    );
    await writeFile(join(root, "bounded.jsonl"), `${lines.join("\n")}\n`);

    expect(
      loadDir(root, { maxBytes: 1_000_000, maxEvents: 2 }).map(
        (event) => event.seq,
      ),
    ).toEqual([4, 5]);
  });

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
