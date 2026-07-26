import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { RunScope } from "../sandbox/manager.js";

/**
 * Switch to a historical container by Docker short ID (12 hex chars).
 * ID comes from the "container=xxx" marker in history messages.
 */
export function createSwitchContainerTool(scope: RunScope): ToolSet {
  return {
    switch_container: tool({
      description:
        "切换到之前某轮对话所在的容器。参数 id 是 Docker 短 ID（12 位 hex）。" +
        "切换后 read/write/bash 都在该容器中执行。" +
        "历史消息中的「容器=xxx」即各轮所在容器 ID，从中获取可用的 id。",
      inputSchema: z.object({
        id: z
          .string()
          .regex(/^[0-9a-f]{12}$/, "需为 12 位 hex")
          .describe("容器短 ID"),
      }),
      execute: async ({ id }) => {
        try {
          await scope.switchTo(id);
          return { success: true, containerId: id };
        } catch (e) {
          const err = e as Error;
          return { success: false, error: err.message };
        }
      },
    }),
  };
}
