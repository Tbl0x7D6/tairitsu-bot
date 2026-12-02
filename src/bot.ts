import { Context } from "@fraqjs/fraq";
import AiPlugin from "@fraqjs/plugin-ai";
import HonoPlugin from "@fraqjs/plugin-hono";
import KyselyPlugin from "@fraqjs/plugin-kysely";
import MessageStorePlugin from "@fraqjs/plugin-message-store";
import TakumiPlugin from "@fraqjs/plugin-takumi";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AppConfig } from "./config.js";
import { createObs, ObsHttpPlugin, type Obs } from "./obs/index.js";
import { App } from "./app.js";
import { MemoryPlugin, MemorySchemaPlugin } from "./memory/plugin.js";
import { OutgoingMessageStorePlugin } from "./message-store/outbox-plugin.js";
import { registerMemoryCommands } from "./commands/memory.js";

/**
 * Wire a Fraq Context into a complete bot. Plugin startup initializes AI and the SQLite schema
 * before event sources connect; the dashboard starts only after Memory is ready.
 */
export async function startBot(
  ctx: Context,
  config: AppConfig,
  obs: Obs,
): Promise<App> {
  ctx.install(AiPlugin, config.ai);
  const app = new App(ctx, config, obs);
  if (config.memory.enabled || config.messageStore.enabled) {
    if (config.database.path !== ":memory:")
      mkdirSync(dirname(config.database.path), { recursive: true });
    ctx.install(KyselyPlugin, {
      sqliteUrl: config.database.path,
      autoVacuum: {
        enabled: config.database.autoVacuumIntervalMinutes > 0,
        intervalMinutes: Math.max(config.database.autoVacuumIntervalMinutes, 1),
      },
    });
  }
  if (config.messageStore.enabled) {
    ctx.install(MessageStorePlugin, {
      listenRecall: config.messageStore.listenRecall,
      autoFlush: config.messageStore.autoFlush,
    });
    ctx.install(OutgoingMessageStorePlugin);
  }
  if (config.memory.enabled) {
    ctx.install(TakumiPlugin, {
      loadBuiltinFonts: true,
      onFontRegisterConflict: "warn-and-ignore",
    });
    ctx.install(MemorySchemaPlugin);
    ctx.install(MemoryPlugin, {
      config: config.memory,
      onReady: (memory) => app.setMemory(memory),
    });
  }
  registerMemoryCommands(ctx, {
    config,
    getMemory: () => app.memorySystem,
  });
  if (config.obs.enabled && config.obs.port > 0) {
    ctx.install(HonoPlugin, {
      host: config.obs.bind,
      port: config.obs.port,
    });
    ctx.install(ObsHttpPlugin, {
      obs,
      webDist: config.obs.webDist,
      authToken: config.obs.authToken,
      getMemory: () => app.memorySystem,
    });
  }
  ctx.on("message_receive", app.handle);
  ctx.on("group_nudge", app.handleGroupNudge);
  // Actions travel over the same WebSocket as events, so the context (and with it
  // the transport) must be up before get_login_info() runs; App.handle() waits for
  // the resulting selfId, so early events are not handled with selfId === 0.
  await ctx.start();
  try {
    await app.setup();
  } catch (error) {
    await ctx.stop().catch(() => undefined);
    throw error;
  }
  return app;
}

/** Production entry helper: create obs (dashboard HTTP started by startBot after memory is ready). */
export function bootObs(config: AppConfig): Obs {
  return createObs(config.obs);
}
