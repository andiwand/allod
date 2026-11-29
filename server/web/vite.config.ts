import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { build, defineConfig, type Plugin, type Rollup } from "vite";

/** Files in public/, as the server serves them ("/icons/icon-192.png"). */
function publicFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith("."))
    .map((e) => `/${relative(dir, join(e.parentPath, e.name)).split("\\").join("/")}`);
}

/**
 * The service worker's part for encrypted files (src/sw-seal.ts) as one classic script, which
 * sw.js loads with importScripts.
 */
async function sealWorker(): Promise<string> {
  const out = (await build({
    configFile: false,
    logLevel: "warn",
    build: {
      write: false,
      minify: true,
      lib: {
        entry: join(import.meta.dirname, "src", "sw-seal.ts"),
        formats: ["iife"],
        name: "allodSealWorker",
        fileName: () => "sw-seal.js",
      },
    },
  })) as Rollup.RollupOutput[];
  const chunk = out[0]?.output.find((o) => o.type === "chunk");
  if (chunk?.type !== "chunk") throw new Error("sw-seal.js was not built");
  return chunk.code;
}

/**
 * Writes sw.js with the files of this build: the app's shell is kept on the device, and a new
 * build (another version) replaces it.
 */
function serviceWorker(): Plugin {
  return {
    name: "allod-service-worker",
    apply: "build",
    async generateBundle(_options, bundle) {
      this.emitFile({ type: "asset", fileName: "sw-seal.js", source: await sealWorker() });
      const publicDir = join(import.meta.dirname, "public");
      const shell = ["/", ...Object.keys(bundle).map((f) => `/${f}`), ...publicFiles(publicDir)]
        .filter((f) => !f.endsWith(".map"))
        .sort();
      const hash = createHash("sha256");
      for (const f of shell) hash.update(f);
      // The worker's own code counts too (its file name doesn't change).
      const seal = bundle["sw-seal.js"];
      if (seal?.type === "asset") hash.update(seal.source);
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
