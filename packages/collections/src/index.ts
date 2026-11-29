// Collections of small files, as CalDAV and CardDAV servers keep them (Radicale does the same):
// a folder per calendar or address book, a file per event or contact, its name settings in a
// small TOML file. ETags (of size and time) guard each write: one writer at a time, never a
// silent overwrite. The ctag of a collection changes whenever anything in it does.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse as parseToml, stringify } from "smol-toml";

export interface CollectionInfo {
  /** Its folder's name: its id in addresses. */
  id: string;
  name: string;
  color?: string;
  description?: string;
  /** Changes whenever anything in it changes. */
  ctag: string;
  count: number;
  /**
   * Kept in step with an account elsewhere (its name): changed there, not here. Only the sync
   * writes to it (`fromSource`).
   */
  source?: string;
}

export interface ItemInfo {
  /** The file's name ("<uid>.ics"). */
  name: string;
  etag: string;
  size: number;
  modified: Date;
}

/** Something that can't be done; `status` for the web (404, 409, 412). */
export class CollectionError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const SAFE = /^[^/\\\0]{1,200}$/;
const safeId = (id: string) => SAFE.test(id) && !id.startsWith(".") && id !== "..";

/** A collection's change log (hidden from listings): see syncToken. */
export const SYNC_LOG = ".allod-sync.jsonl";

interface SyncLine {
  seq: number;
  ctag: string;
  name?: string;
  deleted?: true;
  /** Changed elsewhere: tokens before this one sync from the start. */
  full?: true;
}

export const etagOf = (size: number, mtimeMs: number) =>
  `"${size.toString(36)}-${Math.round(mtimeMs * 1000).toString(36)}"`;

export class Collections {
  readonly root: string;
  /** The item files' extension (".ics", ".vcf"), and the settings file's name. */
  readonly ext: string;
  readonly meta: string;
  /** What a new collection is called if none is given ("Calendar", "Contacts"). */
  readonly defaultName: string;

  constructor(root: string, options: { ext: string; meta: string; defaultName: string }) {
    this.root = resolve(root);
    this.ext = options.ext;
    this.meta = options.meta;
    this.defaultName = options.defaultName;
  }

  private dir(id: string): string {
    if (!safeId(id)) throw new CollectionError("no such collection", 404);
    return join(this.root, id);
  }

  private file(id: string, name: string): string {
    if (!safeId(name) || !name.endsWith(this.ext)) throw new CollectionError("no such item", 404);
    return join(this.dir(id), name);
  }

  private firstMade: Promise<string> | undefined;

