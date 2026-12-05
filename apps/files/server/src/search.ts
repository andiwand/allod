// Search in a place: file and folder names, and the text of documents. An index (SQLite with
// full-text search) kept in the server's cache, never in the folder: it is made by reading the
// folder, and brought up to date by size and date. Hidden files and encrypted items (whose names
// the server can't read) are left out. See "Search" in spec/files.md.

import type { Dirent } from "node:fs";
import { mkdirSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { encryptedNameOf } from "@allod/seal/node";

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

const toPosix = (p: string) => (sep === "/" ? p : p.split(sep).join("/"));

/** Words of a query as an FTS5 query: each word a prefix, all of them needed. */
export function ftsQuery(q: string): string | undefined {
  const words = q
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 12);
  return words.length ? words.map((w) => `"${w}"*`).join(" ") : undefined;
}

export class FileIndex {
  private readonly db: DatabaseSync;
  private refreshing: Promise<number> | undefined;
  /** When the folder was last read (ms), 0 if never. */
  lastRefresh = 0;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS files (
        path TEXT PRIMARY KEY, name TEXT NOT NULL, dir INTEGER NOT NULL,
        size INTEGER NOT NULL, mtime REAL NOT NULL, seen INTEGER NOT NULL DEFAULT 0);
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
        path UNINDEXED, name, text, tokenize = 'unicode61 remove_diacritics 2');
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    `);
    const last = this.db.prepare("SELECT value FROM meta WHERE key = 'refreshed'").get() as
      | { value: string }
      | undefined;
    this.lastRefresh = last ? Number(last.value) : 0;
  }

  close(): void {
    this.db.close();
  }

  /**
   * Reads the folder again: new and changed files are indexed (documents with their text),
   * what is gone leaves the index. One at a time; a second call waits for the first.
   */
  refresh(root: string, textOf: TextOf): Promise<number> {
    this.refreshing ??= this.read(root, textOf).finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async read(root: string, textOf: TextOf): Promise<number> {
    const generation = Date.now();
    const get = this.db.prepare("SELECT size, mtime FROM files WHERE path = ?");
    const touch = this.db.prepare("UPDATE files SET seen = ? WHERE path = ?");
    const put = this.db.prepare(
      "INSERT OR REPLACE INTO files (path, name, dir, size, mtime, seen) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const drop = this.db.prepare("DELETE FROM fts WHERE path = ?");
    const add = this.db.prepare("INSERT INTO fts (path, name, text) VALUES (?, ?, ?)");
    let changed = 0;
    const walk = async (dir: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".") || encryptedNameOf(e.name)) continue;
        if (!e.isFile() && !e.isDirectory()) continue;
        const abs = join(dir, e.name);
        const rel = toPosix(relative(root, abs));
        const info = await stat(abs).catch(() => undefined);
        if (!info) continue;
        const known = get.get(rel) as { size: number; mtime: number } | undefined;
        const size = e.isDirectory() ? 0 : info.size;
        // The change time too: a file written again within the clock's step keeps its mtime.
        const stamp = Math.max(info.mtimeMs, info.ctimeMs);
        if (known && known.size === size && known.mtime === stamp) {
          touch.run(generation, rel);
        } else {
          const text = e.isFile()
            ? await textOf(abs, e.name, info.size).catch(() => undefined)
            : undefined;
          put.run(rel, e.name, e.isDirectory() ? 1 : 0, size, stamp, generation);
          drop.run(rel);
          add.run(rel, e.name, text ?? "");
          changed++;
        }
        if (e.isDirectory()) await walk(abs);
      }
    };
    await walk(root);
    const gone = this.db.prepare("SELECT path FROM files WHERE seen <> ?").all(generation) as {
      path: string;
    }[];
    for (const g of gone) drop.run(g.path);
    this.db.prepare("DELETE FROM files WHERE seen <> ?").run(generation);
    this.lastRefresh = Date.now();
    this.db
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('refreshed', ?)")
      .run(String(this.lastRefresh));
    return changed + gone.length;
  }

  /** Files and folders whose name or text has all the words; best first. */
  /** The files changed last (not folders), newest first. */
  recent(limit = 10): FileHit[] {
    const rows = this.db
      .prepare(
        "SELECT path, name, size, mtime FROM files WHERE dir = 0 ORDER BY mtime DESC LIMIT ?",
      )
      .all(limit) as { path: string; name: string; size: number; mtime: number }[];
    return rows.map((r) => ({
      path: r.path,
      name: r.name,
      dir: false,
      size: r.size,
      modified: new Date(r.mtime).toISOString(),
    }));
  }

  search(q: string, limit = 50): FileHit[] {
    const query = ftsQuery(q);
    if (!query) return [];
    try {
      const rows = this.db
        .prepare(
          `SELECT f.path, f.name, f.dir, f.size, f.mtime,
             snippet(fts, 2, '«', '»', '…', 12) AS snippet
           FROM fts JOIN files f ON f.path = fts.path
           WHERE fts MATCH ? ORDER BY bm25(fts, 0, 8, 1) LIMIT ?`,
        )
        .all(query, limit) as {
        path: string;
        name: string;
        dir: number;
        size: number;
        mtime: number;
        snippet: string | null;
      }[];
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
}
