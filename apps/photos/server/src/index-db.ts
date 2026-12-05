// The hash index in .allod/index.sqlite: which file in the library has which content. A cache;
// PhotoLibrary.rebuildIndex() makes it again from the sidecars.

import { DatabaseSync, type StatementSync } from "node:sqlite";
import { isVideoName } from "./metadata.ts";
import { ASK, SURE } from "./tags.ts";
import type { PhotoRecord, Role } from "./types.ts";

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
  phash?: string;
  tags: string[];
  /** Tags a model wasn't sure of, still to ask the user about. */
  asks: string[];
  /** A model has looked at it. */
  scored: boolean;
  /** Versions of one picture kept together: the hash of the one the gallery shows. */
  stack?: string;
  /** How many versions its stack has (in gallery listings). */
  stackSize?: number;
  /** Turned clockwise by the user (90, 180, 270); width and height are the file's own. */
  rotation?: number;
}

/** A question for the user: two files that look like the same picture. */
export interface DuplicateQuestion {
  key: string;
  a: string;
  b: string;
  /** Which one Allod would keep, if it has a view. */
  suggest: "a" | "b" | "unsure";
}

export interface ItemQuery {
  area?: GalleryItem["area"];
  album?: string;
  tag?: string;
  /**
   * Only what the gallery shows: the first file of each pair (the photo of a Live Photo, the
   * original of an edit), and of each stack its cover.
   */
  primaryOnly?: boolean;
  /** Leaves out items with any of these tags (the timeline's hidden tags). */
  hideTags?: string[];
  /** Keyset paging: items after this one in the order (newest first). */
  after?: { sortMs: number; path: string };
  /**
   * Keyset paging the other way: the items just before this one in the order (newer), still
   * newest first. Not with `after`.
   */
  before?: { sortMs: number; path: string };
  limit?: number;
}

/**
 * Bump when the tables change: the index is then dropped and rebuilt from the sidecars. Also
 * bumped to run what a rebuild does once more (6: photos dated by a wrong EXIF date move to the
 * date in their names).
 */
const SCHEMA_VERSION = 6;

/** Which file of a pair the gallery shows: the lowest rank in the pair. */
const RANK: Record<Role, number> = { original: 0, edited: 1, raw: 2, "live-video": 3 };

/**
 * Only the first file of each pair (no file of its pair in its folder ranks before it), and of
 * each stack its cover. A stack whose cover isn't indexed (its file is gone, or offline in a
 * folder read in place) shows its first version instead, as PhotoIndex.stack orders them, so
 * that the others don't vanish with it.
 */
function primary(table: string): string {
  return `NOT EXISTS (SELECT 1 FROM items o
    WHERE o.pair = ${table}.pair AND o.dir = ${table}.dir AND o.rank < ${table}.rank)
    AND (${table}.stack IS NULL OR ${table}.stack = ${table}.sha256 OR (
      NOT EXISTS (SELECT 1 FROM items c WHERE c.stack = ${table}.stack AND c.sha256 = c.stack)
      AND NOT EXISTS (SELECT 1 FROM items o WHERE o.stack = ${table}.stack
        AND (o.sort_ms < ${table}.sort_ms OR (o.sort_ms = ${table}.sort_ms AND o.path < ${table}.path)))))`;
}
const PRIMARY = primary("items");

/** SQL: the item has none of these tags (one ? per tag). */
function notTagged(tags: string[]): string {
  return `NOT EXISTS (SELECT 1 FROM json_each(items.tags) WHERE value IN (${tags.map(() => "?").join(", ")}))`;
}

function dirOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/") + 1);
}

