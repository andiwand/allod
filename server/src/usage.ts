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

/**
 * A walked usage, when it was walked (`at` 0: something changed since) and over which folders:
 * a sum over others (a library added, read in place, given to someone) is out of date.
 */
type Known = { bytes: number; at: number; folders?: string };

/** Watches folders, telling every change (see TreeWatch); `ok` false once it stopped working. */
export interface UsageWatch {
  readonly ready: Promise<void>;
  readonly ok: boolean;
  close(): void;
}

export type WatchFolders = (
  folders: string[],
  onChange: () => void,
  onFail: (error: Error) => void,
) => UsageWatch;

/**
 * Remembers usage per key; `invalidate` after imports and uploads. Walks only when asked and
 * the last walk is out of date, never on a timer: idle data disks may sleep. With `watch`, a
 * walk made while its folders were watched stays good until they change, or for `watchedTtlMs`
 * (a day: events can be lost when very many come at once), when the watch is set up again too;
 * otherwise (no watching, it failed, or the sum is from before a restart) for `ttlMs`.
 */
export class UsageCache {
  private readonly known: Map<string, Known>;
  private readonly pending = new Map<string, Promise<number>>();
  private readonly ttlMs: number;
  private readonly store: UsageStore | undefined;
  private readonly watchFolders: WatchFolders | undefined;
  /** Walks made while watched, by key: good until a change. */
  private readonly watched = new Set<string>();
  private readonly watches = new Map<
    string,
    { folders: string; watch: UsageWatch; since: number }
  >();
  private readonly watchedTtlMs: number;

  constructor(
    options: {
      ttlMs?: number;
      watchedTtlMs?: number;
      store?: UsageStore;
      watch?: WatchFolders;
    } = {},
  ) {
    this.ttlMs = options.ttlMs ?? 60 * 60_000;
    this.watchedTtlMs = options.watchedTtlMs ?? 24 * 60 * 60_000;
    this.store = options.store;
    this.watchFolders = options.watch;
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

  private fresh(key: string, folders: string[]): Known | undefined {
    const k = this.known.get(key);
    if (!k || k.at === 0) return undefined;
    if (k.folders !== undefined && k.folders !== folders.join("\0")) return undefined;
    const ttl = this.watched.has(key) ? this.watchedTtlMs : this.ttlMs;
    return Date.now() - k.at < ttl ? k : undefined;
  }

  /** Watches the key's folders (again, if they are others now); true if that works. */
  private async watching(key: string, folders: string[]): Promise<boolean> {
    if (!this.watchFolders) return false;
    const id = folders.join("\0");
    let entry = this.watches.get(key);
    const old = (e: { since: number }) => Date.now() - e.since >= this.watchedTtlMs;
    if (entry && (entry.folders !== id || !entry.watch.ok || old(entry))) {
      entry.watch.close();
      this.watches.delete(key);
      entry = undefined;
    }
    if (!entry) {
      const watch = this.watchFolders(
        folders,
        () => this.invalidate(key),
        () => this.watched.delete(key),
      );
      entry = { folders: id, watch, since: Date.now() };
      this.watches.set(key, entry);
    }
    await entry.watch.ready;
    return entry.watch.ok;
  }

  /** The usage as it is: walks unless the last walk is recent and nothing changed since. */
  async get(key: string, folders: string[]): Promise<number> {
    const hit = this.fresh(key, folders);
    if (hit) return hit.bytes;
    const running = this.pending.get(key);
    if (running) return running;
    // Watching first: what changes while walking is told, and drops this walk.
    const walk = async () => {
      const watched = await this.watching(key, folders);
      return { bytes: await folderBytes(folders), watched };
    };
    const promise: Promise<number> = walk().then(
      ({ bytes, watched }) => {
        // Keep it only if nothing changed meanwhile (an invalidate drops the pending walk).
        if (this.pending.get(key) === promise) {
          this.known.set(key, { bytes, at: Date.now(), folders: folders.join("\0") });
          if (watched && this.watches.get(key)?.watch.ok) this.watched.add(key);
          else this.watched.delete(key);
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
    const hit = this.fresh(key, folders);
    if (hit) return hit.bytes;
    const walking = this.get(key, folders);
    const known = this.known.get(key);
    if (!known) return walking;
    walking.catch(() => {});
    return known.bytes;
  }

  invalidate(key?: string): void {
    if (key === undefined) this.watched.clear();
    else this.watched.delete(key);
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

  /** Stops watching. */
  close(): void {
    for (const { watch } of this.watches.values()) watch.close();
    this.watches.clear();
    this.watched.clear();
  }

  private save(): void {
    try {
      this.store?.save(Object.fromEntries(this.known));
    } catch {}
  }
}
