// A folder on the server as it is: list it, add to it, rename, move and delete in it. Every path
// is relative to the folder and checked, links included, so nothing outside it can be reached.
// See spec/files.md.

import { randomBytes } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import {
  chown,
  copyFile,
  cp,
  link,
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { isId, NAMES_FILE, type NameLine } from "@allod/seal";
import { appendName, encryptedNameOf, readNames, removeName } from "@allod/seal/node";
import {
  changeLabels,
  cleanLabel,
  cleanLabels,
  LABELS_FILE,
  type LabelLine,
  readLabels,
} from "./labels.ts";

export interface Entry {
  name: string;
  /** Path in the space, "/" between folders. */
  path: string;
  dir: boolean;
  size: number;
  modified: string;
  /**
   * An encrypted file (`<id>.age`) or folder (`<id>`): its names line, to open in the browser
   * (name, type, size and date are in it). See spec/encryption.md.
   */
  encrypted?: NameLine;
  /** Its own labels (an encrypted item's are in its names line). */
  labels?: string[];
  /** A folder kept out of "All files". */
  hidden?: true;
}

/**
 * A names line as a client sent it, checked for its form (its content is the client's: the
 * server can't read it). Throws if it isn't one.
 */
export function nameLine(value: unknown, dir?: boolean): NameLine {
  const v = (value ?? {}) as Record<string, unknown>;
  const line = {
    id: String(v.id ?? ""),
    k: String(v.k ?? ""),
    n: String(v.n ?? ""),
    dir: v.dir === true,
  };
  if (
    !isId(line.id) ||
    !isId(line.k) ||
    !/^[A-Za-z0-9+/]+=*$/.test(line.n) ||
    line.n.length > 8192 ||
    (dir !== undefined && line.dir !== dir)
  )
    throw new FileSpaceError("not an encrypted name");
  return line;
}

/** The name on disk of an encrypted entry. */
export const encryptedDiskName = (line: Pick<NameLine, "id" | "dir">) =>
  line.dir ? line.id : `${line.id}.age`;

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
  /** The only name in it, when a single file of the folder is shared. */
  private readonly only: string | undefined;

  constructor(root: string, options: { writable: boolean; hide?: RegExp; only?: string }) {
    this.root = resolve(root);
    this.writable = options.writable;
    this.hide = options.hide;
    this.only = options.only;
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
    if (this.only !== undefined && name !== this.only) return false;
    return !name.startsWith(".") && !(this.hide?.test(name) ?? false);
  }

  /** What is in a folder. `labels`: with labels, for people of the place (not on share links). */
  async list(path: string, options: { labels?: boolean } = {}): Promise<Entry[]> {
    const dir = await this.resolve(path);
    const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
      throw new FileSpaceError(error.code === "ENOTDIR" ? "not a folder" : "no such folder", 404);
    });
    const lines = names.some((n) => encryptedNameOf(n)) ? await readNames(dir) : undefined;
    const labels =
      options.labels && this.only === undefined && names.includes(LABELS_FILE)
        ? await readLabels(dir)
        : undefined;
    const entries: Entry[] = [];
    for (const name of names) {
      if (!this.visible(name)) continue;
      const info = await stat(join(dir, name)).catch(() => undefined);
      if (!info || (!info.isFile() && !info.isDirectory())) continue;
      const rel = toPosix(relative(this.root, join(dir, name)));
      const entry: Entry = {
        name,
        path: rel,
        dir: info.isDirectory(),
        size: info.isDirectory() ? 0 : info.size,
        modified: info.mtime.toISOString(),
      };
      const form = encryptedNameOf(name);
      const line = form && form.dir === entry.dir ? lines?.get(form.id) : undefined;
      if (line && line.dir === entry.dir) entry.encrypted = line;
      const said = labels?.get(name);
      if (said?.labels.length && !entry.encrypted) entry.labels = said.labels;
      if (said?.hidden && entry.dir) entry.hidden = true;
      entries.push(entry);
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

  /** The names line of the encrypted entry at `abs`, if it is one. */
  async encryptedAt(abs: string): Promise<NameLine | undefined> {
    const form = encryptedNameOf(basename(abs));
    if (!form) return undefined;
    const line = (await readNames(dirname(abs))).get(form.id);
    if (!line || line.dir !== form.dir) return undefined;
    const info = await lstat(abs).catch(() => undefined);
    return info && info.isDirectory() === form.dir ? line : undefined;
  }

  /**
   * Gives encrypted entries of the folder `path` new names lines (a rename: the client sealed the
   * new name). Each must be there.
   */
  async rename(path: string, lines: readonly NameLine[]): Promise<void> {
    this.mustWrite();
    const dir = await this.resolve(path);
    for (const line of lines) {
      const abs = join(dir, encryptedDiskName(line));
      const info = await lstat(abs).catch(() => undefined);
      if (!info || info.isDirectory() !== line.dir) throw new FileSpaceError("no such file", 404);
    }
    for (const line of lines) await appendName(dir, line);
  }

  // ---------- labels ----------

  /** Adds and takes away labels of files and folders. An encrypted item's are sealed by the app. */
  async label(
    paths: readonly string[],
    change: { add?: readonly unknown[]; remove?: readonly unknown[] },
  ): Promise<void> {
    this.mustWrite();
    if ((change.add ?? []).some((l) => cleanLabel(l) === undefined))
      throw new FileSpaceError("a label is 1 to 64 characters");
    const add = cleanLabels(change.add ?? []);
    const drop = new Set(cleanLabels(change.remove ?? []).map((l) => l.toLowerCase()));
    // Everything is looked at first, so a wrong path changes nothing.
    const folders = new Map<string, LabelLine[]>();
    for (const path of paths) {
      const abs = await this.resolve(path);
      if (abs === this.root) throw new FileSpaceError("the folder itself can't have labels");
      const info = await stat(abs).catch(() => undefined);
      if (!info) throw new FileSpaceError("no such file", 404);
      if (await this.encryptedAt(abs))
        throw new FileSpaceError("an encrypted item's labels are set in the app, encrypted");
      const line: LabelLine = { name: basename(abs), labels: [] };
      if (info.isFile()) {
        line.size = info.size;
        line.modified = info.mtime.toISOString();
      }
      folders.set(dirname(abs), [...(folders.get(dirname(abs)) ?? []), line]);
    }
    for (const [dir, items] of folders)
      await this.changeLabels(dir, (lines) => {
        for (const item of items) {
          const before = lines.get(item.name);
          const labels = cleanLabels([
            ...(before?.labels ?? []).filter((l) => !drop.has(l.toLowerCase())),
            ...add,
          ]);
          lines.set(item.name, { ...item, labels, ...(before?.hidden ? { hidden: true } : {}) });
        }
        return true;
      });
  }

  /** Keeps a folder (and everything in it) out of "All files", or shows it there again. */
  async hideFolder(path: string, hidden: boolean): Promise<void> {
    this.mustWrite();
    const abs = await this.resolve(path);
    if (abs === this.root) throw new FileSpaceError("the folder itself can't be left out");
    if (!(await stat(abs).catch(() => undefined))?.isDirectory())
      throw new FileSpaceError("no such folder", 404);
    await this.changeLabels(dirname(abs), (lines) => {
      const { hidden: _, ...line } = lines.get(basename(abs)) ?? {
        name: basename(abs),
        labels: [],
      };
      lines.set(line.name, hidden ? { ...line, hidden: true } : line);
      return true;
    });
  }

  private changeLabels(dir: string, change: (lines: Map<string, LabelLine>) => boolean) {
    return changeLabels(dir, change, (path) => this.adopt(path)).catch((error) => {
      if (error instanceof FileSpaceError) throw error;
      throw new FileSpaceError("the labels can't be written there");
    });
  }

  /** What is said about the entry at `abs` (its labels), if anything. */
  async labelsAt(abs: string): Promise<LabelLine | undefined> {
    return (await readLabels(dirname(abs)).catch(() => undefined))?.get(basename(abs));
  }

  /**
   * Gives the entry now at `abs` the labels `line` holds, besides those it has. Labels never stop
   * what they go along with: what can't be written is left.
   */
  async giveLabels(abs: string, line: LabelLine | undefined): Promise<void> {
    if (!line) return;
    await this.changeLabels(dirname(abs), (lines) => {
      const name = basename(abs);
      const there = lines.get(name);
      lines.set(name, {
        ...line,
        name,
        labels: cleanLabels([...(there?.labels ?? []), ...line.labels]),
        ...(there?.hidden ? { hidden: true } : {}),
      });
      return true;
    }).catch(() => {});
  }

  /** Forgets the labels of a name in a folder (what had it is gone, or something new has it). */
  async dropLabels(abs: string): Promise<void> {
    await this.changeLabels(dirname(abs), (lines) => lines.delete(basename(abs))).catch(() => {});
  }

  /** The labels of a file something else moved (from `from` to `to`, paths) follow it. */
  async followLabels(from: string, to: string): Promise<boolean> {
    const old = join(this.root, from);
    const abs = await this.resolve(to);
    const line = await this.labelsAt(old);
    if (!line || (await lstat(old).catch(() => undefined))) return false;
    await this.giveLabels(abs, line);
    if (!(await this.labelsAt(abs))) return false;
    await this.dropLabels(old);
    return true;
  }

  /**
   * Makes a folder in `path`; returns its path. With `line`, an encrypted folder (named by its
   * id; its name is in the line, written first, so the folder is never there without it).
   */
  async mkdir(path: string, name: string, line?: NameLine): Promise<string> {
    this.mustWrite();
    if (line) name = encryptedDiskName(line);
    this.mustName(name, "folder");
    const abs = join(await this.resolve(path), name);
    if (line) await appendName(dirname(abs), line);
    try {
      await mkdir(abs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new FileSpaceError(`${name} exists already`, 409);
      throw new FileSpaceError("the folder can't be made there");
    }
    await this.adopt(abs);
    await this.dropLabels(abs);
    return toPosix(relative(this.root, abs));
  }

  /**
   * Renames or moves `path` to the folder `to` (default: where it is) as `name`. A taken name is
   * refused, unless `overwrite` (then what is there is deleted first).
   */
  async move(
    path: string,
    to: string | undefined,
    name: string,
    options: { overwrite?: boolean } = {},
  ): Promise<string> {
    this.mustWrite();
    this.mustName(name, "file");
    const from = await this.resolve(path);
    if (from === this.root) throw new FileSpaceError("the folder itself can't be moved");
    if (!(await lstat(from).catch(() => undefined))) throw new FileSpaceError("no such file", 404);
    const target = join(to === undefined ? dirname(from) : await this.resolve(to), name);
    await this.resolve(toPosix(relative(this.root, target)));
    if (target === from) return toPosix(relative(this.root, target));
    if (inside(from, target)) throw new FileSpaceError("a folder can't go into itself");
    // An encrypted entry keeps its name on disk (its id); its names line goes with it.
    const line = await this.encryptedAt(from);
    if (line && name !== basename(from))
      throw new FileSpaceError("an encrypted item is renamed in the app, not by its name on disk");
    const existed = await lstat(target).catch(() => undefined);
    if (existed) {
      if (!options.overwrite) throw new FileSpaceError(`${name} exists already`, 409);
      await rm(target, { recursive: true, force: true });
    }
    const labels = await this.labelsAt(from);
    const across = line && dirname(target) !== dirname(from);
    if (line && across) await appendName(dirname(target), line);
    await rename(from, target).catch(async () => {
      if (line && across) await removeName(dirname(target), line.id).catch(() => {});
      throw new FileSpaceError("it can't be moved there");
    });
    if (line && across) await removeName(dirname(from), line.id).catch(() => {});
    // What was overwritten keeps its labels for what took its place (how some apps save).
    if (!existed) await this.dropLabels(target);
    if (labels) {
      await this.giveLabels(target, labels);
      await this.dropLabels(from);
    }
    return toPosix(relative(this.root, target));
  }

  /** A file or folder in the space (the space itself for ""). */
  async info(path: string): Promise<Entry> {
    const abs = await this.resolve(path);
    const info = await stat(abs).catch(() => undefined);
    if (!info || (!info.isFile() && !info.isDirectory()))
      throw new FileSpaceError("no such file", 404);
    return {
      name: abs === this.root ? "" : basename(abs),
      path: toPosix(relative(this.root, abs)),
      dir: info.isDirectory(),
      size: info.isDirectory() ? 0 : info.size,
      modified: info.mtime.toISOString(),
    };
  }

  /**
   * Writes a file at `path` from a stream, into a folder that must be there. It is written to a
   * hidden file next to it first and then put in place, so a broken upload leaves nothing half
   * done. A file that is there is replaced only with `overwrite`; more than `limit` bytes are
   * refused (507). Returns whether the file is new.
   */
  async write(
    path: string,
    data: AsyncIterable<Uint8Array>,
    options: { overwrite?: boolean; limit?: number; modified?: Date } = {},
  ): Promise<{ path: string; created: boolean }> {
    this.mustWrite();
    const name = path
      .split("/")
      .filter((p) => p !== "" && p !== ".")
      .at(-1);
    if (!name) throw new FileSpaceError("the folder itself can't be written");
    this.mustName(name, "file");
    const abs = await this.resolve(path);
    const dir = dirname(abs);
    if (!(await stat(dir).catch(() => undefined))?.isDirectory())
      throw new FileSpaceError("the folder it goes into is not there", 409);
    const existing = await lstat(abs).catch(() => undefined);
    if (existing?.isDirectory()) throw new FileSpaceError(`${name} is a folder`, 409);
    if (existing && !options.overwrite) throw new FileSpaceError(`${name} exists already`, 412);
    const limit = options.limit ?? Number.POSITIVE_INFINITY;
    const tmp = join(dir, `.allod-${randomBytes(8).toString("hex")}.part`);
    let written = 0;
    const counter = async function* (source: AsyncIterable<Uint8Array>) {
      for await (const chunk of source) {
        written += chunk.length;
        if (written > limit) throw new FileSpaceError("there is not enough room for this", 507);
        yield chunk;
      }
    };
    const out = createWriteStream(tmp, { flags: "wx" });
    try {
      await pipeline(data, counter, out);
      if (options.modified) await utimes(tmp, options.modified, options.modified);
      if (options.overwrite) await rename(tmp, abs);
      else {
        // A link never overwrites: a file that appeared meanwhile stays.
        await link(tmp, abs).catch((error: NodeJS.ErrnoException) => {
          throw error.code === "EEXIST" ? new FileSpaceError(`${name} exists already`, 412) : error;
        });
        await rm(tmp, { force: true });
      }
    } catch (error) {
      // A stream that fails early may still be opening its file: wait for it, then remove it.
      if (!out.closed) await new Promise<void>((done) => out.once("close", () => done()));
      await rm(tmp, { force: true });
      throw error;
    }
    await this.adopt(abs);
    if (!existing) await this.dropLabels(abs);
    return { path: toPosix(relative(this.root, abs)), created: !existing };
  }

  /**
   * Copies a file, or a folder with what is visible in it, to the folder `to` (default: where it
   * is) as `name`. A taken name is refused (412), unless `overwrite`.
   */
  async copy(
    path: string,
    to: string | undefined,
    name: string,
    options: { overwrite?: boolean } = {},
  ): Promise<string> {
    this.mustWrite();
    this.mustName(name, "file");
    const from = await this.resolve(path);
    if (from === this.root) throw new FileSpaceError("the folder itself can't be copied");
    const info = await stat(from).catch(() => undefined);
    if (!info || (!info.isFile() && !info.isDirectory()))
      throw new FileSpaceError("no such file", 404);
    const target = join(to === undefined ? dirname(from) : await this.resolve(to), name);
    await this.resolve(toPosix(relative(this.root, target)));
    if (target === from) throw new FileSpaceError("a file can't be copied onto itself", 403);
    if (inside(from, target)) throw new FileSpaceError("a folder can't go into itself");
    // An encrypted entry is copied under its id, into another folder, with its names line.
    const line = await this.encryptedAt(from);
    if (line && (name !== basename(from) || dirname(target) === dirname(from)))
      throw new FileSpaceError("an encrypted item is copied to another folder, as it is");
    if (!(await stat(dirname(target)).catch(() => undefined))?.isDirectory())
      throw new FileSpaceError("the folder it goes into is not there", 409);
    const existed = await lstat(target).catch(() => undefined);
    if (existed) {
      if (!options.overwrite) throw new FileSpaceError(`${name} exists already`, 412);
      await rm(target, { recursive: true, force: true });
    }
    await cp(from, target, {
      recursive: true,
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
      // Links are copied as links (they lead where they led; reading checks them again).
      verbatimSymlinks: true,
      // Hidden files stay behind, but not the names of encrypted items in it, nor labels.
      filter: (source) =>
        source === from ||
        this.visible(basename(source)) ||
        basename(source) === NAMES_FILE ||
        basename(source) === LABELS_FILE,
    }).catch((error: NodeJS.ErrnoException) => {
      throw error.code === "EEXIST"
        ? new FileSpaceError(`${name} exists already`, 412)
        : new FileSpaceError("it can't be copied there");
    });
    if (line) await appendName(dirname(target), line);
    await this.adopt(target);
    if (!existed) await this.dropLabels(target);
    await this.giveLabels(target, await this.labelsAt(from));
    return toPosix(relative(this.root, target));
  }

  /** Sets when a file or folder was last changed (a client's own date for it). */
  async touch(path: string, modified: Date): Promise<void> {
    this.mustWrite();
    const abs = await this.resolve(path);
    if (abs === this.root) return;
    await utimes(abs, modified, modified).catch(() => {
      throw new FileSpaceError("no such file", 404);
    });
  }

  /** Deletes a file, or a folder with everything in it. */
  async remove(path: string): Promise<void> {
    this.mustWrite();
    const abs = await this.resolve(path);
    if (abs === this.root) throw new FileSpaceError("the folder itself can't be deleted");
    if (!(await lstat(abs).catch(() => undefined))) throw new FileSpaceError("no such file", 404);
    const line = await this.encryptedAt(abs);
    await rm(abs, { recursive: true, force: true });
    if (line) await removeName(dirname(abs), line.id).catch(() => {});
    await this.dropLabels(abs);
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
      await this.dropLabels(target);
      return toPosix(relative(this.root, target));
    }
  }

  /**
   * Run as root, what Allod makes in the folder gets the folder's owner and group, so it stays
   * the user's. Otherwise it belongs to whoever runs Allod.
   */
  async adopt(abs: string): Promise<void> {
    if (process.getuid?.() !== 0) return;
    const owner = await stat(this.root).catch(() => undefined);
    if (owner) await chown(abs, owner.uid, owner.gid).catch(() => {});
  }
}