export function areaOf(
  path: string,
  record?: Pick<PhotoRecord, "taken" | "origin">,
): GalleryItem["area"] {
  // A folder read in place keeps its own order: the area comes from what is known of the file.
  if (path.startsWith("folder/") && record) {
    if (record.origin === "messenger" || record.origin === "download") return "received";
    return record.taken ? "library" : "undated";
  }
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
  phash: string | null;
  tags: string;
  asks: string;
  scored: number;
  stack: string | null;
  stack_size?: number;
  rotation: number;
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
    tags: [],
    asks: [],
    scored: r.scored === 1,
  };
  if (r.taken) item.taken = r.taken;
  if (r.pair) item.pair = r.pair;
  if (r.width && r.height) {
    item.width = r.width;
    item.height = r.height;
  }
  if (r.phash) item.phash = r.phash;
  if (r.stack) item.stack = r.stack;
  if (r.stack_size && r.stack_size > 1) item.stackSize = r.stack_size;
  if (r.rotation) item.rotation = r.rotation;
  item.tags = JSON.parse(r.tags) as string[];
  item.asks = JSON.parse(r.asks) as string[];
  return item;
}

/** Tags a model scored between "ask" and "sure" that the user hasn't decided on. */
export function openQuestions(record: PhotoRecord): string[] {
  const decided = new Set([...record.tags, ...(record.tagsRejected ?? [])]);
  return Object.entries(record.tagScores ?? {})
    .filter(([tag, score]) => score >= ASK && score < SURE && !decided.has(tag))
    .map(([tag]) => tag);
}

