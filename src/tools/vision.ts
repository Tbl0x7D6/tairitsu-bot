import { tool, type ToolSet } from "ai";
import { generateText, type LanguageModel } from "ai";
import { z } from "zod";
import type { QQContext } from "./types.js";
import type { HandleRegistry } from "../util/handle-registry.js";

/** Default question for image description when agent doesn't provide a specific question. */
const DEFAULT_QUESTION =
  "Describe this image in detail: objects, text, people, scene, and other key information.";

/**
 * Image understanding tool: use a vision model to describe an image.
 *
 * Data flow: handle (e.g. i1) → registry.resolve for resource_id →
 * get_resource_temp_url for temp download URL → fetch bytes → base64 → vision model.
 *
 * Uses base64 rather than passing URLs directly: the tool downloads itself,
 * avoiding dependency on Tencent CDN temporary URL reachability from the vision model server.
 */
export function createDescribeImageTool(
  qq: QQContext,
  registry: HandleRegistry,
  visionModel: LanguageModel,
): ToolSet {
  return {
    describe_image: tool({
      description:
        "用视觉大模型看懂一张图片并描述其内容。" +
        '参数 imageId 从消息上下文 <image id=""/> 卡片原样照抄（如 i2）。' +
        "可选 question 聚焦提问（如「图里有几个人」「识别图里的文字」），不传则给完整描述。" +
        "只在用户发了图片、且你需要知道图片内容才能回答时才调用。",
      inputSchema: z.object({
        imageId: z
          .string()
          .describe('图片句柄（从 <image id=""/> 卡片原样照抄，如 i2）'),
        question: z
          .string()
          .optional()
          .describe(
            "聚焦提问（如「识别图里的文字」「图里是什么动物」），不传则给完整描述",
          ),
      }),
      execute: async ({ imageId, question }) => {
        // Resolve handle → resource_id; clear error for unknown/wrong-type handles
        const entry = registry.resolve(imageId);
        if (!entry) {
          return {
            ok: false,
            error: `上下文中没有该句柄：${imageId}（从 <image id=.../> 原样照抄）`,
          };
        }
        if (entry.kind !== "image") {
          return {
            ok: false,
            error: `${imageId} 不是图片句柄（是 ${entry.kind}），无法理解`,
          };
        }
        const resourceId = entry.rawId;

        try {
          // resource_id → temporary download URL
          const { url } = await qq.client.get_resource_temp_url({
            resource_id: resourceId,
          });
          // Download image bytes
          const res = await fetch(url, { redirect: "follow" });
          if (!res.ok) {
            return { ok: false, error: `下载图片失败 HTTP ${res.status}` };
          }
          const buf = Buffer.from(await res.arrayBuffer());
          const mediaType =
            (res.headers.get("content-type") ?? undefined) || "image/jpeg";

          // Feed to vision model
          const { text } = await generateText({
            model: visionModel,
            messages: [
              {
                role: "user",
                content: [
                  { type: "image", image: buf, mediaType },
                  {
                    type: "text",
                    text: question?.trim() || DEFAULT_QUESTION,
                  },
                ],
              },
            ],
            temperature: 0.3,
            maxOutputTokens: 1024,
          });

          return { ok: true, description: text.trim() };
        } catch (e) {
          const raw = e instanceof Error ? e.message : String(e);
          return { ok: false, error: `图片理解失败：${raw}` };
        }
      },
    }),
  };
}
