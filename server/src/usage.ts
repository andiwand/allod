// Disk usage of folders, counting each file once even when hard links (albums) point to it, and
// free space of the file system. Cached, since walking big libraries takes a while.

import type { Dirent } from "node:fs";
import { lstat, readdir, statfs } from "node:fs/promises";
import { join } from "node:path";

/** How many lstat calls run at once while walking. */
const STAT_BATCH = 32;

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
    const subdirs: string[] = [];
    const files: string[] = [];
    for (const entry of entries) {
      const path = join(dir, entry.name);
      // Caches (indexes, thumbnails) aren't the user's data: they are made again at will.
      if (entry.isDirectory()) {
        if (entry.name !== ".allod") subdirs.push(path);
      } else if (entry.isFile()) files.push(path);
    }
    // One lstat after the other takes seconds for a big library: a few at a time.
    for (let i = 0; i < files.length; i += STAT_BATCH) {
      const infos = await Promise.all(
        files.slice(i, i + STAT_BATCH).map((path) => lstat(path).catch(() => undefined)),
      );
      for (const info of infos) {
        if (!info) continue;
        const key = `${info.dev}:${info.ino}`;
        if (seen.has(key)) continue;
        seen.add(key);
        total += info.size;
      }
    }
    for (const sub of subdirs) await walk(sub);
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

/** Where the last usage survives a restart: on the server's config disk, not the data disks. */
export interface UsageStore {
  load(): Record<string, Known>;
  save(all: Record<string, Known>): void;
}

/** A walked usage and when it was walked; `at` 0: something changed since. */
type Known = { bytes: number; at: number };

/**
 * Remembers usage per key; `invalidate` after imports and uploads. Walks only when asked and
 * the last walk is old or out of date, never on a timer: idle data disks may sleep.
 */
export class UsageCache {
  private readonly known: Map<string, Known>;
  private readonly pending = new Map<string, Promise<number>>();
  private readonly ttlMs: number;
  private readonly store: UsageStore | undefined;

  constructor(options: { ttlMs?: number; store?: UsageStore } = {}) {
    this.ttlMs = options.ttlMs ?? 60 * 60_000;
    this.store = options.store;
    let saved: Record<string, Known> = {};
    try {
      saved = this.store?.load() ?? {};
    } catch {}
    this.known = new Map(
      Object.entries(saved).filter(
        ([, k]) => typeof k?.bytes === "number" && typeof k?.at === "number",
      ),
    );
  }

  private fresh(key: string): Known | undefined {
    const k = this.known.get(key);
    return k && k.at > 0 && Date.now() - k.at < this.ttlMs ? k : undefined;
  }

  /** The usage as it is: walks unless the last walk is recent and nothing changed since. */
  async get(key: string, folders: string[]): Promise<number> {
    const hit = this.fresh(key);
    if (hit) return hit.bytes;
    const running = this.pending.get(key);
    if (running) return running;
    const promise: Promise<number> = folderBytes(folders).then(
      (bytes) => {
        // Keep it only if nothing changed meanwhile (an invalidate drops the pending walk).
        if (this.pending.get(key) === promise) {
          this.known.set(key, { bytes, at: Date.now() });
          this.pending.delete(key);
          this.save();
        }
        return bytes;
      },
      (error: unknown) => {
        if (this.pending.get(key) === promise) this.pending.delete(key);
        throw error;
      },
    );
    this.pending.set(key, promise);
    return promise;
  }

  /**
   * Usage for showing, not for quota checks: the last value walked, even an old one, right away,
   * while a fresh walk runs behind. Waits only when the key was never walked.
   */
  async peek(key: string, folders: string[]): Promise<number> {
    const hit = this.fresh(key);
    if (hit) return hit.bytes;
    const walking = this.get(key, folders);
    const known = this.known.get(key);
    if (!known) return walking;
    walking.catch(() => {});
    return known.bytes;
  }

  invalidate(key?: string): void {
    let changed = false;
    for (const [k, known] of this.known) {
      if (key !== undefined && k !== key) continue;
      if (known.at > 0) {
        known.at = 0;
        changed = true;
      }
    }
    if (key === undefined) this.pending.clear();
    else this.pending.delete(key);
    // Uploads invalidate on every piece: written only when it goes out of date.
    if (changed) this.save();
  }

  private save(): void {
    try {
      this.store?.save(Object.fromEntries(this.known));
    } catch {}
  }
}