export class PhotoIndex {
  private readonly db: DatabaseSync;
  private readonly getStmt: StatementSync;
  private readonly putStmt: StatementSync;
  private readonly putItemStmt: StatementSync;
  private readonly itemStmt: StatementSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
    db.exec("PRAGMA journal_mode = WAL");
    const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (user_version !== SCHEMA_VERSION) {
      db.exec(`DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS items; DROP TABLE IF EXISTS review;
        PRAGMA user_version = ${SCHEMA_VERSION};`);
    }
    // Vectors for search by text: costly to make, so kept across rebuilds and schema changes,
    // by content (a moved or renamed file keeps its vector). One byte per value.
    db.exec(`CREATE TABLE IF NOT EXISTS vectors (
      sha256 TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      vec BLOB NOT NULL
    )`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS files (
        sha256 TEXT PRIMARY KEY,
        path TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS items (
        path TEXT PRIMARY KEY,
        dir TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        taken TEXT,
        sort_ms INTEGER NOT NULL,
        kind TEXT NOT NULL,
        area TEXT NOT NULL,
        origin TEXT NOT NULL,
        confidence TEXT NOT NULL,
        role TEXT NOT NULL,
        rank INTEGER NOT NULL,
        pair TEXT,
        albums TEXT NOT NULL,
        width INTEGER,
        height INTEGER,
        phash TEXT,
        tags TEXT NOT NULL,
        asks TEXT NOT NULL,
        scored INTEGER NOT NULL,
        stack TEXT,
        rotation INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS review (
        key TEXT PRIMARY KEY,
        a TEXT NOT NULL,
        b TEXT NOT NULL,
        suggest TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS items_order ON items (area, sort_ms DESC, path DESC);
      CREATE INDEX IF NOT EXISTS items_time ON items (sort_ms);
      CREATE INDEX IF NOT EXISTS items_pair ON items (pair, dir);
      CREATE INDEX IF NOT EXISTS items_stack ON items (stack);
    `);
    this.getStmt = db.prepare("SELECT path FROM files WHERE sha256 = ?");
    // One path per content and one content per path: a file edited in place replaces its row.
    this.putStmt = db.prepare("INSERT OR REPLACE INTO files (sha256, path) VALUES (?, ?)");
    this.itemStmt = db.prepare("SELECT * FROM items WHERE path = ?");
    this.putItemStmt = db.prepare(
      `INSERT OR REPLACE INTO items
         (path, dir, sha256, taken, sort_ms, kind, area, origin, confidence, role, rank, pair, albums,
          width, height, phash, tags, asks, scored, stack, rotation)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  static open(path: string): PhotoIndex {
    return new PhotoIndex(new DatabaseSync(path));
  }

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number };
    return row.n;
  }

  isEmpty(): boolean {
    return this.count() === 0;
  }

  /** Files per area: library, undated, received. */
  countByArea(): Record<string, number> {
    const rows = this.db.prepare("SELECT area, COUNT(*) AS n FROM items GROUP BY area").all() as {
      area: string;
      n: number;
    }[];
    return Object.fromEntries(rows.map((r) => [r.area, r.n]));
  }

  /** Records what the gallery needs of a file, from its sidecar. */
  putItem(path: string, record: PhotoRecord): void {
    const ms = (iso: string | undefined) => (iso ? Date.parse(iso) || 0 : 0);
    this.putItemStmt.run(
      path,
      dirOf(path),
      record.sha256,
      record.taken ?? null,
      ms(record.taken) || ms(record.dateGuess),
      isVideoName(path) ? "video" : "photo",
      areaOf(path, record),
      record.origin,
      record.dateConfidence,
      record.role,
      RANK[record.role] ?? 0,
      record.pair ?? null,
      JSON.stringify(record.albums),
      record.width ?? null,
      record.height ?? null,
      record.phash ?? null,
      JSON.stringify(record.tags),
      JSON.stringify(openQuestions(record)),
      record.tagScores ? 1 : 0,
      record.stack ?? null,
      record.rotation ?? 0,
    );
  }

  /** Photos taken within `windowMs` of a time, for finding copies of the same picture. */
  near(sortMs: number, windowMs: number): GalleryItem[] {
    return (
      this.db
        .prepare("SELECT * FROM items WHERE sort_ms BETWEEN ? AND ? AND kind = 'photo'")
        .all(sortMs - windowMs, sortMs + windowMs) as unknown as ItemRow[]
    ).map(fromRow);
  }

  /** All photos with a hash, oldest first: for a scan for copies after a rebuild. */
  hashed(): GalleryItem[] {
    return (
      this.db
        .prepare("SELECT * FROM items WHERE phash IS NOT NULL AND sort_ms > 0 ORDER BY sort_ms")
        .all() as unknown as ItemRow[]
    ).map(fromRow);
  }

  /**
   * Photos a model hasn't looked at yet: no scores, no fingerprint, or (with `model`) no vector
   * of that model. Newest first.
   */
  /** How many photos `unscored` has to give, all told. */
  unscoredCount(model?: string): number {
    const noVector = model
      ? "OR NOT EXISTS (SELECT 1 FROM vectors v WHERE v.sha256 = items.sha256 AND v.model = ?)"
      : "";
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM items WHERE kind = 'photo' AND (scored = 0 OR phash IS NULL ${noVector})
         AND ${PRIMARY}`,
      )
      .get(...(model ? [model] : [])) as { n: number };
    return row.n;
  }

  unscored(limit: number, model?: string): GalleryItem[] {
    const noVector = model
      ? "OR NOT EXISTS (SELECT 1 FROM vectors v WHERE v.sha256 = items.sha256 AND v.model = ?)"
      : "";
    const params: (string | number)[] = model ? [model, limit] : [limit];
    return (
      this.db
        .prepare(
          `SELECT * FROM items WHERE kind = 'photo' AND (scored = 0 OR phash IS NULL ${noVector})
           AND ${PRIMARY} ORDER BY sort_ms DESC LIMIT ?`,
        )
        .all(...params) as unknown as ItemRow[]
    ).map(fromRow);
  }

  /** Keeps a picture's vector (unit length), one signed byte per value. */
  putVector(sha256: string, model: string, vector: Float32Array): void {
    const bytes = new Int8Array(vector.length);
    for (let i = 0; i < vector.length; i++) {
      bytes[i] = Math.max(-127, Math.min(127, Math.round((vector[i] as number) * 127)));
    }
    this.db
      .prepare("INSERT OR REPLACE INTO vectors (sha256, model, vec) VALUES (?, ?, ?)")
      // No vector (a picture no tool can read): an empty blob; one on an empty ArrayBuffer
      // would be bound as NULL.
      .run(sha256, model, bytes.length ? new Uint8Array(bytes.buffer) : Buffer.alloc(0));
    this.vectorCache = undefined;
  }

  private vectorCache: { model: string; shas: string[]; vecs: Int8Array; size: number } | undefined;

  /**
   * The pictures closest to `query` (a unit vector of `model`), best first: hashes with their
   * cosine similarity. Vectors stay in memory between searches (about 0.5 KB a photo).
   */
  nearest(query: Float32Array, model: string, limit: number): { sha256: string; score: number }[] {
    if (this.vectorCache?.model !== model) {
      const rows = this.db
        .prepare("SELECT sha256, vec FROM vectors WHERE model = ?")
        .all(model) as { sha256: string; vec: Uint8Array }[];
      const size = query.length;
      // Empty vectors mark pictures no tool could read.
      const usable = rows.filter((r) => r.vec.byteLength === size);
      const vecs = new Int8Array(usable.length * size);
      for (const [i, r] of usable.entries()) {
        vecs.set(new Int8Array(r.vec.buffer, r.vec.byteOffset, size), i * size);
      }
      this.vectorCache = { model, shas: usable.map((r) => r.sha256), vecs, size };
    }
    const { shas, vecs, size } = this.vectorCache;
    const scores = new Float32Array(shas.length);
    for (let i = 0; i < shas.length; i++) {
      let dot = 0;
      const at = i * size;
      for (let k = 0; k < size; k++) dot += (vecs[at + k] as number) * (query[k] as number);
      scores[i] = dot / 127;
    }
    const order = [...scores.keys()].sort((a, b) => (scores[b] as number) - (scores[a] as number));
    return order
      .slice(0, limit)
      .map((i) => ({ sha256: shas[i] as string, score: scores[i] as number }));
  }

  /** How many pictures have a vector of `model`, and how many photos there are. */
  /** Forgets what a model saw in a picture (its file was encrypted, or is gone). */
  removeVectors(sha256: string): void {
    this.db.prepare("DELETE FROM vectors WHERE sha256 = ?").run(sha256);
  }

  vectorCount(model: string): { vectors: number; photos: number } {
    const v = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM items WHERE kind = 'photo' AND ${PRIMARY}
         AND EXISTS (SELECT 1 FROM vectors v WHERE v.sha256 = items.sha256 AND v.model = ?)`,
      )
      .get(model) as { n: number };
    const p = this.db
      .prepare(`SELECT COUNT(*) AS n FROM items WHERE kind = 'photo' AND ${PRIMARY}`)
      .get() as { n: number };
    return { vectors: v.n, photos: p.n };
  }

  /** The items the gallery shows for these hashes (covers of stacks, photos of pairs). */
  shownFor(shas: string[]): GalleryItem[] {
    if (shas.length === 0) return [];
    const rows: ItemRow[] = [];
    for (let i = 0; i < shas.length; i += 500) {
      const part = shas.slice(i, i + 500);
      rows.push(
        ...(this.db
          .prepare(
            `SELECT items.*, CASE WHEN items.stack IS NULL THEN 1
               ELSE (SELECT COUNT(*) FROM items s WHERE s.stack = items.stack) END AS stack_size
             FROM items WHERE sha256 IN (${part.map(() => "?").join(",")}) AND ${PRIMARY}`,
          )
          .all(...part) as unknown as ItemRow[]),
      );
    }
    return rows.map(fromRow);
  }

  putQuestion(q: DuplicateQuestion): void {
    this.db
      .prepare("INSERT OR REPLACE INTO review (key, a, b, suggest) VALUES (?, ?, ?, ?)")
      .run(q.key, q.a, q.b, q.suggest);
  }

  questions(): DuplicateQuestion[] {
    return this.db
      .prepare("SELECT * FROM review ORDER BY key")
      .all() as unknown as DuplicateQuestion[];
  }

  /** Forgets the questions about a file (it was deleted, replaced, or answered). */
  dropQuestion(key: string): void {
    this.db.prepare("DELETE FROM review WHERE key = ?").run(key);
  }

  dropQuestions(path: string): void {
    this.db.prepare("DELETE FROM review WHERE a = ? OR b = ?").run(path, path);
  }

  /** Photos with tags still to ask about (about `tag`, if given). */
  tagQuestions(limit = 200, tag?: string): GalleryItem[] {
    const about = tag
      ? " AND EXISTS (SELECT 1 FROM json_each(items.asks) j WHERE j.value = ?)"
      : "";
    return (
      this.db
        .prepare(
          `SELECT * FROM items WHERE asks != '[]' AND ${PRIMARY}${about}
           ORDER BY sort_ms DESC LIMIT ?`,
        )
        .all(...(tag ? [tag] : []), limit) as unknown as ItemRow[]
    ).map(fromRow);
  }

  /** How many photos each tag still has a question about, most first. */
  tagQuestionCounts(): { tag: string; count: number }[] {
    return this.db
      .prepare(
        `SELECT j.value AS tag, COUNT(*) AS count FROM items, json_each(items.asks) j
         WHERE ${PRIMARY} GROUP BY j.value ORDER BY count DESC, j.value`,
      )
      .all() as { tag: string; count: number }[];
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
    if (query.tag !== undefined) {
      where.push("EXISTS (SELECT 1 FROM json_each(items.tags) WHERE value = ?)");
      params.push(query.tag);
    }
    if (query.primaryOnly) where.push(PRIMARY);
    if (query.hideTags?.length) {
      where.push(notTagged(query.hideTags));
      params.push(...query.hideTags);
    }
    if (query.after) {
      where.push("(sort_ms < ? OR (sort_ms = ? AND path < ?))");
      params.push(query.after.sortMs, query.after.sortMs, query.after.path);
    }
    if (query.before) {
      where.push("(sort_ms > ? OR (sort_ms = ? AND path > ?))");
      params.push(query.before.sortMs, query.before.sortMs, query.before.path);
    }
    // Newer ones are taken nearest the cursor first, then turned around.
    const order = query.before ? "ASC" : "DESC";
    const sql = `SELECT items.*,
        CASE WHEN items.stack IS NULL THEN 1
          ELSE (SELECT COUNT(*) FROM items s WHERE s.stack = items.stack) END AS stack_size
      FROM items ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY sort_ms ${order}, path ${order} LIMIT ?`;
    params.push(Math.min(query.limit ?? 200, 1000));
    const rows = this.db.prepare(sql).all(...params) as unknown as ItemRow[];
    if (query.before) rows.reverse();
    return rows.map(fromRow);
  }

  item(path: string): GalleryItem | undefined {
    const row = this.itemStmt.get(path) as ItemRow | undefined;
    return row ? fromRow(row) : undefined;
  }

  /** The versions in a stack, the cover first. */
  stack(id: string): GalleryItem[] {
    return (
      this.db
        .prepare("SELECT * FROM items WHERE stack = ? ORDER BY sha256 != stack, sort_ms, path")
        .all(id) as unknown as ItemRow[]
    ).map(fromRow);
  }

  /** The other files of a pair, in the same folder. */
  pairOf(item: GalleryItem): GalleryItem[] {
    if (!item.pair) return [];
    return (
      this.db
        .prepare("SELECT * FROM items WHERE pair = ? AND dir = ? AND path != ? ORDER BY path")
        .all(item.pair, dirOf(item.path), item.path) as unknown as ItemRow[]
    ).map(fromRow);
  }

  /**
   * Counts per area, photos per year and month, and albums with their newest item as cover.
   * Areas, years and months leave out photos with a hidden tag; albums and tags count everything.
   */
  summary(hideTags: string[] = []): {
    areas: Record<string, number>;
    years: { year: number; count: number }[];
    /** The timeline's months ("2024-05", in the photos' own time), newest first. */
    months: { month: string; count: number }[];
    albums: {
      name: string;
      count: number;
      cover: string;
      /**
       * When its newest photo was taken (ms), by the photos with a date: an undated one's guess
       * (often the day it was imported) doesn't count, unless none has a date.
       */
      newest: number;
      /** When its first photo was taken (ms), if any has a date. */
      oldest?: number;
      /** The cover's rotation, for its thumbnail's address. */
      coverRotation?: number;
    }[];
    tags: { name: string; count: number }[];
    /** Possible copies to decide on. */
    questions: number;
    /** Photos with tags a model wasn't sure of: to check, when the user likes. */
    tagChecks: number;
  } {
    const shown = hideTags.length ? ` AND ${notTagged(hideTags)}` : "";
    const areas = this.db
      .prepare(`SELECT area, COUNT(*) AS n FROM items WHERE ${PRIMARY}${shown} GROUP BY area`)
      .all(...hideTags) as { area: string; n: number }[];
    const years = this.db
      .prepare(
        `SELECT CAST(substr(taken, 1, 4) AS INTEGER) AS year, COUNT(*) AS count FROM items
         WHERE area = 'library' AND taken IS NOT NULL AND ${PRIMARY}${shown}
         GROUP BY year ORDER BY year DESC`,
      )
      .all(...hideTags) as { year: number; count: number }[];
    const months = this.db
      .prepare(
        `SELECT substr(taken, 1, 7) AS month, COUNT(*) AS count FROM items
         WHERE area = 'library' AND taken IS NOT NULL AND ${PRIMARY}${shown}
         GROUP BY month ORDER BY month DESC`,
      )
      .all(...hideTags) as { month: string; count: number }[];
    const albums = this.db
      .prepare(
        `SELECT j.value AS name, COUNT(*) AS count,
           COALESCE(MAX(CASE WHEN items.taken IS NOT NULL THEN items.sort_ms END),
             MAX(items.sort_ms)) AS newest,
           MIN(CASE WHEN items.taken IS NOT NULL THEN items.sort_ms END) AS oldest
         FROM items, json_each(items.albums) j WHERE ${PRIMARY}
         GROUP BY j.value ORDER BY newest DESC, j.value`,
      )
      .all() as { name: string; count: number; newest: number; oldest: number | null }[];
    // Each album's newest photo as its cover, in one pass (SQLite takes the bare column from the
    // row with the MAX), not one search of all items per album.
    const covers = new Map(
      (
        this.db
          .prepare(
            `SELECT j.value AS name, items.path AS cover, items.rotation AS rotation,
               MAX(items.sort_ms)
             FROM items, json_each(items.albums) j WHERE items.kind = 'photo' AND ${PRIMARY}
             GROUP BY j.value`,
          )
          .all() as { name: string; cover: string; rotation: number }[]
      ).map((r) => [r.name, r]),
    );
    const tags = this.db
      .prepare(
        `SELECT j.value AS name, COUNT(*) AS count FROM items, json_each(items.tags) j
         WHERE ${PRIMARY} GROUP BY j.value ORDER BY count DESC`,
      )
      .all() as { name: string; count: number }[];
    const asked = this.db
      .prepare(`SELECT COUNT(*) AS n FROM items WHERE asks != '[]' AND ${PRIMARY}`)
      .get() as { n: number };
    const dupes = this.db.prepare("SELECT COUNT(*) AS n FROM review").get() as { n: number };
    return {
      areas: Object.fromEntries(areas.map((a) => [a.area, a.n])),
      years,
      months,
      albums: albums.map((a) => {
        const c = covers.get(a.name);
        const { oldest, ...rest } = a;
        return {
          ...rest,
          ...(oldest ? { oldest } : {}),
          cover: c?.cover ?? "",
          ...(c?.rotation ? { coverRotation: c.rotation } : {}),
        };
      }),
      tags,
      questions: dupes.n,
      tagChecks: asked.n,
    };
  }

  get(sha256: string): string | undefined {
    const row = this.getStmt.get(sha256) as { path: string } | undefined;
    return row?.path;
  }

  /** Paths of files that start with `prefix`. */
  withPrefix(prefix: string): string[] {
    const rows = this.db
      .prepare("SELECT path FROM files WHERE path >= ? AND path < ?")
      .all(prefix, `${prefix}\u{10ffff}`) as { path: string }[];
    return rows.map((r) => r.path);
  }

  put(sha256: string, path: string): void {
    this.putStmt.run(sha256, path);
  }

  remove(path: string): void {
    this.db.prepare("DELETE FROM files WHERE path = ?").run(path);
    this.db.prepare("DELETE FROM items WHERE path = ?").run(path);
    this.dropQuestions(path);
  }

  /** Empties the index and fills it again in one transaction. */
  async refill(fill: () => Promise<void>): Promise<void> {
    this.db.exec("BEGIN");
    try {
      this.db.exec("DELETE FROM files; DELETE FROM items; DELETE FROM review;");
      await fill();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
