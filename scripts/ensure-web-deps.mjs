import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

/**
 * The root package and the `web/` dashboard are two independent pnpm projects
 * (no workspace file), so a plain `pnpm install` only installs root dependencies.
 * `pnpm build` would then fail with `vue-tsc: command not found`; make the build
 * self-sufficient by installing the dashboard dependencies when they are missing.
 */
const marker = new URL("../web/node_modules/.bin/vue-tsc", import.meta.url);
if (existsSync(marker)) process.exit(0);

console.log(
  "[build] web/node_modules 缺失，正在安装 web 依赖（pnpm -C web install）…",
);
const result = spawnSync(
  process.platform === "win32" ? "pnpm.cmd" : "pnpm",
  ["-C", "web", "install"],
  { stdio: "inherit", cwd: new URL("../", import.meta.url) },
);
if (result.status !== 0) {
  console.error(
    "[build] web 依赖安装失败，请手动执行 `pnpm -C web install` 后重试。",
  );
  process.exit(result.status ?? 1);
}
if (!existsSync(marker)) {
  console.error(
    "[build] web 依赖安装后仍找不到 vue-tsc，请检查 web/package.json。",
  );
  process.exit(1);
}
