// The hash index in .allod/index.sqlite: which file in the library has which content. A cache;
// PhotoLibrary.rebuildIndex() makes it again from the sidecars.

import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { PhotoRecord } from "./types.ts";

/** One file as the gallery shows it. */
export interface GalleryItem {
  path: string;
  sha256: string;
  taken?: string;
  /** Capture time (or the guess) in ms, for sorting; 0 if none. */
  sortMs: number;
  kind: "photo" | "video";
  area: "library" | "undated" | "received";
  origin: string;
  confidence: string;
  role: string;
  pair?: string;
  albums: string[];
  width?: number;
  height?: number;
}

export interface ItemQuery {
  area?: GalleryItem["area"];
  album?: string;
  /** Only the first file of each pair (the photo of a Live Photo, the original of an edit). */
  primaryOnly?: boolean;
  /** Keyset paging: items after this one in the order (newest first). */
  after?: { sortMs: number; path: string };
  limit?: number;
}

const VIDEO = /\.(mov|mp4|m4v|3gp|avi|mkv|mts|m2ts|webm)$/i;

export function areaOf(path: string): GalleryItem["area"] {
  if (path.startsWith("library/undated/")) return "undated";
  if (path.startsWith("received/")) return "received";
  return "library";
}

interface ItemRow {
  path: string;
  sha256: string;
  taken: string | null;
  sort_ms: number;
  kind: string;
  area: string;
  origin: string;
  confidence: string;
  role: string;
  pair: string | null;
  albums: string;
  width: number | null;
  height: number | null;
}

function fromRow(r: ItemRow): GalleryItem {
  const item: GalleryItem = {
    path: r.path,
    sha256: r.sha256,
    sortMs: r.sort_ms,
    kind: r.kind as GalleryItem["kind"],
    area: r.area as GalleryItem["area"],
    origin: r.origin,
    confidence: r.confidence,
    role: r.role,
    albums: JSON.parse(r.albums) as string[],
  };
  if (r.taken) item.taken = r.taken;
  if (r.pair) item.pair = r.pair;
  if (r.width && r.height) {
    item.width = r.width;
    item.height = r.height;
  }
  return item;
}

