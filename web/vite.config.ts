import { defineConfig } from "vitest/config";
import vue from "@vitejs/plugin-vue";

// 开发：:5173，/api 与 /events 反代到后端 :9321（EventSource 透传）。
// 构建：产物 web/dist 由 node 后端托管，bot 运行时零前端依赖。
export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://localhost:9321", changeOrigin: true },
      "/events": {
        target: "http://localhost:9321",
        changeOrigin: true,
      },
    },
  },
  build: { outDir: "dist", sourcemap: true },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    restoreMocks: true,
    clearMocks: true,
  },
});
