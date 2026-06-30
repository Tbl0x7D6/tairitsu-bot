import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// 开发：:5173，/api 与 /events 反代到后端 :9321（EventSource 透传）。
// 构建：产物 web/dist 由 node 后端托管，bot 运行时零前端依赖。
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://localhost:9321", changeOrigin: true },
      "/events": {
        target: "http://localhost:9321",
        changeOrigin: true,
        // SSE：禁用缓冲，保证实时流。
        configure: (proxy) =>
          proxy.on("proxyRes", (pRes) => pRes.flushHeaders()),
      },
    },
  },
  build: { outDir: "dist", sourcemap: true },
});
