// The bin of a place: what is deleted in Files goes to a hidden folder at the place's root, on
// the same disk, so deleting is a rename (instant, even for a big folder). Each item has a folder
// of its own with what was deleted and an item.json saying where it was. Restored on request,
// removed for good after 30 days. See "Bin" in spec/files.md.

import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { constants } from "node:fs";
import {
  copyFile,
  cp,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { isId, type NameLine } from "@allod/seal";
import { appendName, removeName } from "@allod/seal/node";
import { cleanLabels, type ItemLine } from "./items.ts";
import { encryptedDiskName, type FileSpace, FileSpaceError, nameLine } from "./space.ts";

/** The bin's folder at the root of a place (hidden, like every name starting with a dot). */
export const BIN_FOLDER = ".allod-bin";
/** Days something stays in the bin before it is removed for good. */
export const BIN_DAYS = 30;

export interface BinItem {
  id: string;
  /** Its name when it was deleted. */
  name: string;
  /** Where it was in the place, "/" between folders. */
  path: string;
  deletedAt: string;
  /** Who deleted it (a username). */
  by: string;
  /** Bytes of the file, or of everything in the folder. */
  size: number;
  dir: boolean;
  /** An encrypted item's names line: its name is in it (see spec/encryption.md). */
  encrypted?: NameLine;
  /** Its labels, and whether it was kept out of "All files": back with it when restored. */
  labels?: string[];
  hidden?: true;
  /** Its own id, whether other folders show it, and where a loose one was released from. */
  item?: string;
  linked?: true;
  from?: string;
}

const ID = /^[a-z0-9]{1,16}-[a-f0-9]{12}$/;
const toPosix = (path: string) => (sep === "/" ? path : path.split(sep).join("/"));

export class FileBin {
  readonly space: FileSpace;
  private readonly now: () => Date;

  constructor(space: FileSpace, options: { now?: () => Date } = {}) {
    this.space = space;
    this.now = options.now ?? (() => new Date());
  }

  private mustWrite(): void {
    if (!this.space.writable) throw new FileSpaceError("you can only look at this folder", 403);
  }

  /**
   * The bin's folder, made if `make`; undefined if there is none. It must be a real folder of
   * the place (not a link that leads elsewhere).
   */
  private async folder(make: boolean): Promise<string | undefined> {
    const bin = join(this.space.root, BIN_FOLDER);
    let info = await lstat(bin).catch(() => undefined);
    if (!info && make) {
      const made = await mkdir(bin).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw new FileSpaceError("the bin can't be made here");
          return false;
        },
      );
      if (made) await this.space.adopt(bin);
      info = await lstat(bin).catch(() => undefined);
    }
    if (!info) return undefined;
    if (!info.isDirectory()) throw new FileSpaceError("the bin is not a folder here", 409);
    return bin;
  }

  /** An item's folder; ids come from requests, so only ids the bin makes are taken. */
  private async itemDir(id: string): Promise<string> {
    if (!ID.test(id)) throw new FileSpaceError("no such item in the bin", 404);
    const bin = await this.folder(false);
    const dir = bin && join(bin, id);
    if (!dir || !(await lstat(dir).catch(() => undefined))?.isDirectory())
      throw new FileSpaceError("no such item in the bin", 404);
    return dir;
  }

  /** What an item's folder holds: what was deleted, and what item.json says about it. */
  private async read(
    id: string,
  ): Promise<{ item: BinItem; dir: string; content: string } | undefined> {
    const dir = await this.itemDir(id);
    // A real folder too: a link there could hand over what is in another place.
    if (!(await lstat(join(dir, "content")).catch(() => undefined))?.isDirectory())
      return undefined;
    const names = await readdir(join(dir, "content")).catch(() => []);
    const name = names[0];
    if (names.length !== 1 || !name) return undefined;
    const content = join(dir, "content", name);
    const info = await lstat(content).catch(() => undefined);
    if (!info) return undefined;
    let meta: Partial<BinItem> = {};
    try {
      const file = join(dir, "item.json");
      if ((await lstat(file)).isFile()) meta = JSON.parse(await readFile(file, "utf8"));
    } catch {}
    const deletedAt =
      typeof meta.deletedAt === "string" && !Number.isNaN(Date.parse(meta.deletedAt))
        ? meta.deletedAt
        : (await stat(dir)).mtime.toISOString();
    let encrypted: NameLine | undefined;
    try {
      if (meta.encrypted) encrypted = nameLine(meta.encrypted);
      if (encrypted && encryptedDiskName(encrypted) !== name) encrypted = undefined;
    } catch {}
    return {
      dir,
      content,
      item: {
        id,
        name,
        path: typeof meta.path === "string" && meta.path ? meta.path : name,
        deletedAt,
        by: typeof meta.by === "string" ? meta.by : "",
        size: typeof meta.size === "number" ? meta.size : 0,
        dir: info.isDirectory(),
        ...(encrypted && encrypted.dir === info.isDirectory() ? { encrypted } : {}),
        ...(Array.isArray(meta.labels) && meta.labels.length
          ? { labels: cleanLabels(meta.labels) }
          : {}),
        ...(meta.hidden === true ? { hidden: true as const } : {}),
        ...(typeof meta.item === "string" && isId(meta.item) ? { item: meta.item } : {}),
        ...(meta.linked === true ? { linked: true as const } : {}),
        ...(typeof meta.from === "string" && meta.from ? { from: meta.from } : {}),
      },
    };
  }

  /** Moves a file, or a folder with everything in it, to the bin. */
  async trash(path: string, by: string): Promise<BinItem> {
    this.mustWrite();
    const abs = await this.space.resolve(path);
    if (abs === this.space.root) throw new FileSpaceError("the folder itself can't be deleted");
    const info = await lstat(abs).catch(() => undefined);
    if (!info) throw new FileSpaceError("no such file", 404);
    const bin = (await this.folder(true)) as string;
    const now = this.now();
    const id = `${now.getTime().toString(36)}-${randomBytes(6).toString("hex")}`;
    const dir = join(bin, id);
    const name = basename(abs);
    const item: BinItem = {
      id,
      name,
      path: toPosix(relative(this.space.root, abs)),
      deletedAt: now.toISOString(),
      by,
      size: await bytesOf(abs),
      dir: info.isDirectory(),
    };
    const line = await this.space.encryptedAt(abs);
    if (line) item.encrypted = line;
    const said = await this.space.labelsAt(abs);
    if (said?.labels.length) item.labels = said.labels;
    if (said?.hidden) item.hidden = true;
    if (said?.id) item.item = said.id;
    if (said?.linked) item.linked = true;
    if (said?.from) item.from = said.from;
    let copied = false;
    try {
      await mkdir(join(dir, "content"), { recursive: true });
      const { id: _, ...meta } = item;
      await writeFile(join(dir, "item.json"), `${JSON.stringify(meta, null, 2)}\n`, {
        flag: "wx",
      });
      await moveAcross(abs, join(dir, "content", name), () => {
        copied = true;
      });
    } catch (error) {
      // Copied across disks but not all removed there: the bin holds the only whole copy.
      if (copied) throw new FileSpaceError("some of it couldn't be removed; it is in the bin");
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      if (error instanceof FileSpaceError) throw error;
      throw new FileSpaceError("it can't be moved to the bin");
    }
    for (const p of [dir, join(dir, "content"), join(dir, "item.json")]) await this.space.adopt(p);
    if (line) await removeName(dirname(abs), line.id).catch(() => {});
    await this.space.dropLabels(abs, true);
    return item;
  }

  /** Gives what was restored to `target` its labels back. */
  private async relabel(item: BinItem, target: string): Promise<void> {
    await this.space.dropLabels(target);
    if (!item.labels?.length && !item.hidden && !item.from && !item.linked) return;
    // A program may have written it anew since, and that one is it now (see items.ts).
    const heir = await this.space.labelsAt(join(this.space.root, item.path));
    const info = await stat(target).catch(() => undefined);
    const line: ItemLine = {
      name: basename(target),
      labels: item.labels ?? [],
      ...(item.item && heir?.id !== item.item ? { id: item.item } : {}),
      ...(item.from ? { from: item.from } : {}),
      ...(item.linked && heir?.id !== item.item ? { linked: true } : {}),
      ...(item.hidden ? { hidden: true } : {}),
      ...(info?.isFile() ? { size: info.size, modified: info.mtime.toISOString() } : {}),
    };
    await this.space.giveLabels(target, line);
  }

  /** What is in the bin, newest first. */
  async list(): Promise<BinItem[]> {
    const bin = await this.folder(false);
    if (!bin) return [];
    const items: BinItem[] = [];
    for (const id of await readdir(bin).catch(() => [])) {
      if (!ID.test(id)) continue;
      const read = await this.read(id).catch(() => undefined);
      if (read) items.push(read.item);
    }
    return items.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  }

  /**
   * Puts an item back where it was; folders that are gone are made again, and a taken name gets
   * " (restored)" (then " (restored 2)", …). Returns where it is now.
   */
  async restore(id: string): Promise<string> {
    this.mustWrite();
    const read = await this.read(id);
    if (!read) throw new FileSpaceError("no such item in the bin", 404);
    const { item, content } = read;
    const parts = item.path.split("/").filter(Boolean);
    const name = item.name;
    let dir = this.space.root;
    for (const folder of parts.slice(0, -1)) {
      // Checked at each step, as when adding: a folder there may be a link that leads outside.
      dir = await this.space.resolve(toPosix(relative(this.space.root, join(dir, folder))));
      const made = await mkdir(dir).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw new FileSpaceError("its folder can't be made again");
          return false;
        },
      );
      if (made) await this.space.adopt(dir);
      if (!(await stat(dir).catch(() => undefined))?.isDirectory())
        throw new FileSpaceError(`a file is where its folder ${folder} was`, 409);
    }
    await this.space.resolve(toPosix(relative(this.space.root, join(dir, name))));
    if (item.encrypted) {
      // Its name on disk is its id, never taken by anything else: back as it was, line first.
      const target = join(dir, name);
      await appendName(dir, item.encrypted);
      await moveAcross(content, target).catch(async (error: NodeJS.ErrnoException) => {
        throw error.code === "EEXIST" || error.code === "ENOTEMPTY"
          ? new FileSpaceError("it is there already", 409)
          : new FileSpaceError("it can't be put back");
      });
      await this.relabel(item, target);
      await rm(read.dir, { recursive: true, force: true });
      return toPosix(relative(this.space.root, target));
    }
    const ext = item.dir ? "" : extname(name);
    const stem = name.slice(0, name.length - ext.length);
    for (let n = 1; n < 1000; n++) {
      const label = n === 1 ? name : `${stem} (restored${n === 2 ? "" : ` ${n - 1}`})${ext}`;
      const target = join(dir, label);
      if (await lstat(target).catch(() => undefined)) continue;
      const taken = await moveAcross(content, target).then(
        () => false,
        (error: NodeJS.ErrnoException) => {
          // Taken since the look just now: try the next name; nothing there is touched.
          if (error.code === "EEXIST" || error.code === "ENOTEMPTY") return true;
          throw new FileSpaceError("it can't be put back");
        },
      );
      if (taken) continue;
      await this.relabel(item, target);
      await rm(read.dir, { recursive: true, force: true });
      return toPosix(relative(this.space.root, target));
    }
    throw new FileSpaceError(`${name} is taken too often there`, 409);
  }

  /** Removes an item for good. */
  async purge(id: string): Promise<void> {
    this.mustWrite();
    await rm(await this.itemDir(id), { recursive: true, force: true });
  }

  /** Removes everything in the bin for good; returns how many items it held. */
  async empty(): Promise<number> {
    this.mustWrite();
    const bin = await this.folder(false);
    if (!bin) return 0;
    let n = 0;
    for (const id of await readdir(bin)) {
      await rm(join(bin, id), { recursive: true, force: true });
      if (ID.test(id)) n++;
    }
    return n;
  }

  /** Removes for good what has been in the bin for more than `days`; returns how many. */
  async purgeOld(days = BIN_DAYS): Promise<number> {
    const bin = await this.folder(false);
    if (!bin) return 0;
    const before = this.now().getTime() - days * 86_400_000;
    let n = 0;
    for (const id of await readdir(bin)) {
      const dir = join(bin, id);
      // Leftovers that aren't items (a move cut short) go when they are as old.
      const read = ID.test(id) ? await this.read(id).catch(() => undefined) : undefined;
      const at = read
        ? Date.parse(read.item.deletedAt)
        : ((await lstat(dir).catch(() => undefined))?.mtimeMs ?? Number.POSITIVE_INFINITY);
      if (at >= before) continue;
      await rm(dir, { recursive: true, force: true });
      n++;
    }
    return n;
  }

  /** Bytes in the bin. */
  async bytes(): Promise<number> {
    const bin = await this.folder(false);
    return bin ? bytesOf(bin) : 0;
  }
}

