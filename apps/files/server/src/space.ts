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
import { isId, NAMES_FILE, type NameLine, newId } from "@allod/seal";
import { appendName, encryptedNameOf, readNames, removeName } from "@allod/seal/node";
import {
  changeItems,
  cleanLabel,
  cleanLabels,
  ITEMS_FILE,
  type ItemLine,
  type RefLine,
  readFolder,
  readItems,
  recallGone,
  rememberGone,
} from "./items.ts";
import { isShelf, LOOSE_FOLDER, looseItem, shelfFor } from "./loose.ts";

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
  /** A loose one's path before it was released from its folder. */
  from?: string;
  /** Its own for good, once there is something to remember of it (see items.ts). */
  id?: string;
  /** The folder listed only shows it too: `path` is where it really is. */
  extra?: true;
  /** The other folders that show it (paths). */
  also?: string[];
}

/** Where things are by their id, and which folders show them too: what an index knows. */
export interface Places {
  /** The paths of what has this id, the likeliest first; `fresh`: after looking again. */
  paths(id: string, fresh: boolean): Promise<string[]>;
  /** The folders that show it (as far as is known without looking). */
  folders(id: string): Promise<string[]>;
  /** A folder shows it from now on, or not any more. */
  note(id: string, folder: string, shown: boolean): void;
  /** The folders outside of `path` that show it, or something in it (as far as is known). */
  foldersOf(path: string): Promise<string[]>;
}

/** Something released from its folder, or put back: where it was and where it is now. */
export interface Moved {
  from: string;
  to: string;
  /** An encrypted file: the labels it gets (`labels`) are for the app to seal. */
  encrypted?: NameLine;
  labels?: string[];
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

/** What was said of a file still holds; its content's hash only if it is as it was. */
function sameFile(before: ItemLine | undefined, now: ItemLine): Partial<ItemLine> {
  if (!before) return {};
  if (before.size === now.size && before.modified === now.modified) return before;
  const { sha256: _, ...rest } = before;
  return rest;
}

export class FileSpace {
  readonly root: string;
  readonly writable: boolean;
  /** Names left out of listings (besides hidden ones), e.g. sidecars in a Photos library. */
  private readonly hide: RegExp | undefined;
  /** The only name in it, when a single file of the folder is shared. */
  private readonly only: string | undefined;
  /** Where things are by their id: without it, folders only show what is in them. */
  private readonly places: Places | undefined;