export class PhotoIndex {
  private readonly getStmt: StatementSync;
  private readonly putStmt: StatementSync;

  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS files (
        sha256 TEXT PRIMARY KEY,
        path TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS items (
        path TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL,
        taken TEXT,
        sort_ms INTEGER NOT NULL,
        kind TEXT NOT NULL,
        area TEXT NOT NULL,
        origin TEXT NOT NULL,
        confidence TEXT NOT NULL,
        role TEXT NOT NULL,
        pair TEXT,
        albums TEXT NOT NULL,
        width INTEGER,
        height INTEGER
      );
      CREATE INDEX IF NOT EXISTS items_order ON items (area, sort_ms DESC, path DESC);
    `);
    this.getStmt = db.prepare("SELECT path FROM files WHERE sha256 = ?");
    this.putStmt = db.prepare(
      "INSERT INTO files (sha256, path) VALUES (?, ?) ON CONFLICT(sha256) DO UPDATE SET path = excluded.path",
    );
  }

  static open(path: string): PhotoIndex {
    return new PhotoIndex(new DatabaseSync(path));
  }

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number };
    return row.n;
  }

  /** Files per top folder: library, received/<origin>. */
  countByArea(): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT CASE
           WHEN path LIKE 'library/undated/%' THEN 'undated'
           WHEN path LIKE 'library/%' THEN 'library'
           WHEN path LIKE 'received/%' THEN 'received'
           ELSE 'other' END AS area, COUNT(*) AS n
         FROM files GROUP BY area`,
      )
      .all() as { area: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.area, r.n]));
  }

  /** Records what the gallery needs of a file, from its sidecar. */
  putItem(path: string, record: PhotoRecord): void {
    const ms = (iso: string | undefined) => (iso ? Date.parse(iso) || 0 : 0);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO items
           (path, sha256, taken, sort_ms, kind, area, origin, confidence, role, pair, albums, width, height)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        path,
        record.sha256,
        record.taken ?? null,
        ms(record.taken) || ms(record.dateGuess),
        VIDEO.test(path) ? "video" : "photo",
        areaOf(path),
        record.origin,
        record.dateConfidence,
        record.role,
        record.pair ?? null,
        JSON.stringify(record.albums),
        record.width ?? null,
        record.height ?? null,
      );
  }

  /** Gallery items, newest first. */
  items(query: ItemQuery = {}): GalleryItem[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (query.area) {
      where.push("area = ?");
      params.push(query.area);
    }
    if (query.album !== undefined) {
      where.push("EXISTS (SELECT 1 FROM json_each(items.albums) WHERE value = ?)");
      params.push(query.album);
    }
    if (query.primaryOnly)
      where.push(
        "role IN ('original', 'edited') AND NOT (role = 'edited' AND pair IS NOT NULL AND EXISTS (SELECT 1 FROM items o WHERE o.pair = items.pair AND o.role = 'original' AND o.path LIKE rtrim(items.path, replace(items.path, '/', '')) || '%'))",
      );
    if (query.after) {
      where.push("(sort_ms < ? OR (sort_ms = ? AND path < ?))");
      params.push(query.after.sortMs, query.after.sortMs, query.after.path);
    }
    const sql = `SELECT * FROM items ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY sort_ms DESC, path DESC LIMIT ?`;
    params.push(Math.min(query.limit ?? 200, 1000));
    return (this.db.prepare(sql).all(...params) as unknown as ItemRow[]).map(fromRow);
  }

  item(path: string): GalleryItem | undefined {
    const row = this.db.prepare("SELECT * FROM items WHERE path = ?").get(path) as
      | ItemRow
      | undefined;
    return row ? fromRow(row) : undefined;
  }

  /** The other files of a pair, in the same folder. */
  pairOf(item: GalleryItem): GalleryItem[] {
    if (!item.pair) return [];
    const dir = item.path.slice(0, item.path.lastIndexOf("/") + 1);
    return (
      this.db
        .prepare("SELECT * FROM items WHERE pair = ? AND path LIKE ? AND path != ? ORDER BY path")
        .all(item.pair, `${dir}%`, item.path) as unknown as ItemRow[]
    )
      .map(fromRow)
      .filter((i) => i.path.lastIndexOf("/") === dir.length - 1);
  }

  /** Counts per area, photos per year, and albums with their newest item as cover. */
  summary(): {
    areas: Record<string, number>;
    years: { year: number; count: number }[];
    albums: { name: string; count: number; cover: string; newest: number }[];
  } {
    const primary =
      "role IN ('original', 'edited') AND NOT (role = 'edited' AND pair IS NOT NULL AND EXISTS (SELECT 1 FROM items o WHERE o.pair = items.pair AND o.role = 'original' AND o.path LIKE rtrim(items.path, replace(items.path, '/', '')) || '%'))";
    const areas = this.db
      .prepare(`SELECT area, COUNT(*) AS n FROM items WHERE ${primary} GROUP BY area`)
      .all() as { area: string; n: number }[];
    const years = this.db
      .prepare(
        `SELECT CAST(substr(taken, 1, 4) AS INTEGER) AS year, COUNT(*) AS count FROM items
         WHERE area = 'library' AND taken IS NOT NULL AND ${primary}
         GROUP BY year ORDER BY year DESC`,
      )
      .all() as { year: number; count: number }[];
    const albums = this.db
      .prepare(
        `SELECT j.value AS name, COUNT(*) AS count, MAX(items.sort_ms) AS newest,
           (SELECT i2.path FROM items i2, json_each(i2.albums) j2
             WHERE j2.value = j.value AND i2.kind = 'photo' ORDER BY i2.sort_ms DESC LIMIT 1) AS cover
         FROM items, json_each(items.albums) j WHERE ${primary}
         GROUP BY j.value ORDER BY newest DESC`,
      )
      .all() as { name: string; count: number; cover: string | null; newest: number }[];
    return {
      areas: Object.fromEntries(areas.map((a) => [a.area, a.n])),
      years,
      albums: albums.map((a) => ({ ...a, cover: a.cover ?? "" })),
    };
  }

  /** True when the gallery table needs filling (a library from before it existed). */
  itemsMissing(): boolean {
    const files = this.count();
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number };
    return files > 0 && row.n === 0;
  }

  isEmpty(): boolean {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number };
    return row.n === 0;
  }

  get(sha256: string): string | undefined {
    const row = this.getStmt.get(sha256) as { path: string } | undefined;
    return row?.path;
  }

  put(sha256: string, path: string): void {
    this.putStmt.run(sha256, path);
  }

  remove(path: string): void {
    this.db.prepare("DELETE FROM files WHERE path = ?").run(path);
    this.db.prepare("DELETE FROM items WHERE path = ?").run(path);
  }

  close(): void {
    this.db.close();
  }
}
