// What is in a place, whatever its folder: for "All files" (sorted, by label and kind) and for
// search (names, labels and the text of documents). An index (SQLite with full-text search) kept
// in the server's cache, never in the folder: it is made by reading the folder, and brought up to
// date by size and date. Names come first, documents' text after, so a big folder shows soon.
// Hidden files are left out; encrypted items (whose names the server can't read) are listed, not
// searched. See "All files" and "Search" in spec/files.md.

import type { Dirent } from "node:fs";
import { chmodSync, mkdirSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NameLine } from "@allod/seal";
import { encryptedNameOf, readNames } from "@allod/seal/node";
import { cleanLabels, LABELS_FILE, type LabelLine, readLabels } from "./labels.ts";
import type { Entry } from "./space.ts";

export interface FileHit {
  path: string;
  name: string;
  dir: boolean;
  size: number;
  modified: string;
  /** Where the words were found in a document's text, with «…» around them. */
  snippet?: string;
}

/** Gives a document's text (undefined: not a document, or it can't be read). */
export type TextOf = (abs: string, name: string, size: number) => Promise<string | undefined>;

export type FileKind = "picture" | "video" | "audio" | "document" | "archive" | "other";

/** What a file is, by its name. (The web app has the same list for encrypted files' names.) */
const KINDS: [FileKind, RegExp][] = [
  [
    "picture",
    /\.(jpe?g|png|gif|webp|avif|heic|heif|tiff?|bmp|svg|dng|cr2|cr3|nef|arw|orf|rw2|raf)$/i,
  ],
  ["video", /\.(mp4|mov|m4v|webm|mkv|avi|3gp|mpe?g)$/i],
  ["audio", /\.(mp3|m4a|aac|ogg|opus|flac|wav|aiff?|wma|amr)$/i],
  [
    "document",
    /\.(pdf|docx?|odt|rtf|xlsx?|ods|csv|tsv|pptx?|odp|odg|txt|text|md|markdown|epub|pages|numbers|key)$/i,
  ],
  ["archive", /\.(zip|tgz|tar|gz|bz2|xz|7z|rar)$/i],
];
export const kindOf = (name: string): FileKind =>
  KINDS.find(([, names]) => names.test(name))?.[0] ?? "other";

export type AllSort = "modified" | "added" | "name" | "size";

export interface AllQuery {
  sort?: AllSort;
  /** The other way round: oldest, Z to A, smallest first. */
  reverse?: boolean;
  /** Files that have all of these labels (their own, or of a folder they are in). */
  labels?: readonly string[];
  kind?: FileKind;
  /** Words in the name, the labels or the text. */
  q?: string;
  offset?: number;
  limit?: number;
}

/** A file in "All files". */
export interface AllEntry extends Entry {
  /** When it came to the place (as far as the disk and the index know). */
  added: string;
  /** Labels of the folders it is in. */
  inherited?: string[];
}

/** Words of a query as an FTS5 query: each word a prefix, all of them needed. */
export function ftsQuery(q: string): string | undefined {
  const words = q
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 12);
  return words.length ? words.map((w) => `"${w}"*`).join(" ") : undefined;
}

/** Changes when the tables do: an index of another version is made again. */
const VERSION = "2";
const STAT_BATCH = 32;

interface Row {
  id: number;
  path: string;
  name: string;
  dir: number;
  size: number;
  stamp: number;
  mtime: number;
  added: number;
  labels: string;
  inherited: string;
  hidden: number;
  sealed: string | null;
  known: number;
}

type Lost = Pick<Row, "path" | "size" | "mtime">;

const listOf = (json: string) => JSON.parse(json) as string[];

export class FileIndex {
  private readonly db: DatabaseSync;
  private listing: Promise<number> | undefined;
  private reading: Promise<void> | undefined;
  private generation = 0;
  private closed = false;
  /** When the folder was last read (ms), 0 if never. */
  lastRefresh = 0;

