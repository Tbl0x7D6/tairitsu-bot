import type { Tool, ToolSet } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWebSearchTool,
  searchWeb,
  type WebSearchToolOptions,
} from "../src/tools/web-search.js";

const options: WebSearchToolOptions = {
  apiKey: "test-key",
  baseURL: "https://api.deepseek.com/",
  model: "deepseek-v4-flash",
  maxResults: 5,
  maxOutputTokens: 1500,
  timeoutMs: 1000,
};

type ExecutableTool = Tool & {
  execute: (input: unknown, options?: unknown) => Promise<unknown>;
};

function execute(tools: ToolSet, name: string, input: unknown) {
  const selected = tools[name] as ExecutableTool;
  return selected.execute(input, { toolCallId: "test-call", messages: [] });
}

afterEach(() => vi.restoreAllMocks());

describe("DeepSeek web search tool", () => {
  it("calls the Responses API with forced web_search and parses output items", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          output: [
            { type: "web_search_call", status: "completed" },
            {
              type: "message",
              content: [
                {
                  type: "output_text",
                  text: JSON.stringify({
                    results: [
                      {
                        title: "标题",
                        url: "custom://example/resource",
                        content: "摘要",
                      },
                    ],
                  }),
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    await expect(searchWeb("测试查询", 1, options)).resolves.toEqual([
      { title: "标题", url: "custom://example/resource", content: "摘要" },
    ]);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.deepseek.com/responses");
    expect(init?.headers).toMatchObject({ authorization: "Bearer test-key" });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: "deepseek-v4-flash",
      tools: [{ type: "web_search" }],
      tool_choice: { type: "web_search" },
      input: "测试查询",
    });
  });

  it("returns a model-friendly error without throwing from tool execution", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
      }),
    );
    const result = await execute(createWebSearchTool(options), "search_web", {
      query: "近期新闻",
    });
    expect(result).toEqual({
      ok: false,
      query: "近期新闻",
      error: "DeepSeek 搜索请求失败（HTTP 429）：rate limited",
    });
  });

  it("does not call the API when the key is missing", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    await expect(
      searchWeb("测试", 1, { ...options, apiKey: undefined }),
    ).rejects.toThrow("未配置 DeepSeek 搜索 API key");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
