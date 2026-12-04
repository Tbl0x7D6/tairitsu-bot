import type { Tool, ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageResources } from "../src/preprocess/resources.js";
import {
  createDescribeImageTool,
  detectImageMediaType,
} from "../src/tools/vision.js";

// 1x1 PNG (real bytes: lets the tool verify the payload is an image)
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);
const HTML = Buffer.from("<html>expired</html>");

type ExecutableTool = Tool & {
  execute: (input: unknown, options?: unknown) => Promise<unknown>;
};

function execute(tools: ToolSet, input: unknown) {
  const selected = tools.describe_image as ExecutableTool;
  return selected.execute(input, { toolCallId: "test-call", messages: [] });
}

function resourcesWithImage(url = "https://example.invalid/image.png") {
  const resources = new MessageResources();
  resources.merge({ resources: { image1: { url } }, files: {}, forwards: {} });
  return resources;
}

function mockModel(
  options: {
    text?: string;
    warnings?: Array<{ type: "unsupported"; feature: string }>;
  } = {},
) {
  const calls: unknown[] = [];
  const model = new MockLanguageModelV4({
    provider: "test",
    modelId: "test-vision",
    doGenerate: async (callOptions) => {
      calls.push(callOptions);
      return {
        content: [{ type: "text" as const, text: options.text ?? "描述" }],
        finishReason: { unified: "stop" as const, raw: undefined },
        usage: {
          inputTokens: {
            total: 1,
            noCache: 1,
            cacheRead: 0,
            cacheWrite: 0,
          },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
          raw: undefined,
        },
        warnings: options.warnings ?? [],
      };
    },
  });
  return { model, calls };
}

function stubFetch(body: Buffer, contentType: string) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(new Uint8Array(body), {
      status: 200,
      headers: { "content-type": contentType },
    }),
  );
}

/** Collect every media part the provider actually received. */
function mediaParts(
  calls: unknown[],
): Array<{ type: string; mediaType: string }> {
  const parts: Array<{ type: string; mediaType: string }> = [];
  for (const call of calls) {
    const prompt = (call as { prompt?: Array<{ content: unknown[] }> }).prompt;
    for (const message of prompt ?? []) {
      if (!Array.isArray(message.content)) continue;
      for (const part of message.content) {
        const kind = (part as { type?: string }).type;
        if (kind === "file" || kind === "image") {
          parts.push(part as { type: string; mediaType: string });
        }
      }
    }
  }
  return parts;
}

afterEach(() => vi.restoreAllMocks());

describe("detectImageMediaType", () => {
  it("sniffs real bytes regardless of the content type", () => {
    expect(detectImageMediaType(PNG)).toBe("image/png");
  });

  it("rejects non-image payloads even when the header claims an image", () => {
    expect(detectImageMediaType(HTML)).toBeUndefined();
  });
});

describe("describe_image tool", () => {
  it("sends the image bytes to the vision model as media, not text", async () => {
    stubFetch(PNG, "application/octet-stream");
    const { model, calls } = mockModel({ text: "图里是一个红点" });

    const result = await execute(
      createDescribeImageTool(resourcesWithImage(), model),
      {
        imageId: "image1",
        question: "图里是什么",
      },
    );

    expect(result).toEqual({ ok: true, description: "图里是一个红点" });
    const parts = mediaParts(calls);
    expect(parts).toHaveLength(1);
    expect(parts[0]?.mediaType).toBe("image/png");
  });

  it("fails loudly when the URL returns a non-image page", async () => {
    stubFetch(HTML, "text/html");
    const { model, calls } = mockModel();

    const result = await execute(
      createDescribeImageTool(resourcesWithImage(), model),
      {
        imageId: "image1",
      },
    );

    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toMatch(/不是图片内容/);
    expect(calls).toHaveLength(0);
  });

  it("reports a model that silently drops the image instead of describing it", async () => {
    stubFetch(PNG, "image/png");
    const { model } = mockModel({
      warnings: [
        { type: "unsupported", feature: "user message part type: file" },
      ],
    });

    const result = await execute(
      createDescribeImageTool(resourcesWithImage(), model),
      {
        imageId: "image1",
      },
    );

    expect(result).toMatchObject({ ok: false });
    const error = (result as { error: string }).error;
    expect(error).toMatch(/不接受图片输入/);
    expect(error).toContain("test-vision");
  });

  it("rejects an unknown image id", async () => {
    const { model, calls } = mockModel();
    const result = await execute(
      createDescribeImageTool(resourcesWithImage(), model),
      {
        imageId: "image9",
      },
    );
    expect(result).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);
  });
});
