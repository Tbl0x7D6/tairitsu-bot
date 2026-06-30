import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { QQContext } from "./types.js";
import type { RunScope } from "../sandbox/manager.js";
import type { HandleRegistry } from "../util/handle-registry.js";
import type { FileMeta } from "../util/segments.js";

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
  meta: FileMeta,
): Promise<string> {
  if (qq.scene === "group" && qq.groupId != null) {
    const r = await qq.client.get_group_file_download_url({
      group_id: qq.groupId,
      file_id: meta.fileId,
    });
    return r.download_url;
  }
  // friend: peerId is the other party's QQ; private-chat file download requires file_hash
  if (!meta.fileHash) {
    throw new Error("私聊文件缺少 file_hash，无法获取下载链接");
  }
  const r = await qq.client.get_private_file_download_url({
    user_id: qq.peerId,
    file_id: meta.fileId,
    file_hash: meta.fileHash,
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
  registry: HandleRegistry,
): ToolSet {
  return {
    download_file: tool({
      description:
        "把当前会话里某个文件下载到沙箱 /workspace，保留原文件名，之后可用 read/bash 处理。" +
        '参数 fileId 从消息上下文 <file id=""/> 卡片原样照抄（如 d2）。' +
        "只在用户让你处理/分析某个收到的文件时才调用。",
      inputSchema: z.object({
        fileId: z
          .string()
          .describe('附件句柄（从 <file id=""/> 卡片原样照抄，如 d2）'),
      }),
      execute: async ({ fileId }) => {
        // Handle → raw file_id + meta (including private hash); clear error for unknown/type-mismatch,
        // prevents model from retrying with wrong handle types (f3/i1 etc.)
        const entry = registry.resolve(fileId);
        if (!entry) {
          return {
            ok: false,
            error: `上下文中没有该句柄：${fileId}（从 <file id=.../> 原样照抄）`,
          };
        }
        if (entry.kind !== "file" || !entry.meta) {
          return {
            ok: false,
            error: `${fileId} 不是文件句柄（是 ${entry.kind}），无法下载`,
          };
        }
        const meta = entry.meta;
        try {
          // Both URL fetch and file download wrapped in retry: protocol oidb timeouts / network interruptions are transient,
          // retrying within the tool is much faster and saves tokens compared to full-turn LLM retry.
          const url = await withRetry(() => resolveDownloadUrl(qq, meta));
          const res = await withRetry(() => fetch(url, { redirect: "follow" }));
          if (!res.ok) {
            return { ok: false, error: `下载失败 HTTP ${res.status}` };
          }
          const buf = Buffer.from(await res.arrayBuffer());
          const sandbox = await scope.getSandbox();
          const name = sanitizeName(meta.fileName);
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
