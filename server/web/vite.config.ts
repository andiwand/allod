import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig, type Plugin } from "vite";

/** Files in public/, as the server serves them ("/icons/icon-192.png"). */
function publicFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith("."))
    .map((e) => `/${relative(dir, join(e.parentPath, e.name)).split("\\").join("/")}`);
}

/**
 * Writes sw.js with the files of this build: the app's shell is kept on the device, and a new
 * build (another version) replaces it.
 */
function serviceWorker(): Plugin {
  return {
    name: "allod-service-worker",
    apply: "build",
    generateBundle(_options, bundle) {
      const publicDir = join(import.meta.dirname, "public");
      const shell = ["/", ...Object.keys(bundle).map((f) => `/${f}`), ...publicFiles(publicDir)]
        .filter((f) => !f.endsWith(".map"))
        .sort();
      const hash = createHash("sha256");
      for (const f of shell) hash.update(f);
      for (const f of publicFiles(publicDir)) hash.update(readFileSync(join(publicDir, f)));
      const source = readFileSync(join(import.meta.dirname, "sw.js"), "utf8")
        .replace("__VERSION__", hash.digest("hex").slice(0, 12))
        .replace("__SHELL__", JSON.stringify(shell));
      this.emitFile({ type: "asset", fileName: "sw.js", source });
    },
  };
}

// `pnpm dev` runs this app with hot reload against a server on :8080 (`allod serve`).
export default defineConfig({
  plugins: [svelte(), serviceWorker()],
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 800 },
  server: { proxy: { "/api": "http://localhost:8080" } },
});
