// What WebDAV backup apps uploaded into folders that encrypt (see "Who encrypts" in
// spec/encryption.md). The file is encrypted on arrival and named by its id, so an app that
// compares names would miss it and upload it again. The server remembers, for as long as the
// encrypted file is there, which name it came under, so the app sees its own names when it
// looks. The names are kept in the config folder, apart from the data, encrypted with a key of
// the server's (the server saw them as they came anyway); lookups go by keyed hashes.

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { join, posix } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface ArrivalInfo {
  size: number;
  modified: Date;
  etag: string;
}

export interface Arrival extends ArrivalInfo {
  /** The name it came under. */
  name: string;
  /** The encrypted file, relative to the place's root. */
  file: string;
}

export class Arrivals {
  private readonly db: DatabaseSync;
  private readonly key: Uint8Array;

  constructor(configDir: string, key: Uint8Array) {
    this.key = key;
    this.db = new DatabaseSync(join(configDir, "arrivals.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS arrivals (
        at TEXT PRIMARY KEY,
        folder TEXT NOT NULL,
        name TEXT NOT NULL,
        file TEXT NOT NULL,
        size INTEGER NOT NULL,
        modified INTEGER NOT NULL,
        etag TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS arrivals_folder ON arrivals (folder);
    `);
  }

  close(): void {
    this.db.close();
  }

  private mac(...parts: string[]): string {
    return createHmac("sha256", this.key).update(parts.join("\0")).digest("base64url");
  }

  private seal(text: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
  }

  private open(b64: string): string | undefined {
    try {
      const raw = Buffer.from(b64, "base64");
      const d = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
      d.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
    } catch {
      return undefined;
    }
  }

  /** Notes a file encrypted on arrival at `path` (relative to `root`), stored as `file`. */
  note(root: string, path: string, file: string, info: ArrivalInfo): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO arrivals (at, folder, name, file, size, modified, etag) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        this.mac(root, path),
        this.mac(root, folderOf(path)),
        this.seal(posix.basename(path)),
        this.seal(file),
        info.size,
        info.modified.getTime(),
        info.etag,
      );
  }

  private async alive(
    root: string,
    row: { at: string; name: string; file: string; size: number; modified: number; etag: string },
  ): Promise<Arrival | undefined> {
    const name = this.open(row.name);
    const file = this.open(row.file);
    // Gone (deleted, moved, renamed in the app) or unreadable: forgotten.
    if (!name || !file || !(await stat(join(root, file)).catch(() => undefined))?.isFile()) {
      this.db.prepare("DELETE FROM arrivals WHERE at = ?").run(row.at);
      return undefined;
    }
    return { name, file, size: row.size, modified: new Date(row.modified), etag: row.etag };
  }

  /** What arrived at `path`, if its encrypted file is still there. */
  async get(root: string, path: string): Promise<Arrival | undefined> {
    const row = this.db.prepare("SELECT * FROM arrivals WHERE at = ?").get(this.mac(root, path)) as
      | { at: string; name: string; file: string; size: number; modified: number; etag: string }
      | undefined;
    return row ? this.alive(root, row) : undefined;
  }

  /** What arrived in a folder, with its encrypted files still there. */
  async list(root: string, folder: string): Promise<Arrival[]> {
    const rows = this.db
      .prepare("SELECT * FROM arrivals WHERE folder = ?")
      .all(this.mac(root, folder)) as {
      at: string;
      name: string;
      file: string;
      size: number;
      modified: number;
      etag: string;
    }[];
    const out: Arrival[] = [];
    for (const r of rows) {
      const a = await this.alive(root, r);
      if (a) out.push(a);
    }
    return out;
  }

  forget(root: string, path: string): void {
    this.db.prepare("DELETE FROM arrivals WHERE at = ?").run(this.mac(root, path));
  }
}

/** The folder of a path within a place ("" for its root). */
function folderOf(path: string): string {
  const dir = posix.dirname(path);
  return dir === "." || dir === "/" ? "" : dir;
}
