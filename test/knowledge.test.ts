import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool, ToolSet } from "ai";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeBase, stripUrls } from "../src/knowledge/index.js";
import { createKnowledgeSearchTool } from "../src/tools/knowledge.js";
import { createFixedModel, createTestConfig, GROUP_ID } from "./fixtures.js";

type ExecutableTool = Tool & {
  execute: (input: unknown, options?: unknown) => Promise<unknown>;
};

const tempDirs: string[] = [];

function writeKnowledge(records: unknown[]): string {
  const directory = mkdtempSync(join(tmpdir(), "sakiko-knowledge-store-"));
  tempDirs.push(directory);
  const path = join(directory, "chunks.jsonl");
  writeFileSync(
    path,
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
  );
  return path;
}

async function execute(tools: ToolSet, input: unknown): Promise<unknown> {
  const selected = tools.search_knowledge as ExecutableTool | undefined;
  if (!selected?.execute) throw new Error("search_knowledge is not executable");
  return selected.execute(input, {
    toolCallId: "knowledge-test",
    messages: [],
  });
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("generic knowledge store", () => {
  it("ranks keyword matches and strips every URL from returned fields", () => {
    const path = writeKnowledge([
      {
        id: "dining",
        title: "[校园食堂](https://example.invalid/dining)",
        headings: ["观畴园", "营业时间 https://example.invalid/hours"],
        text: "观畴园晚餐开放到 19:00，详情见 www.example.invalid/menu。",
      },
      {
        id: "library",
        title: "图书馆",
        headings: ["开放时间"],
        text: "图书馆晚上开放。",
      },
    ]);
    const base = KnowledgeBase.load("campus", path);

    const results = base.search(["观畴园", "营业时间"], 2);

    expect(results[0]).toMatchObject({
      title: "校园食堂",
      headings: ["观畴园", "营业时间"],
      text: expect.stringContaining("19:00"),
    });
    expect(JSON.stringify(results)).not.toMatch(/https?:\/\/|www\./i);
  });

  it("uses the configured tool description and never exposes source URLs", async () => {
    const path = writeKnowledge([
      {
        id: "one",
        title: "校园卡",
        headings: ["补办"],
        text: "补办说明：https://example.invalid/card",
      },
    ]);
    const base = KnowledgeBase.load("campus", path);
    const description = "只在需要校园办事资料时检索";
    const tools = createKnowledgeSearchTool({
      base,
      description,
      maxResults: 3,
    });

    expect(tools.search_knowledge?.description).toBe(description);
    const result = await execute(tools, { keywords: ["校园卡", "补办"] });
    expect(result).toMatchObject({
      results: [
        {
          title: "校园卡",
          section: "补办",
          content: expect.stringContaining("补办说明"),
        },
      ],
    });
    expect(JSON.stringify(result)).not.toMatch(/https?:\/\/|www\./i);
  });

  it("rejects a group selection that references an unknown base", () => {
    expect(() =>
      createTestConfig(createFixedModel(), {
        sessions: {
          [GROUP_ID]: {
            enabled: true,
            knowledge: { base: "missing" },
          },
        },
        knowledge: { bases: {} },
      }),
    ).toThrow('references unknown base "missing"');
  });

  it("rejects duplicate chunk identifiers", () => {
    const duplicate = {
      id: "same",
      title: "标题",
      headings: [],
      text: "正文",
    };
    const path = writeKnowledge([duplicate, duplicate]);

    expect(() => KnowledgeBase.load("duplicate", path)).toThrow(
      'duplicate chunk id "same"',
    );
  });
});

describe("URL sanitization", () => {
  it("keeps labels while removing markdown, angle, and bare targets", () => {
    expect(
      stripUrls(
        "看[手册](https://example.invalid/a)、<https://example.invalid/b>和 www.example.invalid/c",
      ),
    ).toBe("看手册、和");
  });
});
