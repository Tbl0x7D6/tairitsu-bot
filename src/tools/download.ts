import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { QQContext } from "./types.js";
import type { RunScope } from "../sandbox/manager.js";
import type { MessageResources } from "../preprocess/resources.js";

type FileResource = NonNullable<ReturnType<MessageResources["file"]>>;
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

/** Extract the safe filename, stripping path separators and control chars to prevent escape from /workspace. */
function sanitizeName(name: string): string {
  const base =
    name
      .replace(/^[\\/]+/, "")
      .split(/[\\/]/)
      .pop() ?? name;
  return base.replace(/[\x00-\x1f]/g, "_") || "download";
}

/**
 * Check if an error is a transient failure worth retrying:
 * - Protocol oidb timeouts (e.g. Oidb(cmd=e37, svc=1200) ... time out)
 * - Any timeout-message retcode
 * - Network interruptions (fetch failed / terminated / ECONNRESET)
 * Uses string matching rather than error classes, since fraq client throws plain Error.
 */
export function isTransientError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /(\bretcode\s*154\b|time[\s-]?out|timed[\s-]?out|econnreset|fetch failed|terminated|socket hang up|etimedout)/i.test(
    msg,
  );
}

/**
 * Retry with exponential backoff: only for transient errors, max attempts (including first).
 * Waits baseMs * 2^(n-1) after each failure. Non-transient errors are thrown immediately.
 * Default: 3 attempts / 300ms base (total ~900ms extra wait, covers typical transient jitter).
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  attempts = 3,
  baseMs = 300,
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (!isTransientError(e) || i === attempts - 1) throw e;
      await new Promise((r) => setTimeout(r, baseMs * 2 ** i));
    }
  }
  throw lastErr;
}

/**
 * Translate raw protocol/network errors into model-friendly error messages.
 * Transient failures get a "retry later" hint; unrecoverable errors retain technical details.
 */
export function describeDownloadError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  if (/private_file.*file_hash|缺少 file_hash/i.test(raw)) {
    return "私聊文件缺少 file_hash，无法获取下载链接";
  }
  if (isTransientError(e)) {
    return `协议端获取文件链接超时或网络瞬时中断（QQ 服务端抖动，可稍后重试）`;
  }
  return `下载失败：${raw}`;
}

/**
 * Get download URL based on scene: group files use file_id; private files need additional file_hash.
 * Extracted as a standalone function for testability (no Docker dependency).
 */
export async function resolveDownloadUrl(
  qq: QQContext,
  file: FileResource,
): Promise<string> {
  if (qq.scene === "group" && qq.groupId != null) {
    const r = await qq.client.get_group_file_download_url({
      group_id: qq.groupId,
      file_id: file.file_id,
    });
    return r.download_url;
  }
  // friend: peerId is the other party's QQ; private-chat file download requires file_hash
  if (!file.file_hash) {
    throw new Error("私聊文件缺少 file_hash，无法获取下载链接");
  }
  const r = await qq.client.get_private_file_download_url({
    user_id: qq.peerId,
    file_id: file.file_id,
    file_hash: file.file_hash,
  });
  return r.download_url;
}

/**
 * Download a file from the current session into the sandbox container's /workspace.
 * File is written to the host workspace directory (bind-mounted to container /workspace).
 */
export function createDownloadFileTool(
  qq: QQContext,
  scope: RunScope,
  resources: MessageResources,
): ToolSet {
  return {
    download_file: tool({
      description:
        "把当前会话里某个文件下载到沙箱 /workspace，保留原文件名，之后可用 read/bash 处理。" +
        '参数 fileId 从消息上下文 <file id="fileN"> 原样照抄（如 file2）。' +
        "只在用户让你处理/分析某个收到的文件时才调用。",
      inputSchema: z.object({
        fileId: z
          .string()
          .describe('附件资源 ID（从 <file id="fileN"> 原样照抄）'),
      }),
      execute: async ({ fileId }) => {
        const file = resources.file(fileId);
        if (!file) {
          return {
            ok: false,
            error: `上下文中没有该文件资源：${fileId}（从 <file id=...> 原样照抄）`,
          };
        }
        try {
          // Both URL fetch and file download wrapped in retry: protocol oidb timeouts / network interruptions are transient,
          // retrying within the tool is much faster and saves tokens compared to full-turn LLM retry.
          const url = await withRetry(() => resolveDownloadUrl(qq, file));
          const res = await withRetry(() => fetch(url, { redirect: "follow" }));
          if (!res.ok) {
            return { ok: false, error: `下载失败 HTTP ${res.status}` };
          }
          const buf = await readBoundedResponse(res, MAX_DOWNLOAD_BYTES);
          const sandbox = await scope.getSandbox();
          const name = sanitizeName(file.file_name);
          // Host workspace dir bind-mounted to container /workspace: writing to host = visible in container
          await writeFile(join(sandbox.workspaceHostPath, name), buf);
          return {
            ok: true,
            path: `${sandbox.workspaceContainerPath}/${name}`,
            fileName: name,
            fileSize: buf.length,
          };
        } catch (e) {
          return { ok: false, error: describeDownloadError(e) };
        }
      },
    }),
  };
}

async function readBoundedResponse(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const contentLength = response.headers.get("content-length");
  const declared = contentLength === null ? NaN : Number(contentLength);
  if (Number.isFinite(declared) && declared > maxBytes)
    throw new Error(`文件超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB 限制`);
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error(
          `文件超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB 限制`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}