  /** `root`: the folder it is of; an index made of another one starts again. */
  constructor(path: string, root = "") {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // Documents' text is in it: only for the server's own user (SQLite's files beside it follow).
    chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    `);
    if (this.meta("version") !== VERSION || this.meta("root") !== root)
      this.db.exec(`
        DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS fts; DROP TABLE IF EXISTS labels;
        DELETE FROM meta;
      `);
    // known: 0 while a document's text is still to be read.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        dir INTEGER NOT NULL, kind TEXT NOT NULL, size INTEGER NOT NULL, stamp REAL NOT NULL,
        mtime INTEGER NOT NULL, added INTEGER NOT NULL, labels TEXT NOT NULL,
        inherited TEXT NOT NULL, hidden INTEGER NOT NULL, sealed TEXT,
        known INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS files_mtime ON files (mtime);
      CREATE INDEX IF NOT EXISTS files_added ON files (added);
      CREATE INDEX IF NOT EXISTS files_size ON files (size);
      CREATE INDEX IF NOT EXISTS files_unread ON files (id) WHERE known = 0;
      CREATE TABLE IF NOT EXISTS labels (
        key TEXT NOT NULL, label TEXT NOT NULL, file INTEGER NOT NULL, PRIMARY KEY (key, file)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS labels_file ON labels (file);
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
        name, labels, text, tokenize = 'unicode61 remove_diacritics 2');
    `);
    // Names and text of what was encrypted since don't stay behind in the index.
    this.db.exec("INSERT INTO fts (fts, rank) VALUES ('secure-delete', 1)");
    this.setMeta("version", VERSION);
    this.setMeta("root", root);
    this.lastRefresh = Number(this.meta("refreshed") ?? 0);
  }

  private meta(key: string): string | undefined {
    return (
      this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
        | { value: string }
        | undefined
    )?.value;
  }

  private setMeta(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
  }

  close(): void {
    this.closed = true;
    this.db.close();
  }

  /** Reads the folder again, then the text of documents that are new or changed. */
  async refresh(root: string, textOf: TextOf): Promise<number> {
    const changed = await this.list(root);
    await this.readTexts(root, textOf);
    return changed;
  }

  /**
   * Reads the folder again, names only: new and changed files are indexed, what is gone leaves the
   * index. One at a time; a second call waits for the first. Answers how many changed. A folder
   * that isn't there (an unmounted drive) changes nothing, and throws.
   */
  list(root: string): Promise<number> {
    this.listing ??= this.readNames(root).finally(() => (this.listing = undefined));
    return this.listing;
  }

  private async readNames(root: string): Promise<number> {
    const generation = Math.max(Date.now(), this.generation + 1);
    this.generation = generation;
    const get = this.db.prepare("SELECT * FROM files WHERE path = ?");
    const touch = this.db.prepare("UPDATE files SET seen = ? WHERE id = ?");
    const insert = this.db.prepare(
      `INSERT INTO files
         (path, name, dir, kind, size, stamp, mtime, added, labels, inherited, hidden, sealed, known, seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const update = this.db.prepare(
      `UPDATE files SET dir = ?, kind = ?, size = ?, stamp = ?, mtime = ?, added = ?, labels = ?,
         inherited = ?, hidden = ?, sealed = ?, known = ?, seen = ? WHERE id = ?`,
    );
    const addText = this.db.prepare(
      "INSERT INTO fts (rowid, name, labels, text) VALUES (?, ?, ?, ?)",
    );
    const dropText = this.db.prepare("DELETE FROM fts WHERE rowid = ?");
    const relabelText = this.db.prepare("UPDATE fts SET labels = ? WHERE rowid = ?");
    // key: in lower case here, as SQLite only knows upper and lower case of A to Z.
    const addLabel = this.db.prepare(
      "INSERT OR IGNORE INTO labels (key, label, file) VALUES (?, ?, ?)",
    );
    const dropLabels = this.db.prepare("DELETE FROM labels WHERE file = ?");
    let changed = 0;
    /** Labelled names that aren't there: files gone, or moved by something else. */
    const orphans: Lost[] = [];

    const walk = async (rel: string, above: string[], out: boolean): Promise<void> => {
      if (this.closed) return;
      const dir = join(root, rel);
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (!rel) throw error;
        return;
      }
      const has = (name: string) => entries.some((e) => e.name === name);
      const said = has(LABELS_FILE)
        ? await readLabels(dir).catch(() => new Map<string, LabelLine>())
        : undefined;
      const names = entries.some((e) => encryptedNameOf(e.name))
        ? await readNames(dir).catch(() => new Map<string, NameLine>())
        : undefined;
      for (const line of said?.values() ?? []) {
        if (!line.size || !line.modified || has(line.name)) continue;
        const path = rel ? `${rel}/${line.name}` : line.name;
        orphans.push({ path, size: line.size, mtime: Date.parse(line.modified) });
      }
      const shown = entries.filter(
        (e) => !e.name.startsWith(".") && (e.isFile() || e.isDirectory()),
      );
      const found: { e: Dirent; info: Awaited<ReturnType<typeof stat>> }[] = [];
      for (let i = 0; i < shown.length; i += STAT_BATCH)
        await Promise.all(
          shown.slice(i, i + STAT_BATCH).map(async (e) => {
            const info = await stat(join(dir, e.name)).catch(() => undefined);
            if (info) found.push({ e, info });
          }),
        );
      if (this.closed) return;
      const below: { rel: string; labels: string[]; out: boolean }[] = [];
      // A folder's changes are written at once (nothing waits in here).
      this.db.exec("BEGIN");
      try {
        for (const { e, info } of found) {
          const path = rel ? `${rel}/${e.name}` : e.name;
          const isDir = e.isDirectory();
          const form = encryptedNameOf(e.name);
          const line = form?.dir === isDir ? names?.get(form.id) : undefined;
          const sealed = line && line.dir === isDir ? JSON.stringify(line) : null;
          const own = sealed ? [] : (said?.get(e.name)?.labels ?? []);
          const hidden = out || (isDir && said?.get(e.name)?.hidden === true);
          if (isDir)
            below.push({ rel: path, labels: cleanLabels([...above, ...own]), out: hidden });
          const size = isDir ? 0 : Number(info.size);
          // The change time too: a file written again within the clock's step keeps its mtime.
          const stamp = Math.max(Number(info.mtimeMs), Number(info.ctimeMs));
          const row = get.get(path) as unknown as Row | undefined;
          const labels = JSON.stringify(own);
          const inherited = JSON.stringify(above);
          const same =
            !!row && row.size === size && row.stamp === stamp && row.dir === (isDir ? 1 : 0);
          if (
            same &&
            row.labels === labels &&
            row.inherited === inherited &&
            row.hidden === (hidden ? 1 : 0) &&
            row.sealed === sealed
          ) {
            touch.run(generation, row.id);
            continue;
          }
          changed++;
          // A document saved again is a new file on disk: it came when it first did.
          const born = Number(info.birthtimeMs) || Number(info.ctimeMs);
          const added = Math.round(row ? Math.min(row.added, born) : born);
          const mtime = info.mtime.getTime();
          const all = cleanLabels([...own, ...above]);
          const kind = isDir ? "folder" : sealed ? "sealed" : kindOf(e.name);
          const known = isDir || sealed ? 1 : same ? row.known : 0;
          let id: number;
          if (row) {
            id = row.id;
            update.run(
              isDir ? 1 : 0,
              kind,
              size,
              stamp,
              mtime,
              added,
              labels,
              inherited,
              hidden ? 1 : 0,
              sealed,
              known,
              generation,
              id,
            );
          } else {
            id = Number(
              insert.run(
                path,
                e.name,
                isDir ? 1 : 0,
                kind,
                size,
                stamp,
                mtime,
                added,
                labels,
                inherited,
                hidden ? 1 : 0,
                sealed,
                known,
                generation,
              ).lastInsertRowid,
            );
          }
          if (!row || row.labels !== labels || row.inherited !== inherited) {
            dropLabels.run(id);
            for (const label of all) addLabel.run(label.toLowerCase(), label, id);
          }
          if (sealed || form) dropText.run(id);
          else if (same) relabelText.run(own.join("\n"), id);
          else {
            dropText.run(id);
            addText.run(id, e.name, own.join("\n"), "");
          }
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      for (const b of below) await walk(b.rel, b.labels, b.out);
    };
    await walk("", [], false);
    if (this.closed) return changed;

    // What the index knew last is newer than what the label says (the file was edited since).
    const lost = new Map(orphans.map((o) => [o.path, o]));
    const gone = this.db
      .prepare("SELECT * FROM files WHERE seen <> ?")
      .all(generation) as unknown as Row[];
    this.db.exec("BEGIN");
    for (const g of gone) {
      dropText.run(g.id);
      dropLabels.run(g.id);
      if (!g.dir && g.size > 0 && g.labels !== "[]") lost.set(g.path, g);
    }
    this.db.prepare("DELETE FROM files WHERE seen <> ?").run(generation);
    this.db.exec("COMMIT");
    this.lost = [...lost.values()];
    this.lastRefresh = Date.now();
    this.setMeta("refreshed", String(this.lastRefresh));
    if (changed || gone.length) this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return changed + gone.length;
  }

  /** Labelled files the last listing found gone. */
  private lost: Lost[] = [];

  /**
   * Labelled files that went since the listing before, and where each is now if one file without
   * labels has its size and date: something else moved it. Each answered once.
   */
  moved(): { from: string; to: string }[] {
    const lost = this.lost;
    this.lost = [];
    const out: { from: string; to: string }[] = [];
    const like = this.db.prepare(
      "SELECT path FROM files WHERE dir = 0 AND size = ? AND mtime = ? AND labels = '[]' LIMIT 2",
    );
    for (const g of lost) {
      if (lost.some((o) => o !== g && o.size === g.size && o.mtime === g.mtime)) continue;
      const found = like.all(g.size, g.mtime) as { path: string }[];
      if (found.length === 1 && found[0]) out.push({ from: g.path, to: found[0].path });
    }
    return out;
  }

  /** Reads the text of documents not read yet; a second call waits for the first. */
  readTexts(root: string, textOf: TextOf): Promise<void> {
    this.reading ??= this.texts(root, textOf).finally(() => (this.reading = undefined));
    return this.reading;
  }

  private async texts(root: string, textOf: TextOf): Promise<void> {
    const next = this.db.prepare(
      "SELECT id, path, name, size, stamp FROM files WHERE known = 0 ORDER BY id LIMIT 1",
    );
    const known = this.db.prepare("UPDATE files SET known = 1 WHERE id = ? AND stamp = ?");
    const write = this.db.prepare("UPDATE fts SET text = ? WHERE rowid = ?");
    for (;;) {
      if (this.closed) return;
      const row = next.get() as unknown as Row | undefined;
      if (!row) return;
      const text = await textOf(join(root, row.path), row.name, row.size).catch(() => undefined);
      if (this.closed) return;
      // Changed again while it was read: it is still marked, and read again.
      if (Number(known.run(row.id, row.stamp).changes) && text) write.run(text, row.id);
    }
  }

  /** The files changed or added last (not folders), newest first, without what is kept out. */
  recent(limit = 10): FileHit[] {
    const rows = this.db
      .prepare(
        `SELECT path, name, size, max(mtime, added) AS mtime FROM files
         WHERE dir = 0 AND hidden = 0 AND sealed IS NULL AND kind <> 'sealed'
         ORDER BY max(mtime, added) DESC LIMIT ?`,
      )
      .all(limit) as unknown as Row[];
    return rows.map((r) => ({
      path: r.path,
      name: r.name,
      dir: false,
      size: r.size,
      modified: new Date(r.mtime).toISOString(),
    }));
  }

  /** Files and folders whose name, labels or text have all the words; best first. */
  search(q: string, limit = 50): FileHit[] {
    const query = ftsQuery(q);
    if (!query) return [];
    try {
      const rows = this.db
        .prepare(
          `SELECT f.path, f.name, f.dir, f.size, f.mtime,
             snippet(fts, 2, '«', '»', '…', 12) AS snippet
           FROM fts JOIN files f ON f.id = fts.rowid
           WHERE fts MATCH ? ORDER BY bm25(fts, 8, 8, 1) LIMIT ?`,
        )
        .all(query, limit) as unknown as (Row & { snippet: string | null })[];
      return rows.map((r) => ({
        path: r.path,
        name: r.name,
        dir: r.dir === 1,
        size: r.size,
        modified: new Date(r.mtime).toISOString(),
        ...(r.snippet?.includes("«") ? { snippet: r.snippet } : {}),
      }));
    } catch {
      return [];
    }
  }

  private entry(r: Row): AllEntry {
    const labels = listOf(r.labels);
    const inherited = listOf(r.inherited);
    return {
      name: r.name,
      path: r.path,
      dir: r.dir === 1,
      size: r.size,
      modified: new Date(r.mtime).toISOString(),
      added: new Date(r.added).toISOString(),
      ...(r.sealed ? { encrypted: JSON.parse(r.sealed) as NameLine } : {}),
      ...(labels.length ? { labels } : {}),
      ...(inherited.length ? { inherited } : {}),
    };
  }

  /** Every plain file of the place, sorted and narrowed, without what is kept out. */
  all(query: AllQuery = {}): { entries: AllEntry[]; total: number } {
    const where = ["f.dir = 0", "f.hidden = 0", "f.sealed IS NULL"];
    const args: (string | number)[] = [];
    for (const label of query.labels ?? []) {
      where.push("f.id IN (SELECT file FROM labels WHERE key = ?)");
      args.push(label.normalize("NFC").toLowerCase());
    }
    if (query.kind) {
      where.push("f.kind = ?");
      args.push(query.kind);
    }
    if (query.q?.trim()) {
      const words = ftsQuery(query.q);
      if (!words) return { entries: [], total: 0 };
      where.push("f.id IN (SELECT rowid FROM fts WHERE fts MATCH ?)");
      args.push(words);
    }
    const sort = query.sort ?? "modified";
    // Names from A, everything else from the newest or largest.
    const down = (sort !== "name") !== (query.reverse === true);
    const by =
      sort === "name" ? "f.name COLLATE NOCASE" : `f.${sort === "modified" ? "mtime" : sort}`;
    const from = `FROM files f WHERE ${where.join(" AND ")}`;
    const rows = this.db
      .prepare(
        `SELECT f.* ${from} ORDER BY ${by} ${down ? "DESC" : "ASC"}, f.path LIMIT ? OFFSET ?`,
      )
      .all(...args, query.limit ?? 200, query.offset ?? 0) as unknown as Row[];
    const { n } = this.db.prepare(`SELECT count(*) AS n ${from}`).get(...args) as { n: number };
    return { entries: rows.map((r) => this.entry(r)), total: n };
  }

  /**
   * The encrypted files (the app sorts and narrows them, once it opened their names), and the
   * encrypted folders by path, for the names of where things are.
   */
  sealed(): { files: AllEntry[]; folders: Record<string, NameLine> } {
    const rows = this.db
      .prepare("SELECT * FROM files WHERE sealed IS NOT NULL AND hidden = 0 ORDER BY path")
      .all() as unknown as Row[];
    return {
      files: rows.filter((r) => !r.dir).map((r) => this.entry(r)),
      folders: Object.fromEntries(
        rows.filter((r) => r.dir).map((r) => [r.path, JSON.parse(r.sealed ?? "null") as NameLine]),
      ),
    };
  }

  /** The labels in use, most used first, with how many files show with each. */
  labels(): { name: string; count: number }[] {
    return this.db
      .prepare(
        `SELECT min(l.label) AS name, sum(f.dir = 0 AND f.hidden = 0) AS count
         FROM labels l JOIN files f ON f.id = l.file
         GROUP BY l.key ORDER BY count DESC, l.key`,
      )
      .all() as unknown as { name: string; count: number }[];
  }

  /** Files of a size, and entries of a name (an encrypted file's id): to find what was moved. */
  ofSize(size: number): string[] {
    return (
      this.db
        .prepare("SELECT path FROM files WHERE dir = 0 AND sealed IS NULL AND size = ?")
        .all(size) as unknown as Row[]
    ).map((r) => r.path);
  }
  named(name: string): string[] {
    return (
      this.db
        .prepare("SELECT path FROM files WHERE name = ?")
        .all(basename(name)) as unknown as Row[]
    ).map((r) => r.path);
  }
}
