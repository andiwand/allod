// Disk usage of folders, counting each file once even when hard links (albums) point to it, and
// free space of the file system. Cached, since walking big libraries takes a while.

import type { Dirent } from "node:fs";
import { lstat, readdir, statfs } from "node:fs/promises";
import { join } from "node:path";

/** Bytes used by the files below the given folders; a file linked several times counts once. */
export async function folderBytes(folders: string[]): Promise<number> {
  const seen = new Set<string>();
  let total = 0;
  async function walk(dir: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        // Caches (indexes, thumbnails) aren't the user's data: they are made again at will.
        if (entry.name === ".allod") continue;
        await walk(path);
      } else if (entry.isFile()) {
        const info = await lstat(path).catch(() => undefined);
        if (!info) continue;
        const key = `${info.dev}:${info.ino}`;
        if (seen.has(key)) continue;
        seen.add(key);
        total += info.size;
      }
    }
  }
  for (const folder of folders) await walk(folder);
  return total;
}

export async function diskSpace(path: string): Promise<{ total: number; free: number }> {
  try {
    const s = await statfs(path);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch {
    return { total: 0, free: 0 };
  }
}

/** Remembers usage per key for a while; `invalidate` after imports and uploads. */
export class UsageCache {
  private readonly values = new Map<string, { bytes: number; at: number }>();
  private readonly pending = new Map<string, Promise<number>>();
  private readonly ttlMs: number;

  constructor(ttlMs = 10 * 60_000) {
    this.ttlMs = ttlMs;
  }

  async get(key: string, folders: string[]): Promise<number> {
    const hit = this.values.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.bytes;
    const running = this.pending.get(key);
    if (running) return running;
    const promise: Promise<number> = folderBytes(folders).then((bytes) => {
      // Keep it only if nothing changed meanwhile (an invalidate drops the pending walk).
      if (this.pending.get(key) === promise) {
        this.values.set(key, { bytes, at: Date.now() });
        this.pending.delete(key);
      }
      return bytes;
    });
    this.pending.set(key, promise);
    return promise;
  }

  invalidate(key?: string): void {
    if (key === undefined) {
      this.values.clear();
      this.pending.clear();
    } else {
      this.values.delete(key);
      this.pending.delete(key);
    }
  }
}