  /** The collections there are; a first one is made if there is none. */
  async list(): Promise<CollectionInfo[]> {
    await mkdir(this.root, { recursive: true });
    let ids = (await readdir(this.root, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && safeId(e.name))
      .map((e) => e.name);
    if (!ids.length) {
      // The first one, once: two requests at the same moment don't both make it.
      this.firstMade ??= this.create(this.defaultName).finally(() => {
        this.firstMade = undefined;
      });
      await this.firstMade;
      ids = (await readdir(this.root, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && safeId(e.name))
        .map((e) => e.name);
    }
    const out: CollectionInfo[] = [];
    for (const id of ids.sort()) out.push(await this.info(id));
    return out;
  }

  async info(id: string): Promise<CollectionInfo> {
    const dir = this.dir(id);
    if (!(await stat(dir).catch(() => undefined))?.isDirectory())
      throw new CollectionError("no such collection", 404);
    const items = await this.items(id);
    let settings: Record<string, unknown> = {};
    try {
      settings = parseToml(await readFile(join(dir, this.meta), "utf8"));
    } catch {}
    const metaStat = await stat(join(dir, this.meta)).catch(() => undefined);
    const hash = createHash("sha256");
    for (const i of items) hash.update(`${i.name}${i.etag}`);
    hash.update(String(metaStat?.mtimeMs ?? 0));
    return {
      id,
      name: typeof settings.name === "string" && settings.name ? settings.name : id,
      ...(typeof settings.color === "string" ? { color: settings.color } : {}),
      ...(typeof settings.description === "string" ? { description: settings.description } : {}),
      ...(typeof settings.source === "string" && settings.source
        ? { source: settings.source }
        : {}),
      ctag: `"${hash.digest("hex").slice(0, 24)}"`,
      count: items.length,
    };
  }

  /** A new collection (its folder named after it, made safe). Answers its id. */
  async create(name: string, options: { color?: string; id?: string } = {}): Promise<string> {
    await mkdir(this.root, { recursive: true });
    const base =
      options.id ??
      (name
        .replace(/[\\/:*?"<>|\0]/g, " ")
        .trim()
        .replace(/^\.+/, "")
        .slice(0, 80) ||
        "collection");
    let id = base;
    for (let n = 2; await stat(join(this.root, id)).catch(() => undefined); n++)
      id = `${base} ${n}`;
    await mkdir(this.dir(id));
    await this.setInfo(id, { name, ...(options.color ? { color: options.color } : {}) });
    return id;
  }

  async setInfo(
    id: string,
    info: { name?: string; color?: string | null; description?: string; source?: string | null },
  ) {
    const dir = this.dir(id);
    let settings: Record<string, unknown> = {};
    try {
      settings = parseToml(await readFile(join(dir, this.meta), "utf8"));
    } catch {}
    if (info.name !== undefined) settings.name = info.name;
    if (info.color === null) delete settings.color;
    else if (info.color !== undefined) settings.color = info.color;
    if (info.description !== undefined) settings.description = info.description;
    if (info.source === null) delete settings.source;
    else if (info.source !== undefined) settings.source = info.source;
    await writeFile(join(dir, this.meta), `${stringify(settings)}\n`);
  }

  /** Removes a collection and everything in it (the server's bin keeps it first). */
  async remove(id: string): Promise<void> {
    await rm(this.dir(id), { recursive: true, force: true });
  }

  async items(id: string): Promise<ItemInfo[]> {
    const dir = this.dir(id);
    const names = await readdir(dir).catch(() => {
      throw new CollectionError("no such collection", 404);
    });
    const out: ItemInfo[] = [];
    for (const name of names) {
      if (!name.endsWith(this.ext) || name.startsWith(".")) continue;
      const info = await stat(join(dir, name)).catch(() => undefined);
      if (!info?.isFile()) continue;
      out.push({
        name,
        etag: etagOf(info.size, info.mtimeMs),
        size: info.size,
        modified: info.mtime,
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async item(id: string, name: string): Promise<ItemInfo & { text: string }> {
    const path = this.file(id, name);
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) throw new CollectionError("no such item", 404);
    return {
      name,
      etag: etagOf(info.size, info.mtimeMs),
      size: info.size,
      modified: info.mtime,
      text: await readFile(path, "utf8"),
    };
  }

  /**
   * Writes an item. `ifMatch`: only if it is still this version (412 otherwise); `ifNoneMatch`
   * "*": only if it isn't there yet. Answers its new etag and whether it is new.
   */
  /** Writes to one collection, one at a time: a check and its write never interleave. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(id) ?? Promise.resolve()).then(work, work);
    this.queues.set(
      id,
      run.catch(() => {}),
    );
    return run;
  }

  async put(
    id: string,
    name: string,
    text: string,
    options: { ifMatch?: string; ifNoneMatch?: boolean; fromSource?: boolean } = {},
  ): Promise<{ etag: string; created: boolean }> {
    return this.serial(id, () => this.putNow(id, name, text, options));
  }

  /** A collection kept in step with an account takes changes from its sync only. */
  private keptInStep(info: CollectionInfo, fromSource?: boolean): void {
    if (info.source && !fromSource)
      throw new CollectionError(
        `this is kept in step with ${info.source}: change it there, and it comes here`,
        403,
      );
  }

  private async putNow(
    id: string,
    name: string,
    text: string,
    options: { ifMatch?: string; ifNoneMatch?: boolean; fromSource?: boolean },
  ): Promise<{ etag: string; created: boolean }> {
    const path = this.file(id, name);
    this.keptInStep(await this.info(id), options.fromSource);
    const old = await stat(path).catch(() => undefined);
    if (options.ifNoneMatch && old) throw new CollectionError("it is there already", 412);
    if (options.ifMatch !== undefined) {
      if (!old || etagOf(old.size, old.mtimeMs) !== options.ifMatch)
        throw new CollectionError("it was changed elsewhere meanwhile", 412);
    }
    const tmp = join(this.dir(id), `.${randomUUID()}.tmp`);
    await writeFile(tmp, text);
    await rename(tmp, path);
    const now = await stat(path);
    await this.logChange(id, name, false);
    return { etag: etagOf(now.size, now.mtimeMs), created: !old };
  }

  async delete(
    id: string,
    name: string,
    options: { ifMatch?: string; fromSource?: boolean } = {},
  ): Promise<void> {
    return this.serial(id, async () => {
      const path = this.file(id, name);
      this.keptInStep(await this.info(id), options.fromSource);
      const old = await stat(path).catch(() => undefined);
      if (!old) throw new CollectionError("no such item", 404);
      if (options.ifMatch !== undefined && etagOf(old.size, old.mtimeMs) !== options.ifMatch)
        throw new CollectionError("it was changed elsewhere meanwhile", 412);
      await rm(path, { force: true });
      await this.logChange(id, name, true);
    });
  }

  // ---------- what changed: sync tokens (RFC 6578) ----------

  /** The change log of a collection: a line per write or delete, numbered, with the ctag after. */
  private logPath(id: string): string {
    return join(this.dir(id), SYNC_LOG);
  }

  private async readLog(id: string): Promise<SyncLine[]> {
    const text = await readFile(this.logPath(id), "utf8").catch(() => "");
    const out: SyncLine[] = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line) as SyncLine);
      } catch {}
    }
    return out;
  }

  private async logChange(id: string, name: string | undefined, deleted: boolean): Promise<number> {
    const log = await this.readLog(id);
    const seq = (log.at(-1)?.seq ?? 0) + 1;
    const ctag = (await this.info(id)).ctag;
    const line: SyncLine = {
      seq,
      ctag,
      ...(name ? { name } : { full: true }),
      ...(deleted ? { deleted: true } : {}),
    };
    // Long logs keep their last thousand lines (older tokens then sync from the start).
    const kept = log.length > 2000 ? log.slice(-1000) : undefined;
    if (kept) {
      const tmp = join(this.dir(id), `.${randomUUID()}.tmp`);
      await writeFile(tmp, `${[...kept, line].map((l) => JSON.stringify(l)).join("\n")}\n`);
      await rename(tmp, this.logPath(id));
    } else await writeFile(this.logPath(id), `${JSON.stringify(line)}\n`, { flag: "a" });
    return seq;
  }

  /**
   * The collection's sync token now. Changes made by other programs (straight to the files)
   * aren't in the log: they are noticed by the ctag, and tokens from before them are then
   * invalid (clients sync from the start).
   */
  async syncToken(id: string): Promise<string> {
    return this.serial(id, async () => {
      const log = await this.readLog(id);
      const last = log.at(-1);
      const ctag = (await this.info(id)).ctag;
      if (!last || last.ctag !== ctag) return String(await this.logChange(id, undefined, false));
      return String(last.seq);
    });
  }

  /**
   * What changed since a token: item names written (still there) and deleted. Throws 403 for a
   * token that can't be answered (unknown, too old, or before a change made elsewhere).
   */
  async changesSince(
    id: string,
    token: string,
  ): Promise<{ token: string; changed: string[]; deleted: string[] }> {
    const now = await this.syncToken(id);
    const from = Number(token);
    const log = await this.readLog(id);
    const first = log[0]?.seq ?? 1;
    if (!Number.isSafeInteger(from) || from < first - 1 || from > Number(now))
      throw new CollectionError("that sync token isn't known", 403);
    const after = log.filter((l) => l.seq > from);
    if (after.some((l) => l.full)) throw new CollectionError("that sync token isn't known", 403);
    const latest = new Map<string, boolean>();
    for (const l of after) if (l.name) latest.set(l.name, !!l.deleted);
    return {
      token: now,
      changed: [...latest].filter(([, d]) => !d).map(([n]) => n),
      deleted: [...latest].filter(([, d]) => d).map(([n]) => n),
    };
  }
}

/** A file name for an item uid ("abc@host" → "abc@host.ics"), safe on every file system. */
export function itemName(uid: string, ext: string): string {
  const clean = uid
    .replace(/[\\/:*?"<>|\0]/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 150);
  return `${clean || randomUUID()}${ext}`;
}
