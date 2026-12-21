import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { folderBytes, UsageCache } from "../src/usage.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "allod-usage-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("folderBytes", () => {
  it("counts files once, skips .allod, walks folders with many files", async () => {
    await mkdir(join(dir, "a/b"), { recursive: true });
    await mkdir(join(dir, ".allod"));
    for (let i = 0; i < 100; i++) await writeFile(join(dir, "a", `f${i}`), "x".repeat(10));
    await writeFile(join(dir, "a/b/big"), "y".repeat(1000));
    await link(join(dir, "a/b/big"), join(dir, "a/linked"));
    await writeFile(join(dir, ".allod/cache"), "z".repeat(5000));
    expect(await folderBytes([dir])).toBe(100 * 10 + 1000);
  });
});

describe("UsageCache.peek", () => {
  it("waits for the first walk, then answers the last value while walking again", async () => {
    const cache = new UsageCache();
    await writeFile(join(dir, "one"), "x".repeat(10));
    expect(await cache.peek("k", [dir])).toBe(10);
    await writeFile(join(dir, "two"), "x".repeat(20));
    cache.invalidate("k");
    // The old value at once; the walk behind it brings the new one.
    expect(await cache.peek("k", [dir])).toBe(10);
    expect(await cache.get("k", [dir])).toBe(30);
    expect(await cache.peek("k", [dir])).toBe(30);
  });
  it("keeps the last usage in its store, and walks again only when it is old or changed", async () => {
    let saved: Record<string, { bytes: number; at: number }> = {};
    const store = {
      load: () => saved,
      save: (all: typeof saved) => (saved = structuredClone(all)),
    };
    await writeFile(join(dir, "one"), "x".repeat(10));
    expect(await new UsageCache({ store }).get("k", [dir])).toBe(10);
    expect(saved.k?.bytes).toBe(10);

    // After a restart: the saved value, without a walk, while it is recent.
    await writeFile(join(dir, "two"), "x".repeat(20));
    const again = new UsageCache({ store });
    expect(await again.peek("k", [dir])).toBe(10);
    expect(await again.get("k", [dir])).toBe(10);

    // Changed: shown as it was, walked behind, and saved.
    again.invalidate();
    expect(saved.k?.at).toBe(0);
    expect(await again.peek("k", [dir])).toBe(10);
    expect(await again.get("k", [dir])).toBe(30);
    expect(saved.k?.bytes).toBe(30);

    // Old: walked again.
    saved.k = { bytes: 30, at: Date.now() - 2 * 60 * 60_000 };
    await writeFile(join(dir, "three"), "x".repeat(5));
    expect(await new UsageCache({ store }).get("k", [dir])).toBe(35);
  });
  it("walks again when the folders are others (a library added), not only when they change", async () => {
    const cache = new UsageCache();
    const other = join(dir, "other");
    await mkdir(other);
    await writeFile(join(dir, "one"), "x".repeat(10));
    await writeFile(join(other, "two"), "x".repeat(20));
    expect(await cache.get("k", [join(dir, "one-only")])).toBe(0);
    expect(await cache.get("k", [other])).toBe(20);
  });
});
