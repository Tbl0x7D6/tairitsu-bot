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

// Graceful shutdown: clean up all containers (with workspace dirs).
let cleaning = false;
const cleanup = async () => {
  if (cleaning) return;
  cleaning = true;
  console.log("\n[tairitsu] shutting down containers...");
  await containerRegistry.shutdownAll();
  process.exit(0);
};
process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);

startBot(ctx, config, obs)
  .then((app) => {
    console.log(
      `[tairitsu] bot started, selfId=${app.selfId}, listening for messages...`,
    );
  })
  .catch((e) => {
    console.error("[tairitsu] bot startup failed:", e);
    process.exit(1);
  });
