import { Context } from "@fraqjs/fraq";
import AiPlugin from "@fraqjs/plugin-ai";
import type { AppConfig } from "./config.js";
import { createObs, startObsServer, type Obs } from "./obs/index.js";
import { App } from "./app.js";

/**
 * Wire a fraq Context into a complete bot: install AiPlugin → create App → get login info → attach
 * message handler → start. Shared by index.ts and tests to avoid wiring drift.
 */
export async function startBot(
  ctx: Context,
  config: AppConfig,
  obs: Obs,
): Promise<App> {
  ctx.install(AiPlugin, config.ai);
  const app = new App(ctx, config, obs);
  await app.setup(); // selfId (ctx.client HTTP, usable before start); Memory created here
  // Start dashboard HTTP server after memory — so memory edit endpoints are ready immediately.
  // Use a getter for memory to defer resolution (safe for restart/hot-reload).
  if (config.obs.enabled && config.obs.port > 0)
    startObsServer(
      obs,
      config.obs.port,
      config.obs.webDist,
      config.obs.bind,
      () => app.memorySystem,
    );
  ctx.on("message_receive", app.handle);
  ctx.on("group_nudge", app.handleGroupNudge);
  await ctx.start(); // apply plugins (provide AiService) + start event stream
  return app;
}

/** Production entry helper: create obs (dashboard HTTP started by startBot after memory is ready). */
export function bootObs(config: AppConfig): Obs {
  return createObs(config.obs);
}
