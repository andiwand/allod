// The hash index in .allod/index.sqlite: which file in the library has which content. A cache;
// PhotoLibrary.rebuildIndex() makes it again from the sidecars.

import { DatabaseSync, type StatementSync } from "node:sqlite";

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

  close(): void {
    this.db.close();
  }
}
