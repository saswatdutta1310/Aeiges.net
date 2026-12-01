import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const hubTarget = process.env.VITE_AEGIS_HUB_URL || "http://127.0.0.1:8080";
const wsTarget = hubTarget.replace(/^http/, "ws");
const rawBase = process.env.VITE_BASE_PATH || "/";
const base = rawBase.endsWith("/") ? rawBase : `${rawBase}/`;

export default defineConfig({
  base,
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: hubTarget,
        changeOrigin: true,
      },
      "/ws": {
        target: wsTarget,
        ws: true,
      },
      "/metrics": {
        target: hubTarget,
        changeOrigin: true,
      },
      "/healthz": {
        target: hubTarget,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks: {
          "flow-vendor": ["@xyflow/react"],
          "viz-vendor": ["uplot", "@tanstack/react-virtual"],
          "three-vendor": ["three"],
          "motion-vendor": ["gsap", "lenis"],
        },
      },
    },
  },
});
