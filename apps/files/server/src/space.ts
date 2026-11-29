// A folder on the server as it is: list it, add to it, rename, move and delete in it. Every path
// is relative to the folder and checked, links included, so nothing outside it can be reached.
// See spec/files.md.

import { constants } from "node:fs";
import {
  chown,
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface Entry {
  name: string;
  /** Path in the space, "/" between folders. */
  path: string;
  dir: boolean;
  size: number;
  modified: string;
}

/** Something the user asked that can't be done (a taken name, a missing folder). */
export class FileSpaceError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** True for a name a file or folder may have. */
export function validName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    name !== "." &&
    name !== ".." &&
    !/[/\\\0]/.test(name) &&
    name.trim() === name
  );
}

const toPosix = (path: string) => (sep === "/" ? path : path.split(sep).join("/"));

/** True if `path` is `folder` or lies below it. */
function inside(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export class FileSpace {
  readonly root: string;
  readonly writable: boolean;
  /** Names left out of listings (besides hidden ones), e.g. sidecars in a Photos library. */
  private readonly hide: RegExp | undefined;

  constructor(root: string, options: { writable: boolean; hide?: RegExp }) {
    this.root = resolve(root);
    this.writable = options.writable;
    this.hide = options.hide;
  }

  /**
   * The absolute path of `path` in the space; refuses anything that leads outside it, and hidden
   * files and folders (they aren't listed, so they aren't reachable either).
   */
  async resolve(path: string): Promise<string> {
    const parts = path.split("/").filter((p) => p !== "" && p !== ".");
    if (parts.some((p) => p === ".." || p.includes("\0") || p.includes("\\"))) {
      throw new FileSpaceError("not a path in this folder");
    }
    if (!parts.every((p) => this.visible(p))) throw new FileSpaceError("no such file", 404);
    const realRoot = await realpath(this.root).catch(() => {
      throw new FileSpaceError("this folder is not there; is the drive mounted?", 404);
    });
    // Links may point anywhere: the deepest part that exists must really be inside (what doesn't
    // exist yet can't be a link).
    const abs = join(this.root, ...parts);
    let existing = abs;
    let real = await realpath(existing).catch(() => undefined);
    while (!real && existing !== this.root) {
      existing = dirname(existing);
      real = await realpath(existing).catch(() => undefined);
    }
    if (!real || !inside(realRoot, real)) throw new FileSpaceError("not a path in this folder");
    return abs;
  }

  private visible(name: string): boolean {
    return !name.startsWith(".") && !(this.hide?.test(name) ?? false);
  }

  async list(path: string): Promise<Entry[]> {
    const dir = await this.resolve(path);
    const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
      throw new FileSpaceError(error.code === "ENOTDIR" ? "not a folder" : "no such folder", 404);
    });
    const entries: Entry[] = [];
    for (const name of names) {
      if (!this.visible(name)) continue;
      const info = await stat(join(dir, name)).catch(() => undefined);
      if (!info || (!info.isFile() && !info.isDirectory())) continue;
      const rel = toPosix(relative(this.root, join(dir, name)));
      entries.push({
        name,
        path: rel,
        dir: info.isDirectory(),
        size: info.isDirectory() ? 0 : info.size,
        modified: info.mtime.toISOString(),
      });
    }
    return entries.sort(
      (a, b) =>
        Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }),
    );
  }

  /** The absolute path of an existing file (not a folder). */
  async file(path: string): Promise<string> {
    const abs = await this.resolve(path);
    const info = await stat(abs).catch(() => undefined);
    if (!info?.isFile() || !this.visible(basename(abs)))
      throw new FileSpaceError("no such file", 404);
    return abs;
  }

  private mustWrite(): void {
    if (!this.writable) throw new FileSpaceError("you can only look at this folder", 403);
  }

  private mustName(name: string, what: "file" | "folder"): void {
    if (!name.trim()) throw new FileSpaceError(`the ${what} needs a name`);
    if (!validName(name)) throw new FileSpaceError(`${name} is not a name a ${what} can have`);
    if (!this.visible(name))
      throw new FileSpaceError(`a ${what} called ${name} would be hidden; choose another name`);
  }

  /** Makes a folder in `path`; returns its path. */
  async mkdir(path: string, name: string): Promise<string> {
    this.mustWrite();
    this.mustName(name, "folder");
    const abs = join(await this.resolve(path), name);
    try {
      await mkdir(abs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new FileSpaceError(`${name} exists already`, 409);
      throw new FileSpaceError("the folder can't be made there");
    }
    await this.adopt(abs);
    return toPosix(relative(this.root, abs));
  }

  /** Renames or moves `path` to the folder `to` (default: where it is) as `name`; no overwriting. */
  async move(path: string, to: string | undefined, name: string): Promise<string> {
    this.mustWrite();
    this.mustName(name, "file");
    const from = await this.resolve(path);
    if (from === this.root) throw new FileSpaceError("the folder itself can't be moved");
    if (!(await lstat(from).catch(() => undefined))) throw new FileSpaceError("no such file", 404);
    const target = join(to === undefined ? dirname(from) : await this.resolve(to), name);
    await this.resolve(toPosix(relative(this.root, target)));
    if (target === from) return toPosix(relative(this.root, target));
    if (inside(from, target)) throw new FileSpaceError("a folder can't go into itself");
    if (await lstat(target).catch(() => undefined))
      throw new FileSpaceError(`${name} exists already`, 409);
    await rename(from, target).catch(() => {
      throw new FileSpaceError("it can't be moved there");
    });
    return toPosix(relative(this.root, target));
  }

  /** Deletes a file, or a folder with everything in it. */
  async remove(path: string): Promise<void> {
    this.mustWrite();
    const abs = await this.resolve(path);
    if (abs === this.root) throw new FileSpaceError("the folder itself can't be deleted");
    if (!(await lstat(abs).catch(() => undefined))) throw new FileSpaceError("no such file", 404);
    await rm(abs, { recursive: true, force: true });
  }

  /**
   * Puts a file from elsewhere on the server (an upload) into folder `path` under `rel` (a name,
   * or "Folder/name" from a dropped folder; missing folders are made). A taken name gets " (2)".
   * The source is moved, or copied and removed across disks. Returns the new path.
   */
  async put(source: string, path: string, rel: string): Promise<string> {
    this.mustWrite();
    const parts = rel.split("/").filter(Boolean);
    if (parts.length === 0) throw new FileSpaceError("the file has no name");
    for (const part of parts) this.mustName(part, "file");
    let dir = await this.resolve(path);
    for (const folder of parts.slice(0, -1)) {
      // Checked before each step: a folder that is there may be a link that leads outside.
      dir = await this.resolve(toPosix(relative(this.root, join(dir, folder))));
      const made = await mkdir(dir).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw new FileSpaceError("a folder can't be made there");
          return false;
        },
      );
      if (made) await this.adopt(dir);
    }
    await this.resolve(toPosix(relative(this.root, dir)));
    const name = parts.at(-1) as string;
    const ext = extname(name);
    const stem = name.slice(0, name.length - ext.length);
    for (let n = 1; ; n++) {
      const target = join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
      if (await lstat(target).catch(() => undefined)) continue;
      try {
        // A link is a move that never overwrites; across disks it is a copy.
        await link(source, target).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "EEXIST") throw error;
          return copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      await rm(source, { force: true });
      await this.adopt(target);
      return toPosix(relative(this.root, target));
    }
  }

  /**
   * Run as root, what Allod makes in the folder gets the folder's owner and group, so it stays
   * the user's. Otherwise it belongs to whoever runs Allod.
   */
  private async adopt(abs: string): Promise<void> {
    if (process.getuid?.() !== 0) return;
    const owner = await stat(this.root).catch(() => undefined);
    if (owner) await chown(abs, owner.uid, owner.gid).catch(() => {});
  }
}
