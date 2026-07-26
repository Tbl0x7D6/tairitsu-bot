import { definePlugin } from "@fraqjs/fraq";
import { AiService } from "@fraqjs/plugin-ai";
import { KyselyService } from "@fraqjs/plugin-kysely";
import type { MemoryConfig } from "../config.js";
import type { Obs } from "../obs/index.js";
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
  obs: Obs;
  onReady(memory: Memory): void;
}

/** Creates Memory after Kysely/Ai services are applied. */
export const MemoryPlugin = definePlugin({
  name: "tairitsu-memory",
  requires: [AiService, KyselyService],
  apply(ctx, options: MemoryPluginOptions) {
    const store = new MemoryStore(
      ctx.resolve(KyselyService).db,
      options.config,
    );
    const memory = new Memory({
      config: options.config,
      obs: options.obs,
      store,
      resolveModel: (alias) => ctx.resolve(AiService).model(alias),
    });
    options.onReady(memory);
  },
});
