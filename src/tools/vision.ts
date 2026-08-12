import { tool, type ToolSet } from "ai";
import { generateText, type LanguageModel } from "ai";
import { z } from "zod";
import type { MessageResources } from "../preprocess/resources.js";

/** Default question for image description when agent doesn't provide a specific question. */
const DEFAULT_QUESTION =
  "Describe this image in detail: objects, text, people, scene, and other key information.";
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/**
 * Image understanding tool: use a vision model to describe an image.
 *
 * Data flow: official image resource ID → resource URL → fetch bytes → base64 → vision model.
 *
 * Uses base64 rather than passing URLs directly: the tool downloads itself,
 * avoiding dependency on Tencent CDN temporary URL reachability from the vision model server.
 */
export function createDescribeImageTool(
  resources: MessageResources,
  visionModel: LanguageModel,
): ToolSet {
  return {
    describe_image: tool({
      description:
        "用视觉大模型看懂一张图片并描述其内容。" +
        '参数 imageId 从消息上下文 <image id="imageN"> 原样照抄（如 image2）。' +
        "可选 question 聚焦提问（如「图里有几个人」「识别图里的文字」），不传则给完整描述。" +
        "只在用户发了图片、且你需要知道图片内容才能回答时才调用。",
      inputSchema: z.object({
        imageId: z
          .string()
          .describe('图片资源 ID（从 <image id="imageN"> 原样照抄）'),
        question: z
          .string()
          .optional()
          .describe(
            "聚焦提问（如「识别图里的文字」「图里是什么动物」），不传则给完整描述",
          ),
      }),
      execute: async ({ imageId, question }) => {
        const resource = resources.resource(imageId);
        if (!resource) {
          return {
            ok: false,
            error: `上下文中没有该图片资源：${imageId}（从 <image id=...> 原样照抄）`,
          };
        }

        try {
          // Download image bytes
          const res = await fetch(resource.url, { redirect: "follow" });
          if (!res.ok) {
            return { ok: false, error: `下载图片失败 HTTP ${res.status}` };
          }
          const contentLength = res.headers.get("content-length");
          const declared = contentLength === null ? NaN : Number(contentLength);
          if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES)
            return { ok: false, error: "图片超过 20 MiB 限制" };
          if (!res.body) return { ok: false, error: "图片响应为空" };
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let size = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              size += value.byteLength;
              if (size > MAX_IMAGE_BYTES) {
                await reader.cancel();
                return { ok: false, error: "图片超过 20 MiB 限制" };
              }
              chunks.push(value);
            }
          } finally {
            reader.releaseLock();
          }
          const buf = Buffer.concat(chunks, size);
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
