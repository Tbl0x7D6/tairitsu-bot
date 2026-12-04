import { generateText, tool, type LanguageModel, type ToolSet } from "ai";
import { z } from "zod";
import type { MessageResources } from "../preprocess/resources.js";

/** Default question for image description when agent doesn't provide a specific question. */
const DEFAULT_QUESTION =
  "Describe this image in detail: objects, text, people, scene, and other key information.";
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/**
 * Identify the image format from its magic bytes.
 *
 * The temp URL comes from the protocol side, so it can answer 200 with an expired/HTML
 * error page, and its `content-type` cannot be trusted either. Sniffing the bytes is the
 * only way to be sure the vision model receives an image instead of silently getting text.
 */
export function detectImageMediaType(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x8950_4e47)
    return "image/png";
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return "image/jpeg";
  const head = bytes.subarray(0, 12).toString("latin1");
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a"))
    return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP")
    return "image/webp";
  if (head.startsWith("BM")) return "image/bmp";
  if (head.slice(4, 8) === "ftyp") {
    const brand = head.slice(8, 12);
    if (brand === "avif") return "image/avif";
    if (brand === "heic" || brand === "heix" || brand === "mif1")
      return "image/heic";
  }
  return undefined;
}

/** Model label for diagnostics; registry IDs are plain strings. */
function modelLabel(model: LanguageModel): string {
  return typeof model === "string" ? model : model.modelId;
}

/**
 * Image understanding tool: use a vision model to describe an image.
 *
 * Data flow: official image resource ID → resource URL → fetch bytes → file part → vision model.
 *
 * Uses bytes rather than passing URLs directly: the tool downloads itself,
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
          const contentType = res.headers.get("content-type");
          const mediaType = detectImageMediaType(buf);
          if (!mediaType || buf.length === 0) {
            return {
              ok: false,
              error:
                `图片地址返回的不是图片内容（Content-Type: ${contentType ?? "未知"}，${buf.length} 字节），` +
                "链接可能已过期或需要鉴权",
            };
          }

          // Feed image bytes to the vision model. `file` parts are the AI SDK 7 way to
          // attach media (`image` parts are deprecated); providers with vision support
          // turn this into an `image_url` / inline image block.
          const { text, warnings } = await generateText({
            model: visionModel,
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "file",
                    data: buf,
                    mediaType,
                    filename: `image.${mediaType.split("/")[1] ?? "img"}`,
                  },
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

          // A provider without vision support drops the media part instead of failing,
          // which would otherwise be reported as a description of an image it never saw.
          const dropped = (warnings ?? []).some(
            (w) =>
              w.type === "unsupported" && /image|file|media/i.test(w.feature),
          );
          if (dropped) {
            return {
              ok: false,
              error:
                `视觉模型「${modelLabel(visionModel)}」不接受图片输入，图片被丢弃（模型只收到文字）。` +
                "请把 ai.aliases.vision（或 ai.providers 中该模型）改为支持视觉的模型，如 zhipu/glm-4v-flash。",
            };
          }

          const description = text.trim();
          if (!description) {
            return { ok: false, error: "视觉模型没有返回描述内容" };
          }
          return { ok: true, description };
        } catch (e) {
          const raw = e instanceof Error ? e.message : String(e);
          return { ok: false, error: `图片理解失败：${raw}` };
        }
      },
    }),
  };
}
