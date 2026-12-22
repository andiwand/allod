// What imports into Files brought in, so importing again knows a file that was moved or renamed
// since. Kept on the config disk, by keyed hashes: names in it say nothing about encrypted files.
// A cache: without it, only files still where the import put them are known.

import { createHmac } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export class Imported {
  private readonly db: DatabaseSync;
  private readonly key: Uint8Array;

  constructor(configDir: string, key: Uint8Array) {
    this.key = key;
    this.db = new DatabaseSync(join(configDir, "imported.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS imported (
        file TEXT PRIMARY KEY, library INTEGER NOT NULL, at TEXT NOT NULL) WITHOUT ROWID;
    `);
  }

  close(): void {
    this.db.close();
  }

  private id(library: number, rel: string, sha256: string): string {
    return createHmac("sha256", this.key)
      .update([library, rel, sha256].join("\0"))
      .digest("base64url");
  }

  /** Notes that `rel` of an export, with this content, went to `at` in the library. */
  note(library: number, rel: string, sha256: string, at: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO imported (file, library, at) VALUES (?, ?, ?)")
      .run(this.id(library, rel, sha256), library, at);
  }

  /** Where `rel` with this content went, if it was imported before. */
  where(library: number, rel: string, sha256: string): string | undefined {
    return (
      this.db
        .prepare("SELECT at FROM imported WHERE file = ?")
        .get(this.id(library, rel, sha256)) as { at: string } | undefined
    )?.at;
  }

  /** The library is gone. */
  forget(library: number): void {
    this.db.prepare("DELETE FROM imported WHERE library = ?").run(library);
  }
}
