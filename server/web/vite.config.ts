import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

// `pnpm dev` runs this app with hot reload against a server on :8080 (`allod serve`).
export default defineConfig({
  plugins: [svelte()],
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 800 },
  server: { proxy: { "/api": "http://localhost:8080" } },
});
