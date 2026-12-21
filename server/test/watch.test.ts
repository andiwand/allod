import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UsageCache } from "../src/usage.ts";
import { TreeWatch } from "../src/watch.ts";

let dir: string;
const open: TreeWatch[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "allod-watch-"));
});
afterEach(async () => {
  for (const w of open.splice(0)) w.close();
  await rm(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(20);
  }
}

/** A watch that counts changes; settled, so changes from setting up are over. */
async function watching(roots: string[], options: { recursive: boolean; maxWatches?: number }) {
  const seen = { changes: 0, failed: undefined as Error | undefined };
  const w = new TreeWatch(roots, {
    ...options,
    onChange: () => seen.changes++,
    onFail: (e) => {
      seen.failed = e;
    },
    skip: (name) => name === ".allod",
  });
  open.push(w);
  await w.ready;
  await sleep(150);
  seen.changes = 0;
  return { w, seen };
}

for (const recursive of [false, true]) {
  describe(recursive ? "TreeWatch, one recursive watch" : "TreeWatch, a watch per folder", () => {
    it("tells changes deep down, in new folders and in folders moved in, not in .allod", async () => {
      await mkdir(join(dir, "a/b"), { recursive: true });
      await mkdir(join(dir, "a/.allod"));
      const outside = await mkdtemp(join(tmpdir(), "allod-watch-out-"));
      try {
        const { w, seen } = await watching([dir], { recursive });
        expect(w.ok).toBe(true);

        await writeFile(join(dir, "a/.allod/index"), "x");
        await sleep(300);
        expect(seen.changes).toBe(0);

        await writeFile(join(dir, "a/b/one"), "x");
        await until(() => seen.changes > 0);

        await mkdir(join(dir, "a/new"));
        await sleep(200);
        seen.changes = 0;
        await writeFile(join(dir, "a/new/two"), "x");
        await until(() => seen.changes > 0);

        await mkdir(join(outside, "moved"));
        await rename(join(outside, "moved"), join(dir, "a/moved"));
        await sleep(200);
        seen.changes = 0;
        await writeFile(join(dir, "a/moved/three"), "x");
        await until(() => seen.changes > 0);
        expect(seen.failed).toBeUndefined();
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });
}

describe("TreeWatch failing", () => {
  it("gives up past its folder limit", async () => {
    for (const name of ["a", "b", "c"]) await mkdir(join(dir, name));
    const { w, seen } = await watching([dir], { recursive: false, maxWatches: 2 });
    expect(w.ok).toBe(false);
    expect(seen.failed?.message).toMatch(/more than 2 folders/);
  });

  it("fails when a watched folder itself goes", async () => {
    const root = join(dir, "root");
    await mkdir(join(root, "sub"), { recursive: true });
    const { w, seen } = await watching([root], { recursive: false });
    await rm(root, { recursive: true });
    await until(() => seen.failed !== undefined);
    expect(w.ok).toBe(false);
  });

  it("can't watch a folder that isn't there, unless it may make it", async () => {
    const missing = join(dir, "not/yet");
    const { w, seen } = await watching([missing], { recursive: false });
    expect(w.ok).toBe(false);
    expect(seen.failed).toBeDefined();
    const made = new TreeWatch([missing], {
      onChange: () => {},
      onFail: () => {},
      create: (folder) => folder.startsWith(dir),
      recursive: false,
    });
    open.push(made);
    await made.ready;
    expect(made.ok).toBe(true);
  });
});

describe("UsageCache with watching", () => {
  const watch = (folders: string[], onChange: () => void, onFail: (e: Error) => void) => {
    const w = new TreeWatch(folders, { onChange, onFail, recursive: false });
    open.push(w);
    return w;
  };

  it("keeps a watched sum past its time, and walks again after a change", async () => {
    await writeFile(join(dir, "one"), "x".repeat(10));
    const cache = new UsageCache({ ttlMs: 1, watch });
    expect(await cache.get("k", [dir])).toBe(10);
    await sleep(20);
    // Out of time, but watched and unchanged: no walk (the sneaked-in file below isn't seen).
    expect(await cache.get("k", [dir])).toBe(10);

    await writeFile(join(dir, "two"), "x".repeat(20));
    await until(() => (cache as unknown as { watched: Set<string> }).watched.size === 0);
    expect(await cache.get("k", [dir])).toBe(30);
    cache.close();
  });

  it("walks a watched sum again after its longer time, and watches anew", async () => {
    let made = 0;
    const counting = (f: string[], c: () => void, e: (e: Error) => void) => {
      made++;
      return watch(f, c, e);
    };
    await writeFile(join(dir, "one"), "x".repeat(10));
    const cache = new UsageCache({ ttlMs: 1, watchedTtlMs: 50, watch: counting });
    expect(await cache.get("k", [dir])).toBe(10);
    (cache as unknown as { watched: Set<string> }).watched.clear(); // as if an event was lost
    (cache as unknown as { watched: Set<string> }).watched.add("k");
    await sleep(80);
    expect(await cache.get("k", [dir])).toBe(10);
    expect(made).toBe(2);
    cache.close();
  });

  it("goes by time when watching fails", async () => {
    await writeFile(join(dir, "one"), "x".repeat(10));
    const failing = (_f: string[], _c: () => void, onFail: (e: Error) => void) => {
      const w = new TreeWatch([join(dir, "missing")], { onChange: () => {}, onFail });
      open.push(w);
      return w;
    };
    const cache = new UsageCache({ ttlMs: 1, watch: failing });
    expect(await cache.get("k", [dir])).toBe(10);
    await writeFile(join(dir, "two"), "x".repeat(20));
    await sleep(20);
    expect(await cache.get("k", [dir])).toBe(30);
  });
});
