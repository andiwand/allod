// Tells when something below a few folders changes, so a cache about them (the usage) can be
// dropped then, instead of walking the folders again on a timer: idle data disks may sleep.
// Watching itself doesn't touch the disks; setting it up reads every folder once.
//
// On Linux one watch per folder (inotify isn't recursive; Node's own recursive watch walks the
// tree in JavaScript and has been unreliable for big ones), elsewhere one recursive watch per
// tree (macOS: FSEvents, which a watch per folder would run out of file handles for).

import { type FSWatcher, watch } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { basename, join, sep } from "node:path";

export interface TreeWatchOptions {
  /** Called on any change below the folders (also for several changes at once). */
  onChange: () => void;
  /** Called once when watching stops working: changes may go unnoticed from then on. */
  onFail: (error: Error) => void;
  /** Folders (and changes) with these names are no one's business: caches. */
  skip?: (name: string) => boolean;
  /** At most this many folders watched (Linux); past it, watching gives up. */
  maxWatches?: number;
  /** One recursive watch per tree instead of one per folder; by default not on Linux. */
  recursive?: boolean;
  /**
   * Which folders that aren't there yet may be made (empty), so what comes into them is seen; not
   * one where a disk may be missing (it would be made on the wrong one).
   */
  create?: (folder: string) => boolean;
}

export const DEFAULT_MAX_WATCHES = 20_000;

export class TreeWatch {
  /** Set up: every folder there is now is watched (or watching failed). */
  readonly ready: Promise<void>;
  /** Watched folders, with the inode watched: a folder moved in under a watched name isn't it. */
  private readonly watches = new Map<string, { watcher: FSWatcher; ino: number }>();
  private readonly options: TreeWatchOptions;
  private readonly skip: (name: string) => boolean;
  private readonly max: number;
  private readonly roots: string[];
  private stopped = false;
  private failed = false;

  constructor(roots: string[], options: TreeWatchOptions) {
    this.roots = roots;
    this.options = options;
    this.skip = options.skip ?? (() => false);
    this.max = options.maxWatches ?? DEFAULT_MAX_WATCHES;
    const recursive = options.recursive ?? process.platform !== "linux";
    this.ready = (async () => {
      for (const root of roots) {
        if (options.create?.(root)) await mkdir(root, { recursive: true });
        const info = await stat(root).catch(() => undefined);
        // A folder that isn't there can't be watched for what comes into it.
        if (!info?.isDirectory()) throw new Error(`${root} isn't a folder`);
        if (recursive) this.watchTree(root, info.ino);
        else await this.add(root, info.ino);
        if (this.stopped) return;
      }
    })().catch((error: Error) => this.fail(error));
  }

  /** Watching works: every change from now on is told. */
  get ok(): boolean {
    return !this.stopped && !this.failed;
  }

  close(): void {
    this.stopped = true;
    for (const w of this.watches.values()) w.watcher.close();
    this.watches.clear();
  }

  private fail(error: Error): void {
    if (this.stopped) return;
    this.failed = true;
    this.close();
    this.options.onFail(error);
  }

  private open(
    path: string,
    ino: number,
    recursive: boolean,
    on: (type: string, name: string | null) => void,
  ): void {
    const w = watch(path, { persistent: false, recursive }, (type, name) => {
      if (!this.stopped) on(type, name === null ? null : String(name));
    });
    w.on("error", (error: Error) => {
      if (recursive) return this.fail(error);
      // The folder went (deleted or moved): its parent tells, and sees it again if it moved.
      // Anything else (no more watches, say) means changes go unseen: watching failed.
      void stat(path).then(
        (info) => (info.ino === ino ? this.fail(error) : this.forget(path)),
        () => this.forget(path),
      );
      if (!this.stopped) this.options.onChange();
    });
    this.watches.set(path, { watcher: w, ino });
  }

  private watchTree(root: string, ino: number): void {
    this.open(root, ino, true, (type, name) => {
      if (name?.split(/[\\/]/).some((part) => this.skip(part))) return;
      this.options.onChange();
      if (type === "rename") this.checkGone(root, ino);
    });
  }

  /** Forgets a watched folder that went or was replaced (not every system says so otherwise). */
  private checkGone(dir: string, ino: number): void {
    void stat(dir).then(
      (info) => {
        if (info.ino !== ino || !info.isDirectory()) this.forget(dir);
      },
      () => this.forget(dir),
    );
  }

  /** Watches a folder and the folders below it, the folder first, so nothing comes in unseen. */
  private async add(dir: string, ino: number): Promise<void> {
    if (this.stopped || this.watches.has(dir)) return;
    if (this.watches.size >= this.max) throw new Error(`more than ${this.max} folders to watch`);
    try {
      this.open(dir, ino, false, (type, name) => this.changed(dir, type, name));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Gone meanwhile: its parent tells.
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw error;
    }
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || this.skip(entry.name)) continue;
      const path = join(dir, entry.name);
      const info = await stat(path).catch(() => undefined);
      if (info?.isDirectory()) await this.add(path, info.ino);
      if (this.stopped) return;
    }
  }

  private changed(dir: string, type: string, name: string | null): void {
    if (name !== null && this.skip(name)) return;
    this.options.onChange();
    if (name === null) return;
    // The folder itself may have gone: macOS tells it as a change under its own name.
    const own = this.watches.get(dir);
    if (own && (type === "rename" || name === basename(dir))) this.checkGone(dir, own.ino);
    // Only a "rename" adds, removes or moves something; a "change" is a file written.
    if (type !== "rename") return;
    // A folder came, went or moved: what is watched below that name is looked at again.
    const path = join(dir, name);
    void (async () => {
      const info = await stat(path).catch(() => undefined);
      if (this.stopped) return;
      const watched = this.watches.get(path);
      if (watched && info?.isDirectory() && watched.ino === info.ino) return;
      if (watched) this.forget(path);
      if (info?.isDirectory()) await this.add(path, info.ino);
    })().catch((error: Error) => this.fail(error));
  }

  private forget(path: string): void {
    for (const [dir, w] of this.watches) {
      if (dir === path || dir.startsWith(path + sep)) {
        w.watcher.close();
        this.watches.delete(dir);
      }
    }
    // A watched folder itself went: nothing tells what comes there again.
    const root = this.roots.find((r) => r === path || r.startsWith(path + sep));
    if (root !== undefined) this.fail(new Error(`${root} went away`));
  }
}
