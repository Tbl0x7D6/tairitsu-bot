import { definePlugin } from "@fraqjs/fraq";
import { KyselyService } from "@fraqjs/plugin-kysely";
import type { MemoryConfig } from "../config.js";
import { memorySchema } from "./database.js";
import { Memory } from "./index.js";
import { MemoryStore } from "./store.js";

export const MemorySchemaPlugin = definePlugin({
  name: "tairitsu-memory-schema",
  requires: [KyselyService],
  apply(ctx) {
    ctx.resolve(KyselyService).schemas.register(memorySchema);
  },
});

export interface MemoryPluginOptions {
  config: MemoryConfig;
  onReady(memory: Memory): void;
}

/** Creates Memory after Kysely/Ai services are applied. */
export const MemoryPlugin = definePlugin({
  name: "tairitsu-memory",
  requires: [KyselyService],
  apply(ctx, options: MemoryPluginOptions) {
    const store = new MemoryStore(
      ctx.resolve(KyselyService).db,
      options.config,
    );
    const memory = new Memory({
      config: options.config,
      store,
    });
    options.onReady(memory);
  },
});
