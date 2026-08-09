import type { TakumiService } from "@fraqjs/plugin-takumi";
import { describe, expect, it, vi } from "vitest";
import { renderMemoryCards } from "../src/ui/memory-card.js";
import type { MemoryItem } from "../src/memory/types.js";

function item(id: number, content: string): MemoryItem {
  return {
    id,
    ownerType: "person",
    ownerKey: "qq:42",
    content,
    visibilitySessionKey: "group:100",
    pinned: true,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe("memory card", () => {
  it("lets Takumi derive content height so the final row cannot be clipped", async () => {
    const renderHtml = vi.fn().mockResolvedValue(Buffer.from("png"));
    const takumi = { renderHtml } as unknown as TakumiService;

    await renderMemoryCards({
      takumi,
      title: "Memory",
      subtitle: "2 / 15 · 当前群可见",
      items: [
        item(1, "短内容"),
        item(2, "这是一段会自动换行的中文内容。".repeat(12)),
      ],
    });

    expect(renderHtml).toHaveBeenCalledOnce();
    const [html, options] = renderHtml.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(html.startsWith("<div")).toBe(true);
    expect(html).not.toContain("height:100%");
    expect(html).not.toContain("border-radius");
    expect(options).toMatchObject({ width: 1000, devicePixelRatio: 1 });
    expect(options).not.toHaveProperty("height");
  });
});