/**
 * Moves `from` to `to`, a name that must be free: it is claimed first (a link for a file, a new
 * folder for a folder), so nothing that turns up there meanwhile is overwritten (EEXIST then).
 * Across disks (a folder mounted inside the place) a copy and a delete; `copied` is called once
 * the copy is whole, before the delete.
 */
async function moveAcross(from: string, to: string, copied?: () => void): Promise<void> {
  const info = await lstat(from);
  if (info.isDirectory()) {
    await mkdir(to);
    try {
      await rename(from, to); // Replaces only the empty folder just made.
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") {
        await rmdir(to).catch(() => {});
        throw error;
      }
    }
    // Into the folder just made, what is in it, one by one (cp refuses a folder that is there
    // on some systems, and copying into it on others would merge).
    try {
      for (const name of await readdir(from))
        await cp(join(from, name), join(to, name), {
          recursive: true,
          errorOnExist: true,
          force: false,
          preserveTimestamps: true,
          verbatimSymlinks: true,
        });
    } catch (error) {
      await rm(to, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  } else if (info.isFile()) {
    try {
      await link(from, to);
      await rm(from, { force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    }
    await copyFile(from, to, constants.COPYFILE_EXCL).catch(async (error) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") await rm(to, { force: true });
      throw error;
    });
    await utimes(to, info.atime, info.mtime).catch(() => {});
  } else {
    // A link or something odd: moved as it is, after a last look that the name is free.
    if (await lstat(to).catch(() => undefined))
      throw Object.assign(new Error("taken"), { code: "EEXIST" });
    await rename(from, to);
    return;
  }
  copied?.();
  await rm(from, { recursive: true, force: true });
}

/** Bytes of a file, or of the files below a folder (links not followed). */
async function bytesOf(path: string): Promise<number> {
  const info = await lstat(path).catch(() => undefined);
  if (!info) return 0;
  if (!info.isDirectory()) return info.isFile() ? info.size : 0;
  let total = 0;
  let entries: Dirent[];
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (e.isDirectory() || e.isFile()) total += await bytesOf(join(path, e.name));
  }
  return total;
}
