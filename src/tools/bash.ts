import { tool, type Tool } from "ai";
import { z } from "zod";
import type { RunScope } from "../sandbox/manager.js";

export function createBashTool(scope: RunScope): Tool {
  return tool({
    description: "在容器 /workspace 目录下执行 bash 命令并返回输出",
    inputSchema: z.object({
      command: z.string().describe("要执行的命令"),
    }),
    execute: async ({ command }) => {
      const sandbox = await scope.getSandbox();
      const result = await sandbox.exec(command, {
        workdir: sandbox.workspaceContainerPath,
        timeout: 120_000,
      });
      if (result.exitCode !== 0) {
        return { error: result.stderr || `exit code: ${result.exitCode}` };
      }
      return { stdout: result.stdout.trim() };
    },
  });
}
