import { Context } from "@fraqjs/fraq";
import AiPlugin from "@fraqjs/plugin-ai";
import KyselyPlugin from "@fraqjs/plugin-kysely";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AppConfig } from "./config.js";
import { createObs, startObsServer, type Obs } from "./obs/index.js";
import { App } from "./app.js";
import { MemoryPlugin, MemorySchemaPlugin } from "./memory/plugin.js";

/**
 * Wire a Fraq Context into a complete bot. Plugin apply/start initializes AI + SQLite schema +
 * legacy import before event sources connect; the dashboard starts only after Memory is ready.
 */
export async function startBot(
  ctx: Context,
  config: AppConfig,
  obs: Obs,
): Promise<App> {
  ctx.install(AiPlugin, config.ai);
  const app = new App(ctx, config, obs);
  if (config.memory.enabled) {
    if (config.memory.databasePath !== ":memory:")
      mkdirSync(dirname(config.memory.databasePath), { recursive: true });
    ctx.install(KyselyPlugin, {
      sqliteUrl: config.memory.databasePath,
      autoVacuum: {
        enabled: config.memory.autoVacuumIntervalMinutes > 0,
        intervalMinutes: Math.max(config.memory.autoVacuumIntervalMinutes, 1),
      },
    });
    ctx.install(MemorySchemaPlugin);
    ctx.install(MemoryPlugin, {
      config: config.memory,
      obs,
      onReady: (memory) => app.setMemory(memory),
    });
  }
  await app.setup();
  ctx.on("message_receive", app.handle);
  ctx.on("group_nudge", app.handleGroupNudge);
  await ctx.start();
  if (config.obs.enabled && config.obs.port > 0)
    startObsServer(
      obs,
      config.obs.port,
      config.obs.webDist,
      config.obs.bind,
      () => app.memorySystem,
    );
  return app;
}

/** Production entry helper: create obs (dashboard HTTP started by startBot after memory is ready). */
export function bootObs(config: AppConfig): Obs {
  return createObs(config.obs);
}
