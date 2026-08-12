import { Context } from "@fraqjs/fraq";
import { loadConfig } from "./config.js";
import { startBot, bootObs } from "./bot.js";
import { containerRegistry } from "./sandbox/registry.js";

const config = loadConfig();
const ctx = Context.fromUrl(config.baseUrl, {
  accessToken: config.accessToken,
});
// Sandbox image + hardening: pass through once at startup.
const { image: sandboxImage, ...sandboxHardening } = config.sandbox;
containerRegistry.configure(sandboxImage, sandboxHardening);
const obs = bootObs(config);
let app: Awaited<ReturnType<typeof startBot>> | undefined;

// Graceful shutdown: stop Fraq services (including SQLite) and clean up containers.
let cleaning = false;
const cleanup = async () => {
  if (cleaning) return;
  cleaning = true;
  console.log("\n[tairitsu] shutting down services and containers...");
  await app?.drain();
  await ctx.stop();
  await containerRegistry.shutdownAll();
  process.exit(0);
};
process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);

startBot(ctx, config, obs)
  .then((startedApp) => {
    app = startedApp;
    console.log(
      `[tairitsu] bot started, selfId=${startedApp.selfId}, listening for messages...`,
    );
  })
  .catch((e) => {
    console.error("[tairitsu] bot startup failed:", e);
    process.exit(1);
  });
