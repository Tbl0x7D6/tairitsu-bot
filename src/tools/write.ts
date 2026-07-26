import { tool, type Tool } from "ai";
import { z } from "zod";
import type { RunScope } from "../sandbox/manager.js";

export function createWriteTool(scope: RunScope): Tool {
  return tool({
    description: "将内容写入容器内 /workspace 下的文件",
    inputSchema: z.object({
      path: z.string().describe("目标文件路径，如 /workspace/foo.txt"),
      content: z.string().describe("要写入的内容"),
    }),
    execute: async ({ path, content }) => {
      const sandbox = await scope.getSandbox();
      await sandbox.writeFile(path, content);
      return { success: true, path };
    },
  });
}
