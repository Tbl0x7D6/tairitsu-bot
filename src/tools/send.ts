import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { seg } from "@fraqjs/fraq";
import { constants, createWriteStream } from "node:fs";
import { mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  isAbsolute,
  join,
  normalize,
  relative,
  sep,
} from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import type { QQContext } from "./types.js";
import type { DockerSandbox } from "../sandbox/docker.js";
import type { RunScope } from "../sandbox/manager.js";

interface StagedFile {
  uri: string;
  cleanup: () => Promise<void>;
}

function isContained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== "..");
}

/**
 * Copy a regular /workspace file to a host-private staging directory.
 *
 * Opening first and checking the resulting fd target closes the symlink/rename
 * race between validating a model-controlled path and handing it to the QQ
 * adapter as a file:// URI.
 */
async function stageWorkspaceFile(
  sandbox: DockerSandbox,
  containerPath: string,
): Promise<StagedFile> {
  const prefix = normalize(sandbox.workspaceContainerPath);
  const normalizedPath = normalize(containerPath);
  if (!isAbsolute(containerPath) || !isContained(prefix, normalizedPath)) {
    throw new Error("path is outside /workspace");
  }

  const rel = relative(prefix, normalizedPath);
  if (!rel) throw new Error("path is not a regular file");

  const workspaceRoot = await realpath(sandbox.workspaceHostPath);
  const candidate = join(workspaceRoot, rel);
  const source = await open(
    candidate,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  let stageDir: string | undefined;
  try {
    const [sourceInfo, openedPath] = await Promise.all([
      source.stat(),
      realpath(`/proc/self/fd/${source.fd}`),
    ]);
    if (!sourceInfo.isFile() || !isContained(workspaceRoot, openedPath)) {
      throw new Error("path is not a workspace regular file");
    }

    stageDir = await mkdtemp(join(tmpdir(), "sakiko-send-"));
    const stagedPath = join(stageDir, basename(normalizedPath));
    await pipeline(
      source.createReadStream({ autoClose: false }),
      createWriteStream(stagedPath, { flags: "wx", mode: 0o600 }),
    );
    return {
      uri: pathToFileURL(stagedPath).href,
      cleanup: () => rm(stageDir!, { recursive: true, force: true }),
    };
  } catch (error) {
    if (stageDir) await rm(stageDir, { recursive: true, force: true });
    throw error;
  } finally {
    await source.close();
  }
}

/**
 * Send sandbox-generated artifacts (images/files) back to QQ.
 * Only regular files contained in the bound workspace are staged for file:// references.
 */
export function createSendTools(qq: QQContext, scope: RunScope): ToolSet {
  const sendSegments = async (segments: ReturnType<typeof seg.image>[]) => {
    if (qq.scene === "group" && qq.groupId != null) {
      await qq.client.send_group_message({
        group_id: qq.groupId,
        message: segments,
      });
    } else {
      await qq.client.send_private_message({
        user_id: qq.senderId,
        message: segments,
      });
    }
  };

  return {
    send_image: tool({
      description:
        "把沙箱 /workspace 下生成的图片发到当前会话。path 为容器内路径，如 /workspace/chart.png",
      inputSchema: z.object({
        path: z.string().describe("容器内图片路径"),
        summary: z.string().optional().describe("图片说明（可选）"),
      }),
      execute: async ({ path, summary }) => {
        const sandbox = await scope.getSandbox();
        let staged: StagedFile;
        try {
          staged = await stageWorkspaceFile(sandbox, path);
        } catch {
          return {
            error: `文件不可发送（仅支持 /workspace 内普通文件）: ${path}`,
          };
        }
        try {
          await sendSegments([
            seg.image(staged.uri, summary ? { summary } : undefined),
          ]);
          return { sent: true, path };
        } finally {
          await staged.cleanup();
        }
      },
    }),

    send_file: tool({
      description: "把沙箱 /workspace 下生成的文件作为群文件/私聊文件发出",
      inputSchema: z.object({
        path: z.string().describe("容器内文件路径"),
        fileName: z
          .string()
          .optional()
          .describe("展示文件名（默认取路径末段）"),
      }),
      execute: async ({ path, fileName }) => {
        const sandbox = await scope.getSandbox();
        let staged: StagedFile;
        try {
          staged = await stageWorkspaceFile(sandbox, path);
        } catch {
          return {
            error: `文件不可发送（仅支持 /workspace 内普通文件）: ${path}`,
          };
        }
        const name = fileName ?? path.slice(path.lastIndexOf("/") + 1);
        try {
          if (qq.scene === "group" && qq.groupId != null) {
            await qq.client.upload_group_file({
              group_id: qq.groupId,
              parent_folder_id: "/",
              file_uri: staged.uri,
              file_name: name,
            });
          } else {
            await qq.client.upload_private_file({
              user_id: qq.senderId,
              file_uri: staged.uri,
              file_name: name,
            });
          }
          return { sent: true, fileName: name };
        } finally {
          await staged.cleanup();
        }
      },
    }),
  };
}
