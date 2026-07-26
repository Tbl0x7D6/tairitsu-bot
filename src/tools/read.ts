import { tool, type Tool } from "ai";
import { z } from "zod";
import type { RunScope } from "../sandbox/manager.js";

export function createReadTool(scope: RunScope): Tool {
  return tool({
    description: "读取容器内 /workspace 下的文件内容",
    inputSchema: z.object({
      path: z.string().describe("文件路径，如 /workspace/foo.txt"),
    }),
    execute: async ({ path }) => {
      const sandbox = await scope.getSandbox();
      const exists = await sandbox.pathExists(path);
      if (!exists) return { error: `文件不存在: ${path}` };
      const bytes = await sandbox.readFile(path);
      return { content: new TextDecoder().decode(bytes) };
    },
  });
}
