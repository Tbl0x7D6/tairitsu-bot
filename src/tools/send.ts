import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { seg } from "@fraqjs/fraq";
import { join } from "node:path";
import type { QQContext } from "./types.js";
import type { DockerSandbox } from "../sandbox/docker.js";
import type { RunScope } from "../sandbox/manager.js";

/**
 * Send sandbox-generated artifacts (images/files) back to QQ.
 * Container /workspace paths are mapped via bind mount to host workspaceHostPath for file:// references.
 */
export function createSendTools(qq: QQContext, scope: RunScope): ToolSet {
  const toHostUri = (sandbox: DockerSandbox, containerPath: string): string => {
    const prefix = sandbox.workspaceContainerPath; // /workspace
    const rel = containerPath.startsWith(prefix)
      ? containerPath.slice(prefix.length).replace(/^\//, "")
      : containerPath.replace(/^\//, "");
    return `file://${join(sandbox.workspaceHostPath, rel)}`;
  };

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
        if (!(await sandbox.pathExists(path)))
          return { error: `文件不存在: ${path}` };
        await sendSegments([
          seg.image(
            toHostUri(sandbox, path),
            summary ? { summary } : undefined,
          ),
        ]);
        return { sent: true, path };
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
        if (!(await sandbox.pathExists(path)))
          return { error: `文件不存在: ${path}` };
        const name = fileName ?? path.slice(path.lastIndexOf("/") + 1);
        const uri = toHostUri(sandbox, path);
        if (qq.scene === "group" && qq.groupId != null) {
          await qq.client.upload_group_file({
            group_id: qq.groupId,
            parent_folder_id: "/",
            file_uri: uri,
            file_name: name,
          });
        } else {
          await qq.client.upload_private_file({
            user_id: qq.senderId,
            file_uri: uri,
            file_name: name,
          });
        }
        return { sent: true, fileName: name };
      },
    }),
  };
}