  constructor(
    root: string,
    options: { writable: boolean; hide?: RegExp; only?: string; places?: Places },
  ) {
    this.root = resolve(root);
    this.writable = options.writable;
    this.hide = options.hide;
    this.only = options.only;
    this.places = options.places;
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
      options.labels && this.only === undefined && names.includes(ITEMS_FILE)
        ? await readItems(dir)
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
      if (said?.from && looseItem(rel, entry.dir) === rel) entry.from = said.from;
      if (said?.id) entry.id = said.id;
      if (said?.linked && this.places && said.id) {
        const here = toPosix(relative(this.root, dir));
        const also = (await this.places.folders(said.id)).filter((f) => f !== here);
        if (also.length) entry.also = also;
      }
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
    const folders = new Map<string, ItemLine[]>();
    for (const path of paths) {
      const abs = await this.resolve(path);
      if (abs === this.root) throw new FileSpaceError("the folder itself can't have labels");
      const info = await stat(abs).catch(() => undefined);
      if (!info) throw new FileSpaceError("no such file", 404);
      if (await this.encryptedAt(abs))
        throw new FileSpaceError("an encrypted item's labels are set in the app, encrypted");
      const line: ItemLine = { name: basename(abs), labels: [] };
      if (info.isFile()) {
        line.size = info.size;
        line.modified = info.mtime.toISOString();
      }
      folders.set(dirname(abs), [...(folders.get(dirname(abs)) ?? []), line]);
    }
    for (const [dir, items] of folders)
      await this.changeItems(dir, (lines) => {
        for (const item of items) {
          const before = lines.get(item.name);
          const labels = cleanLabels([
            ...(before?.labels ?? []).filter((l) => !drop.has(l.toLowerCase())),
            ...add,
          ]);
          lines.set(item.name, { ...sameFile(before, item), ...item, labels });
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
    await this.changeItems(dirname(abs), (lines) => {
      const { hidden: _, ...line } = lines.get(basename(abs)) ?? {
        name: basename(abs),
        labels: [],
      };
      lines.set(line.name, hidden ? { ...line, hidden: true } : line);
      return true;
    });
  }

  private changeItems(
    dir: string,
    change: (lines: Map<string, ItemLine>, refs: Map<string, RefLine>) => boolean,
  ) {
    return changeItems(dir, change, (path) => this.adopt(path)).catch((error) => {
      if (error instanceof FileSpaceError) throw error;
      throw new FileSpaceError("the labels can't be written there");
    });
  }

  /** What is said about the entry at `abs` (its labels), if anything. */
  async labelsAt(abs: string): Promise<ItemLine | undefined> {
    return (await readItems(dirname(abs)).catch(() => undefined))?.get(basename(abs));
  }

  /**
   * Gives the entry now at `abs` the labels `line` holds, besides those it has. Labels never stop
   * what they go along with: what can't be written is left.
   */
  async giveLabels(abs: string, line: ItemLine | undefined): Promise<void> {
    if (!line) return;
    await this.changeItems(dirname(abs), (lines) => {
      const name = basename(abs);
      const there = lines.get(name);
      lines.set(name, {
        ...line,
        name,
        labels: cleanLabels([...(there?.labels ?? []), ...line.labels]),
        ...(there?.hidden ? { hidden: true } : {}),
        // Other folders show what was there: they show what took its place.
        ...(there?.linked && there.id ? { id: there.id, linked: true } : {}),
      });
      return true;
    }).catch(() => {});
  }

  /**
   * Forgets what was said of a name in a folder (what had it is gone, or something new has it).
   * `deleted`: for a moment it is still known, for programs that save by deleting first.
   */
  async dropLabels(abs: string, deleted = false): Promise<void> {
    await this.changeItems(dirname(abs), (lines) => {
      const line = lines.get(basename(abs));
      if (line && deleted) rememberGone(abs, line);
      return lines.delete(basename(abs));
    }).catch(() => {});
  }

  /** Notes a file's size, date and content as they are now, and gives it an id of its own. */
  async noteFile(path: string, now: Partial<ItemLine>): Promise<void> {
    const abs = await this.resolve(path);
    await this.changeItems(dirname(abs), (lines) => {
      const line = lines.get(basename(abs));
      if (!line) return false;
      const { sha256: _, ...rest } = line;
      lines.set(line.name, { ...rest, ...now });
      return true;
    }).catch(() => {});
  }

  /**
   * Gives an entry another id: a copy something else made came with the first one's. Answers
   * whether it has one now.
   */
  async renewId(path: string): Promise<boolean> {
    const abs = await this.resolve(path);
    let renewed = false;
    await this.changeItems(dirname(abs), (lines) => {
      const line = lines.get(basename(abs));
      if (!line) return false;
      const { id: _, from: __, linked: ___, ...rest } = line;
      lines.set(line.name, rest);
      renewed = true;
      return true;
    });
    return renewed;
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
   * refused, unless `overwrite` (then what is there is deleted first). `saving`: a program may be
   * putting a new version where it just deleted the old one, whose labels it then gets.
   */
  async move(
    path: string,
    to: string | undefined,
    name: string,
    options: { overwrite?: boolean; saving?: boolean } = {},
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
    const isDir = (await stat(from).catch(() => undefined))?.isDirectory() ?? false;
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
    const was = toPosix(relative(this.root, from));
    const now = toPosix(relative(this.root, target));
    if (labels) {
      // In a folder of the user's again, it isn't loose any more.
      const { from: _, ...settled } = labels;
      await this.giveLabels(target, looseItem(now, isDir) === now ? labels : settled);
      await this.dropLabels(from);
    } else if (options.saving && !existed && !isDir)
      await this.giveLabels(target, recallGone(target));
    // In a folder that showed it already, it is there once.
    const id = line?.id ?? (labels?.linked ? labels.id : undefined);
    if (id)
      await this.changeItems(dirname(target), (_, refs) => {
        if (!refs.delete(id)) return false;
        this.places?.note(id, toPosix(relative(this.root, dirname(target))), false);
        return true;
      }).catch(() => {});
    if (isDir) await this.followFolder(was, now);
    return now;
  }

  // ---------- in several folders ----------

  /** The id of the entry at `path`, if it has one (an encrypted one's is its name). */
  private async idAt(path: string): Promise<string | undefined> {
    const abs = await this.resolve(path);
    if (!(await lstat(abs).catch(() => undefined))) return undefined;
    return encryptedNameOf(basename(abs))?.id ?? (await this.labelsAt(abs))?.id;
  }

  /** Where the thing with this id is now; undefined if it is gone (or in the bin). */
  private async find(id: string, hint: string): Promise<string | undefined> {
    const has = (path: string) =>
      this.idAt(path).then(
        (is) => is === id,
        () => false,
      );
    if (hint && (await has(hint))) return hint;
    // What was known is mostly right, and looking again takes a while in a big place.
    for (const fresh of [false, true])
      for (const path of (await this.places?.paths(id, fresh)) ?? [])
        if (await has(path)) return path;
    return undefined;
  }

  /**
   * What the folder `path` shows besides what is in it: things that are in another folder, each
   * with the path where it really is. What is gone, or in the bin, isn't among them.
   */
  async extras(path: string): Promise<Entry[]> {
    if (!this.places || this.only !== undefined) return [];
    const { refs } = await readFolder(await this.resolve(path));
    const out: Entry[] = [];
    const lists = new Map<string, Promise<Entry[]>>();
    for (const { ref, path: hint } of refs.values()) {
      const at = await this.find(ref, hint);
      if (!at) continue;
      const parent = at.split("/").slice(0, -1).join("/");
      let list = lists.get(parent);
      if (!list) {
        list = this.list(parent, { labels: true }).catch(() => []);
        lists.set(parent, list);
      }
      const entry = (await list).find((e) => e.path === at);
      // Moved into this very folder by something else: it is here once.
      const here = toPosix(relative(this.root, await this.resolve(path)));
      if (entry && parent !== here) out.push({ ...entry, id: ref, extra: true });
    }
    return out;
  }

  /** The other folders that show the thing at `path`, or something in it. */
  async shownIn(path: string): Promise<string[]> {
    if (!this.places) return [];
    const at = toPosix(relative(this.root, await this.resolve(path)));
    const id = await this.idAt(at);
    const own = id ? await this.places.folders(id) : [];
    const parent = at.split("/").slice(0, -1).join("/");
    const all = [...own.filter((f) => f !== parent), ...(await this.places.foldersOf(at))];
    return [...new Set(all)].sort();
  }

  /** How many things the folder `path`, and those in it, only show. */
  async countExtras(path: string): Promise<number> {
    let n = (await this.extras(path)).length;
    for (const e of await this.list(path)) if (e.dir) n += await this.countExtras(e.path);
    return n;
  }

  /** Shows a file or folder in the folder `to` too. It stays where it is. */
  async addPlace(path: string, to: string): Promise<void> {
    this.mustWrite();
    if (!this.places) throw new FileSpaceError("things are in one folder only in this place");
    const abs = await this.resolve(path);
    const folder = await this.resolve(to);
    const at = toPosix(relative(this.root, abs));
    const into = toPosix(relative(this.root, folder));
    const info = await stat(abs).catch(() => undefined);
    if (!info || (!info.isFile() && !info.isDirectory()) || abs === this.root || isShelf(at))
      throw new FileSpaceError("no such file", 404);
    if (!(await stat(folder).catch(() => undefined))?.isDirectory())
      throw new FileSpaceError("no such folder", 404);
    if (isShelf(into) || (!into && !info.isDirectory()))
      throw new FileSpaceError("a file is only shown in folders");
    if (dirname(abs) === folder) throw new FileSpaceError("it is in that folder already", 409);
    if (info.isDirectory() && inside(abs, folder))
      throw new FileSpaceError("a folder can't be shown in itself");
    const name = basename(abs);
    let id = encryptedNameOf(name)?.id;
    await this.changeItems(dirname(abs), (lines) => {
      const line = lines.get(name);
      id ??= line?.id ?? newId();
      lines.set(name, {
        name,
        labels: [],
        ...(info.isFile() ? { size: info.size, modified: info.mtime.toISOString() } : {}),
        ...line,
        id,
        linked: true,
      });
      return true;
    });
    const ref = id as string;
    await this.changeItems(folder, (_, refs) => {
      refs.set(ref, { ref, path: at });
      return true;
    });
    this.places.note(ref, into, true);
  }

  /** The folder `folder` doesn't show the thing with this id any more; the thing itself stays. */
  async removePlace(folder: string, id: string): Promise<void> {
    this.mustWrite();
    let gone: RefLine | undefined;
    await this.changeItems(await this.resolve(folder), (_, refs) => {
      gone = refs.get(id);
      return refs.delete(id);
    });
    if (!gone) throw new FileSpaceError("it isn't shown in this folder", 404);
    const here = toPosix(relative(this.root, await this.resolve(folder)));
    this.places?.note(id, here, false);
    const at = await this.find(id, gone.path);
    if (!at || (await this.places?.folders(id))?.length) return;
    const abs = await this.resolve(at);
    await this.changeItems(dirname(abs), (lines) => {
      const { linked: _, ...line } = lines.get(basename(abs)) ?? { name: "", labels: [] };
      if (line.name) lines.set(line.name, line);
      return !!line.name;
    }).catch(() => {});
  }

  // ---------- loose files ----------

  /** The folders loose things are kept in: "Unsorted", its years and their months, if there. */
  private async shelves(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (rel: string) => {
      const entries = await readdir(join(this.root, rel), { withFileTypes: true }).catch(() => []);
      if (!entries.length) return;
      out.push(rel);
      for (const e of entries)
        if (e.isDirectory() && isShelf(`${rel}/${e.name}`)) await walk(`${rel}/${e.name}`);
    };
    await walk(LOOSE_FOLDER);
    return out;
  }

  /** Files and folders in no folder of the user's: those in "Unsorted", and files at the top. */
  async loose(): Promise<Entry[]> {
    const lists = await Promise.all(
      ["", ...(await this.shelves())].map((path) => this.list(path, { labels: true })),
    );
    return lists.flat().filter((e) => looseItem(e.path, e.dir) === e.path);
  }

  /** How many of them there are, and how many lie at the top (to be tidied up). */
  async countLoose(): Promise<{ all: number; top: number }> {
    const count = async (rel: string) =>
      (await readdir(join(this.root, rel), { withFileTypes: true }).catch(() => [])).filter((e) => {
        const path = rel ? `${rel}/${e.name}` : e.name;
        return (
          this.visible(e.name) &&
          (e.isFile() || e.isDirectory()) &&
          looseItem(path, e.isDirectory()) === path
        );
      }).length;
    const top = await count("");
    let all = top;
    for (const shelf of await this.shelves()) all += await count(shelf);
    return { all, top };
  }

  /** Makes the folders of `path` that aren't there; each step is checked like any path. */
  async folders(path: string): Promise<string> {
    let dir = this.root;
    for (const folder of path.split("/").filter(Boolean)) {
      dir = await this.resolve(toPosix(relative(this.root, join(dir, folder))));
      // An encrypted folder can't be made again: its name was in its names line.
      if (encryptedNameOf(folder) && !(await lstat(dir).catch(() => undefined)))
        throw new FileSpaceError("its encrypted folder is gone; put it in another one", 409);
      const made = await mkdir(dir).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw new FileSpaceError("its folder can't be made");
          return false;
        },
      );
      if (made) await this.adopt(dir);
      if (!(await stat(dir).catch(() => undefined))?.isDirectory())
        throw new FileSpaceError(`a file is where the folder ${folder} would be`, 409);
    }
    return dir;
  }

  /** Where a new loose file with this date goes; the folder is made. */
  async looseFolder(date: Date): Promise<string> {
    this.mustWrite();
    const path = shelfFor(date);
    await this.folders(path);
    return path;
  }

  /** Moves something to a folder that is there, under a free name: " (2)" if its own is taken. */
  private async moveFree(path: string, to: string, name = basename(path)): Promise<string> {
    const abs = await this.resolve(path);
    const info = await lstat(abs).catch(() => undefined);
    if (!info) throw new FileSpaceError("no such file", 404);
    const ext = info.isDirectory() ? "" : extname(name);
    const stem = name.slice(0, name.length - ext.length);
    const dir = await this.resolve(to);
    // An encrypted one is named by its id, which nothing else has.
    if (await this.encryptedAt(abs)) return this.move(path, to, basename(path));
    for (let n = 1; n < 1000; n++) {
      const free = n === 1 ? name : `${stem} (${n})${ext}`;
      if (join(dir, free) === abs) return path;
      if (await lstat(join(dir, free)).catch(() => undefined)) continue;
      return this.move(path, to, free);
    }
    throw new FileSpaceError(`${name} is taken too often there`, 409);
  }

  /** Notes on a loose thing where it was released from. */
  private async cameFrom(path: string, from: string): Promise<void> {
    const abs = await this.resolve(path);
    const info = await stat(abs);
    await this.changeItems(dirname(abs), (lines) => {
      lines.set(basename(abs), {
        name: basename(abs),
        labels: [],
        ...(info.isFile() ? { size: info.size, modified: info.mtime.toISOString() } : {}),
        ...lines.get(basename(abs)),
        from,
      });
      return true;
    });
  }

  /**
   * Releases a file or folder from the folder it is in: it is loose then, and remembers where it
   * was. A folder stays together, unless `apart`: then each file in it is loose on its own, with
   * the labels of the folders it was in and `label`, and folders left empty go.
   */
  async release(path: string, options: { apart?: boolean; label?: string } = {}): Promise<Moved[]> {
    this.mustWrite();
    const abs = await this.resolve(path);
    const was = toPosix(relative(this.root, abs));
    if (abs === this.root || isShelf(was))
      throw new FileSpaceError("this can't be released from its folder");
    const info = await stat(abs).catch(() => undefined);
    if (!info || (!info.isFile() && !info.isDirectory()))
      throw new FileSpaceError("no such file", 404);
    const dir = info.isDirectory();
    if (dir && options.apart) return this.takeApart(was, options.label);
    const loose = looseItem(was, dir) === was;
    if (loose && was.includes("/")) throw new FileSpaceError("it is in no folder already", 409);
    const to = await this.looseFolder(dir ? new Date() : info.mtime);
    const line = await this.encryptedAt(abs);
    const now = await this.moveFree(was, to);
    // A file at the top was in no folder: nowhere to put it back to.
    if (!loose) await this.cameFrom(now, was);
    return [{ from: was, to: now, ...(line && !dir ? { encrypted: line } : {}) }];
  }

  private async takeApart(top: string, label: string | undefined): Promise<Moved[]> {
    if (label !== undefined && !cleanLabel(label))
      throw new FileSpaceError("a label is 1 to 64 characters");
    const files: { path: string; labels: string[] }[] = [];
    const dirs: string[] = [];
    // Everything is looked at first: a folder that can't be taken apart stays whole.
    const look = async (path: string, above: string[]) => {
      const abs = await this.resolve(path);
      if (await this.encryptedAt(abs))
        throw new FileSpaceError("an encrypted folder is only released as a whole", 409);
      const labels = [...above, ...((await this.labelsAt(abs))?.labels ?? [])];
      dirs.push(path);
      for (const e of await this.list(path)) {
        if ((await lstat(await this.resolve(e.path))).isSymbolicLink()) continue;
        if (e.dir) await look(e.path, labels);
        else files.push({ path: e.path, labels });
      }
    };
    await look(top, label ? [label] : []);
    // A loose folder's files go back to where it was.
    const home = (await this.labelsAt(await this.resolve(top)))?.from ?? top;
    const moved: Moved[] = [];
    for (const file of files) {
      const abs = await this.resolve(file.path);
      const line = await this.encryptedAt(abs);
      const now = await this.moveFree(file.path, await this.looseFolder((await stat(abs)).mtime));
      await this.cameFrom(now, home + file.path.slice(top.length));
      const labels = cleanLabels(file.labels);
      if (!line && labels.length) await this.label([now], { add: labels });
      moved.push({ from: file.path, to: now, ...(line ? { encrypted: line, labels } : {}) });
    }
    for (const path of dirs.reverse()) await this.removeEmpty(path);
    return moved;
  }

  /** Removes a folder with nothing in it but what Allod or a file manager left there. */
  private async removeEmpty(path: string): Promise<void> {
    const abs = await this.resolve(path);
    const left = await readdir(abs).catch(() => ["?"]);
    const litter =
      /^(\.allod-files\.jsonl|\.allod-names\.jsonl|\.DS_Store|\._.*|Thumbs\.db|desktop\.ini)$/;
    if (!left.every((name) => litter.test(name))) return;
    await rm(abs, { recursive: true, force: true });
    await this.dropLabels(abs);
  }

  /**
   * `now` took the place of `was` (encrypted, or decrypted): it was released from the same folder,
   * and is shown in the same ones. An encrypted one has its id in its name; a plain one gets it.
   */
  async succeed(was: string, now: string): Promise<void> {
    if (was === now) return;
    const line = await this.labelsAt(await this.resolve(was));
    if (!line?.from && !line?.linked) return;
    const { from, linked } = line;
    const id = await this.idAt(was);
    const abs = await this.resolve(now);
    const info = await stat(abs);
    await this.changeItems(dirname(abs), (lines) => {
      const there = lines.get(basename(abs));
      lines.set(basename(abs), {
        name: basename(abs),
        labels: [],
        ...(info.isFile() ? { size: info.size, modified: info.mtime.toISOString() } : {}),
        ...there,
        ...(id ? { id } : {}),
        ...(from ? { from } : {}),
        ...(linked ? { linked } : {}),
      });
      return true;
    });
  }

  /** Puts a loose thing back where it was released from; folders that are gone are made again. */
  async putBack(path: string): Promise<Moved> {
    this.mustWrite();
    const abs = await this.resolve(path);
    const from = (await this.labelsAt(abs))?.from;
    if (!from) throw new FileSpaceError("it isn't known where it was", 409);
    const parts = from.split("/").filter(Boolean);
    const name = parts.pop() as string;
    const parent = parts.join("/");
    await this.folders(parent);
    const was = toPosix(relative(this.root, abs));
    return { from: was, to: await this.moveFree(was, parent, name) };
  }

  /** Moves the files at the top of the place to where loose ones are kept. */
  async tidy(): Promise<Moved[]> {
    this.mustWrite();
    const moved: Moved[] = [];
    for (const e of await this.list("")) {
      // A link stays: it may lead somewhere by where it lies.
      if (e.dir || (await lstat(join(this.root, e.path))).isSymbolicLink()) continue;
      moved.push(...(await this.release(e.path)));
    }
    return moved;
  }

  /** A folder went from `was` to `now`: loose things released from it go back there. */
  private async followFolder(was: string, now: string): Promise<void> {
    for (const shelf of await this.shelves())
      await this.changeItems(join(this.root, shelf), (lines) => {
        let changed = false;
        for (const [name, line] of lines)
          if (line.from?.startsWith(`${was}/`)) {
            lines.set(name, { ...line, from: now + line.from.slice(was.length) });
            changed = true;
          }
        return changed;
      }).catch(() => {});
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
    if (!existing) {
      await this.dropLabels(abs);
      await this.giveLabels(abs, recallGone(abs));
    }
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
        basename(source) === ITEMS_FILE,
    }).catch((error: NodeJS.ErrnoException) => {
      throw error.code === "EEXIST"
        ? new FileSpaceError(`${name} exists already`, 412)
        : new FileSpaceError("it can't be copied there");
    });
    if (line) await appendName(dirname(target), line);
    await this.adopt(target);
    if (!existed) await this.dropLabels(target);
    const said = await this.labelsAt(from);
    if (said) {
      // Another file: with an id of its own, and released from nowhere.
      const { id: _, from: __, linked: ___, ...copied } = said;
      await this.giveLabels(target, copied);
    }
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
    await this.dropLabels(abs, true);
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
