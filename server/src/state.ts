// The server's own state: users, sessions, libraries and who may use them, uploads, import jobs
// and settings. This is account data, not user data: photos and messages stay plain files in
// the libraries. It lives in the config folder (ALLOD_CONFIG, default "config" next to the data).

import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const scrypt = promisify(scryptCb) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

export type App = "photos" | "messages" | "files" | "mail" | "notes" | "calendar" | "contacts";
export const APPS: readonly App[] = [
  "photos",
  "messages",
  "files",
  "mail",
  "notes",
  "calendar",
  "contacts",
];
export type Role = "read" | "write";

export interface User {
  id: number;
  username: string;
  displayName: string;
  isAdmin: boolean;
  /** Bytes the user's own libraries may use; null for no limit. */
  quotaBytes: number | null;
  disabled: boolean;
  createdAt: string;
}

export interface Library {
  id: number;
  app: App;
  name: string;
  path: string;
  /** The user whose own library this is; null for a shared library. */
  ownerId: number | null;
  createdAt: string;
}

export interface LibraryAccess extends Library {
  role: Role | "owner";
}

export type JobStatus = "queued" | "running" | "done" | "failed";

export interface Job {
  id: number;
  userId: number;
  libraryId: number;
  kind: string;
  inputs: string[];
  options: Record<string, unknown>;
  status: JobStatus;
  progress: Record<string, unknown> | null;
  summary: Record<string, unknown> | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface Upload {
  id: string;
  userId: number;
  name: string;
  size: number;
  received: number;
  /**
   * Pieces past `received` that have arrived already (start, end exclusive), sorted: the browser
   * sends a few pieces at once, and they finish in any order.
   */
  ahead: [number, number][];
  path: string;
  createdAt: string;
  /** Fetched by the server from this link, not sent by the browser. */
  url: string | null;
  /** Why fetching the link stopped (it can be tried again). */
  error: string | null;
  /** A link the user paused: not fetched until they go on (also not after a restart). */
  paused: boolean;
  /** When it left the import page's batch: imported (or tried), or set aside. */
  doneAt: string | null;
  /** When it goes (an imported one, kept a while to import again); null: until removed. */
  expiresAt: string | null;
}

/**
 * Whether an upload is all there. A link of unknown size has size 0 until it has been fetched;
 * one that failed is not there, however much came.
 */
export const uploadComplete = (u: Upload): boolean =>
  u.size > 0 && u.received >= u.size && !u.error;

/**
 * Where an upload stands once the piece `start`..`end` (exclusive) has arrived: `received` moves
 * on over every piece that now joins up with it; the others wait in `ahead`, merged and sorted.
 */
export function withPiece(
  received: number,
  ahead: [number, number][],
  start: number,
  end: number,
): { received: number; ahead: [number, number][] } {
  const pieces = [...ahead, [start, end] as [number, number]].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [a, b] of pieces) {
    const last = merged.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  while (merged[0] && merged[0][0] <= received) {
    received = Math.max(received, (merged.shift() as [number, number])[1]);
  }
  return { received, ahead: merged };
}

export interface AppPassword {
  id: number;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** When it ends unless used (made by connecting an app); null: never. */
  expiresAt: string | null;
}

const now = () => new Date().toISOString();

/** What is shared: a file or folder of Files, or an album of Photos. */
export type ShareKind = "files" | "album";

export interface Share {
  id: number;
  userId: number;
  libraryId: number;
  kind: ShareKind;
  path: string;
  title: string;
  /** Only looking, or changing it too (files and folders). */
  role: Role;
  /** Shared with this user, in their Files; null: a link, for anyone who has it. */
  toUserId: number | null;
  /** A password must be given to open it (its hash is kept, never sent). */
  hasPassword: boolean;
  passwordHash: string | null;
  createdAt: string;
  expiresAt: string | null;
  views: number;
}

interface ShareRow {
  id: number;
  user_id: number;
  library_id: number;
  kind: string;
  path: string;
  title: string;
  role: string;
  to_user_id: number | null;
  password_hash: string | null;
  created_at: string;
  expires_at: string | null;
  views: number;
}

const shareOf = (r: ShareRow): Share => ({
  id: r.id,
  userId: r.user_id,
  libraryId: r.library_id,
  kind: r.kind === "album" ? "album" : "files",
  path: r.path,
  title: r.title,
  role: r.role === "write" ? "write" : "read",
  toUserId: r.to_user_id,
  hasPassword: r.password_hash !== null,
  passwordHash: r.password_hash,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  views: r.views,
});

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password.normalize("NFC"), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, n, r, p, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const actual = await scrypt(
    password.normalize("NFC"),
    Buffer.from(salt, "base64"),
    expected.length,
    {
      N: Number(n),
      r: Number(r),
      p: Number(p),
      maxmem: SCRYPT.maxmem,
    },
  );
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export const USERNAME = /^[a-z0-9][a-z0-9._-]{1,31}$/;

interface UserRow {
  id: number;
  username: string;
  display_name: string;
  password_hash: string;
  is_admin: number;
  quota_bytes: number | null;
  disabled: number;
  created_at: string;
}

interface AppPasswordRow {
  id: number;
  name: string;
  created_at: string;
  last_used_at: string | null;
  idle_days: number | null;
}

/** When an app password ends unless it is used: `idle_days` after its last use; null: never. */
function expiresAt(r: Pick<AppPasswordRow, "created_at" | "last_used_at" | "idle_days">) {
  if (r.idle_days === null) return null;
  const from = Date.parse(r.last_used_at ?? r.created_at);
  return new Date(from + r.idle_days * 86_400_000).toISOString();
}

function user(r: UserRow): User {
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name,
    isAdmin: r.is_admin === 1,
    quotaBytes: r.quota_bytes,
    disabled: r.disabled === 1,
    createdAt: r.created_at,
  };
}

interface LibraryRow {
  id: number;
  app: string;
  name: string;
  path: string;
  owner_id: number | null;
  created_at: string;
}

function library(r: LibraryRow, base: string): Library {
  return {
    id: r.id,
    app: r.app as App,
    name: r.name,
    path: isAbsolute(r.path) ? r.path : join(base, r.path),
    ownerId: r.owner_id,
    createdAt: r.created_at,
  };
}

interface UploadRow {
  id: string;
  user_id: number;
  name: string;
  size: number;
  received: number;
  ahead: string | null;
  path: string;
  created_at: string;
  url: string | null;
  error: string | null;
  paused: number | null;
  done_at: string | null;
  expires_at: string | null;
}

function upload(r: UploadRow): Upload {
  return {
    id: r.id,
    userId: r.user_id,
    name: r.name,
    size: r.size,
    received: r.received,
    ahead: r.ahead ? (JSON.parse(r.ahead) as [number, number][]) : [],
    path: r.path,
    createdAt: r.created_at,
    url: r.url,
    error: r.error,
    paused: r.paused === 1,
    doneAt: r.done_at,
    expiresAt: r.expires_at,
  };
}

interface JobRow {
  id: number;
  user_id: number;
  library_id: number;
  kind: string;
  inputs: string;
  options: string;
  status: string;
  progress: string | null;
  summary: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

function job(r: JobRow): Job {
  return {
    id: r.id,
    userId: r.user_id,
    libraryId: r.library_id,
    kind: r.kind,
    inputs: JSON.parse(r.inputs) as string[],
    options: JSON.parse(r.options) as Record<string, unknown>,
    status: r.status as JobStatus,
    progress: r.progress ? (JSON.parse(r.progress) as Record<string, unknown>) : null,
    summary: r.summary ? (JSON.parse(r.summary) as Record<string, unknown>) : null,
    error: r.error,
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}

export class State {
  private readonly db: DatabaseSync;
  /** Library folders inside it are stored relative to it, so the data folder can move. */
  private readonly base: string;

  constructor(path: string, base = "/") {
    this.base = base;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        is_admin INTEGER NOT NULL DEFAULT 0,
        quota_bytes INTEGER,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS libraries (
        id INTEGER PRIMARY KEY,
        app TEXT NOT NULL,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS library_members (
        library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        PRIMARY KEY (library_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS uploads (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        received INTEGER NOT NULL DEFAULT 0,
        path TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        inputs TEXT NOT NULL,
        options TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL,
        progress TEXT,
        summary TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS secrets (
        scope TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_passwords (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS share_links (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        path TEXT NOT NULL,
        title TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        password_hash TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        views INTEGER NOT NULL DEFAULT 0
      );
    `);
    // Columns added since the first release.
    const has = (table: string, column: string) =>
      (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
        (c) => c.name === column,
      );
    if (!has("uploads", "url")) this.db.exec("ALTER TABLE uploads ADD COLUMN url TEXT");
    if (!has("app_passwords", "idle_days"))
      this.db.exec("ALTER TABLE app_passwords ADD COLUMN idle_days INTEGER");
    if (!has("uploads", "error")) this.db.exec("ALTER TABLE uploads ADD COLUMN error TEXT");
    if (!has("uploads", "paused")) this.db.exec("ALTER TABLE uploads ADD COLUMN paused INTEGER");
    if (!has("uploads", "ahead")) this.db.exec("ALTER TABLE uploads ADD COLUMN ahead TEXT");
    if (!has("uploads", "done_at")) this.db.exec("ALTER TABLE uploads ADD COLUMN done_at TEXT");
    if (!has("uploads", "expires_at"))
      this.db.exec("ALTER TABLE uploads ADD COLUMN expires_at TEXT");
    if (!has("share_links", "role"))
      this.db.exec("ALTER TABLE share_links ADD COLUMN role TEXT NOT NULL DEFAULT 'read'");
    if (!has("share_links", "to_user_id"))
      this.db.exec(
        "ALTER TABLE share_links ADD COLUMN to_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE",
      );
  }

  close(): void {
    this.db.close();
  }

  // ---------- users ----------

  countUsers(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  }

  users(): User[] {
    return (
      this.db.prepare("SELECT * FROM users ORDER BY username").all() as unknown as UserRow[]
    ).map(user);
  }

  userById(id: number): User | undefined {
    const r = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
    return r ? user(r) : undefined;
  }

  userByName(username: string): (User & { passwordHash: string }) | undefined {
    const r = this.db.prepare("SELECT * FROM users WHERE username = ?").get(username) as
      | UserRow
      | undefined;
    return r ? { ...user(r), passwordHash: r.password_hash } : undefined;
  }

  async createUser(input: {
    username: string;
    displayName?: string;
    password: string;
    isAdmin?: boolean;
    quotaBytes?: number | null;
  }): Promise<User> {
    if (!USERNAME.test(input.username)) {
      throw new StateError("username: 2–32 characters, lower case letters, digits, . _ -");
    }
    if (input.password.length < 8) throw new StateError("password: at least 8 characters");
    if (this.userByName(input.username)) throw new StateError("this username is taken");
    const result = this.db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, is_admin, quota_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.username,
        input.displayName?.trim() || input.username,
        await hashPassword(input.password),
        input.isAdmin ? 1 : 0,
        input.quotaBytes ?? null,
        now(),
      );
    return this.userById(Number(result.lastInsertRowid)) as User;
  }

  async updateUser(
    id: number,
    patch: {
      displayName?: string;
      password?: string;
      isAdmin?: boolean;
      quotaBytes?: number | null;
      disabled?: boolean;
    },
  ): Promise<User> {
    const current = this.userById(id);
    if (!current) throw new StateError("no such user");
    if ((patch.isAdmin === false || patch.disabled === true) && current.isAdmin) {
      if (!this.users().some((u) => u.isAdmin && !u.disabled && u.id !== id)) {
        throw new StateError("the last admin can't lose admin rights");
      }
    }
    if (patch.password !== undefined) {
      if (patch.password.length < 8) throw new StateError("password: at least 8 characters");
      this.db
        .prepare("UPDATE users SET password_hash = ? WHERE id = ?")
        .run(await hashPassword(patch.password), id);
      this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
    }
    if (patch.displayName !== undefined) {
      this.db
        .prepare("UPDATE users SET display_name = ? WHERE id = ?")
        .run(patch.displayName.trim() || current.username, id);
    }
    if (patch.isAdmin !== undefined) {
      this.db.prepare("UPDATE users SET is_admin = ? WHERE id = ?").run(patch.isAdmin ? 1 : 0, id);
    }
    if (patch.quotaBytes !== undefined) {
      this.db.prepare("UPDATE users SET quota_bytes = ? WHERE id = ?").run(patch.quotaBytes, id);
    }
    if (patch.disabled !== undefined) {
      this.db.prepare("UPDATE users SET disabled = ? WHERE id = ?").run(patch.disabled ? 1 : 0, id);
      if (patch.disabled) this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
    }
    return this.userById(id) as User;
  }

  /** Removes the account. Its libraries stay on disk and become shared libraries without owner. */
  deleteUser(id: number): void {
    const current = this.userById(id);
    if (!current) throw new StateError("no such user");
    if (current.isAdmin && !this.users().some((u) => u.isAdmin && !u.disabled && u.id !== id)) {
      throw new StateError("the last admin can't be deleted");
    }
    this.db.prepare("DELETE FROM users WHERE id = ?").run(id);
  }

  // ---------- sessions ----------

  createSession(userId: number, days = 30): string {
    const token = randomBytes(32).toString("base64url");
    this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now());
    const expires = new Date(Date.now() + days * 86_400_000).toISOString();
    this.db
      .prepare(
        "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      )
      .run(sha256(token), userId, now(), expires);
    return token;
  }

  sessionUser(token: string): User | undefined {
    const r = this.db
      .prepare(
        `SELECT users.*, sessions.expires_at FROM sessions JOIN users ON users.id = sessions.user_id
         WHERE token_hash = ?`,
      )
      .get(sha256(token)) as (UserRow & { expires_at: string }) | undefined;
    if (!r || r.disabled === 1 || r.expires_at < now()) return undefined;
    return user(r);
  }

  deleteSession(token: string): void {
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
  }

  // ---------- libraries ----------

  /** How a folder is stored: relative if it is inside the data folder. */
  private stored(path: string): string {
    const rel = relative(this.base, path);
    return rel && !rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(sep) ? rel : path;
  }

  libraries(): Library[] {
    return (
      this.db.prepare("SELECT * FROM libraries ORDER BY app, name").all() as unknown as LibraryRow[]
    ).map((r) => library(r, this.base));
  }

  libraryById(id: number): Library | undefined {
    const r = this.db.prepare("SELECT * FROM libraries WHERE id = ?").get(id) as
      | LibraryRow
      | undefined;
    return r ? library(r, this.base) : undefined;
  }

  createLibrary(input: { app: App; name: string; path: string; ownerId?: number | null }): Library {
    if (!APPS.includes(input.app)) throw new StateError(`app: ${APPS.join(" or ")}`);
    if (!input.name.trim()) throw new StateError("name is missing");
    if (input.ownerId != null && !this.userById(input.ownerId))
      throw new StateError("no such user");
    const path = this.stored(input.path);
    const clash = this.db.prepare("SELECT id FROM libraries WHERE path = ?").get(path);
    if (clash) throw new StateError("another library already uses this folder");
    const result = this.db
      .prepare(
        "INSERT INTO libraries (app, name, path, owner_id, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(input.app, input.name.trim(), path, input.ownerId ?? null, now());
    return this.libraryById(Number(result.lastInsertRowid)) as Library;
  }

  updateLibrary(
    id: number,
    patch: { name?: string; path?: string; ownerId?: number | null },
  ): Library {
    if (!this.libraryById(id)) throw new StateError("no such library");
    if (patch.ownerId != null && !this.userById(patch.ownerId))
      throw new StateError("no such user");
    if (patch.name !== undefined) {
      this.db.prepare("UPDATE libraries SET name = ? WHERE id = ?").run(patch.name.trim(), id);
    }
    if (patch.path !== undefined) {
      const path = this.stored(patch.path);
      const clash = this.db
        .prepare("SELECT id FROM libraries WHERE path = ? AND id != ?")
        .get(path, id);
      if (clash) throw new StateError("another library already uses this folder");
      this.db.prepare("UPDATE libraries SET path = ? WHERE id = ?").run(path, id);
    }
    if (patch.ownerId !== undefined) {
      this.db.prepare("UPDATE libraries SET owner_id = ? WHERE id = ?").run(patch.ownerId, id);
      // The owner has it anyway: not also as a member.
      if (patch.ownerId !== null)
        this.db
          .prepare("DELETE FROM library_members WHERE library_id = ? AND user_id = ?")
          .run(id, patch.ownerId);
    }
    return this.libraryById(id) as Library;
  }

  /** Forgets the library; its files stay on disk. */
  deleteLibrary(id: number): void {
    this.db.prepare("DELETE FROM libraries WHERE id = ?").run(id);
  }

  members(libraryId: number): { userId: number; role: Role }[] {
    return (
      this.db
        .prepare("SELECT user_id, role FROM library_members WHERE library_id = ?")
        .all(libraryId) as { user_id: number; role: string }[]
    ).map((r) => ({ userId: r.user_id, role: r.role as Role }));
  }

  setMember(libraryId: number, userId: number, role: Role | null): void {
    if (!this.libraryById(libraryId)) throw new StateError("no such library");
    if (!this.userById(userId)) throw new StateError("no such user");
    if (role === null) {
      this.db
        .prepare("DELETE FROM library_members WHERE library_id = ? AND user_id = ?")
        .run(libraryId, userId);
      return;
    }
    if (role !== "read" && role !== "write") throw new StateError("role: read or write");
    this.db
      .prepare(
        `INSERT INTO library_members (library_id, user_id, role) VALUES (?, ?, ?)
         ON CONFLICT (library_id, user_id) DO UPDATE SET role = excluded.role`,
      )
      .run(libraryId, userId, role);
  }

  /** The libraries a user may open: their own, and shared ones they are a member of. */
  librariesFor(userId: number): LibraryAccess[] {
    const rows = this.db
      .prepare(
        `SELECT libraries.*, CASE WHEN owner_id = ? THEN 'owner' ELSE library_members.role END AS role
         FROM libraries LEFT JOIN library_members
           ON library_members.library_id = libraries.id AND library_members.user_id = ?
         WHERE owner_id = ? OR library_members.user_id IS NOT NULL
         ORDER BY app, owner_id IS NULL, name`,
      )
      .all(userId, userId, userId) as unknown as (LibraryRow & { role: string })[];
    return rows.map((r) => ({ ...library(r, this.base), role: r.role as LibraryAccess["role"] }));
  }

  // ---------- uploads ----------

  createUpload(
    input: Omit<
      Upload,
      "received" | "ahead" | "createdAt" | "url" | "error" | "paused" | "doneAt" | "expiresAt"
    > & { url?: string },
  ): Upload {
    this.db
      .prepare(
        "INSERT INTO uploads (id, user_id, name, size, received, path, created_at, url) VALUES (?, ?, ?, ?, 0, ?, ?, ?)",
      )
      .run(input.id, input.userId, input.name, input.size, input.path, now(), input.url ?? null);
    return this.upload(input.id) as Upload;
  }

  upload(id: string): Upload | undefined {
    const r = this.db.prepare("SELECT * FROM uploads WHERE id = ?").get(id) as
      | UploadRow
      | undefined;
    return r ? upload(r) : undefined;
  }

  uploadsFor(userId: number): Upload[] {
    return (
      this.db
        .prepare("SELECT * FROM uploads WHERE user_id = ? ORDER BY created_at DESC")
        .all(userId) as unknown as UploadRow[]
    ).map(upload);
  }

  setUploadReceived(id: string, received: number, ahead: [number, number][] = []): void {
    this.db
      .prepare("UPDATE uploads SET received = ?, ahead = ? WHERE id = ?")
      .run(received, ahead.length ? JSON.stringify(ahead) : null, id);
  }

  /** Links: their name and size once known, how far they came, why they stopped. */
  updateUpload(
    id: string,
    patch: Partial<Pick<Upload, "name" | "size" | "received" | "path" | "error" | "paused">>,
  ): void {
    const columns = ["name", "size", "received", "path", "error", "paused"] as const;
    for (const column of columns) {
      const value = patch[column];
      if (value !== undefined)
        this.db
          .prepare(`UPDATE uploads SET ${column} = ? WHERE id = ?`)
          .run(typeof value === "boolean" ? Number(value) : value, id);
    }
  }

  /** Links the server was fetching when it stopped. */
  unfinishedLinks(): Upload[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM uploads WHERE url IS NOT NULL AND error IS NULL AND (paused IS NULL OR paused = 0)",
        )
        .all() as unknown as UploadRow[]
    )
      .map(upload)
      .filter((u) => !uploadComplete(u));
  }

  /** Out of the batch (imported, or set aside), until `expiresAt`; null, null: back in. */
  setUploadDone(id: string, doneAt: string | null, expiresAt: string | null): void {
    this.db
      .prepare("UPDATE uploads SET done_at = ?, expires_at = ? WHERE id = ?")
      .run(doneAt, expiresAt, id);
  }

  /** Uploads whose time is up. */
  expiredUploads(now: Date): Upload[] {
    return (
      this.db
        .prepare("SELECT * FROM uploads WHERE expires_at IS NOT NULL AND expires_at <= ?")
        .all(now.toISOString()) as unknown as UploadRow[]
    ).map(upload);
  }

  deleteUpload(id: string): void {
    this.db.prepare("DELETE FROM uploads WHERE id = ?").run(id);
  }

  // ---------- jobs ----------

  createJob(input: {
    userId: number;
    libraryId: number;
    kind: string;
    inputs: string[];
    options?: Record<string, unknown>;
  }): Job {
    const result = this.db
      .prepare(
        `INSERT INTO jobs (user_id, library_id, kind, inputs, options, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'queued', ?)`,
      )
      .run(
        input.userId,
        input.libraryId,
        input.kind,
        JSON.stringify(input.inputs),
        JSON.stringify(input.options ?? {}),
        now(),
      );
    return this.job(Number(result.lastInsertRowid)) as Job;
  }

  job(id: number): Job | undefined {
    const r = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
    return r ? job(r) : undefined;
  }

  jobs(filter: { userId?: number; status?: JobStatus; limit?: number } = {}): Job[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.userId !== undefined) {
      where.push("user_id = ?");
      params.push(filter.userId);
    }
    if (filter.status) {
      where.push("status = ?");
      params.push(filter.status);
    }
    params.push(filter.limit ?? 50);
    return (
      this.db
        .prepare(
          `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`,
        )
        .all(...params) as unknown as JobRow[]
    ).map(job);
  }

  deleteJob(id: number): void {
    this.db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
  }

  updateJob(
    id: number,
    patch: Partial<
      Pick<
        Job,
        "status" | "progress" | "summary" | "error" | "startedAt" | "finishedAt" | "options"
      >
    >,
  ): void {
    const columns: Record<string, string> = {
      status: "status",
      progress: "progress",
      summary: "summary",
      error: "error",
      startedAt: "started_at",
      finishedAt: "finished_at",
      options: "options",
    };
    for (const [key, value] of Object.entries(patch)) {
      const column = columns[key];
      if (!column) continue;
      const stored =
        value === null || typeof value === "string" ? value : JSON.stringify(value ?? null);
      this.db.prepare(`UPDATE jobs SET ${column} = ? WHERE id = ?`).run(stored, id);
    }
  }

  // ---------- shares: links, and things shared with a user (see shares.ts) ----------

  /** Stores a share by its token's hash; a link's token is shown once (in its address). */
  createShare(input: {
    userId: number;
    libraryId: number;
    kind: ShareKind;
    path: string;
    title: string;
    /** A share with a user has a token nobody gets. */
    token: string;
    role?: Role;
    toUserId?: number;
    passwordHash?: string;
    expiresAt?: string;
  }): Share {
    const r = this.db
      .prepare(
        `INSERT INTO share_links (user_id, library_id, kind, path, title, token_hash, role, to_user_id, password_hash, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.userId,
        input.libraryId,
        input.kind,
        input.path,
        input.title,
        sha256(input.token),
        input.role ?? "read",
        input.toUserId ?? null,
        input.passwordHash ?? null,
        now(),
        input.expiresAt ?? null,
      );
    return this.shareById(Number(r.lastInsertRowid)) as Share;
  }

  shareById(id: number): Share | undefined {
    const r = this.db.prepare("SELECT * FROM share_links WHERE id = ?").get(id) as
      | ShareRow
      | undefined;
    return r ? shareOf(r) : undefined;
  }

  /** What others share with a user (that hasn't run out), newest first. */
  sharesWith(userId: number): Share[] {
    return (
      this.db
        .prepare("SELECT * FROM share_links WHERE to_user_id = ? ORDER BY id DESC")
        .all(userId) as unknown as ShareRow[]
    )
      .map(shareOf)
      .filter((s) => !s.expiresAt || Date.parse(s.expiresAt) > Date.now());
  }

  /** Changes what may be done with something shared; false if the user shares no such thing. */
  setShareRole(userId: number, id: number, role: Role): boolean {
    return (
      this.db
        .prepare("UPDATE share_links SET role = ? WHERE id = ? AND user_id = ?")
        .run(role, id, userId).changes > 0
    );
  }

  /** A file or folder was renamed or moved: what is shared of it goes along. */
  moveShares(libraryId: number, from: string, to: string): void {
    const rows = this.db
      .prepare("SELECT id, path FROM share_links WHERE library_id = ? AND kind = 'files'")
      .all(libraryId) as { id: number; path: string }[];
    for (const r of rows)
      if (r.path === from || r.path.startsWith(`${from}/`))
        this.db
          .prepare("UPDATE share_links SET path = ? WHERE id = ?")
          .run(to + r.path.slice(from.length), r.id);
  }

  /** What is shared of a Files library, by anyone. */
  sharesOf(libraryId: number): Share[] {
    return (
      this.db
        .prepare("SELECT * FROM share_links WHERE library_id = ? AND kind = 'files'")
        .all(libraryId) as unknown as ShareRow[]
    ).map(shareOf);
  }

  /** What a user shares, newest first. */
  shares(userId: number): Share[] {
    return (
      this.db
        .prepare("SELECT * FROM share_links WHERE user_id = ? ORDER BY id DESC")
        .all(userId) as unknown as ShareRow[]
    ).map(shareOf);
  }

  /** The link a token opens, if it is there and hasn't run out. */
  shareByToken(token: string): Share | undefined {
    const r = this.db
      .prepare("SELECT * FROM share_links WHERE token_hash = ? AND to_user_id IS NULL")
      .get(sha256(token)) as ShareRow | undefined;
    if (!r) return undefined;
    if (r.expires_at && Date.parse(r.expires_at) <= Date.now()) return undefined;
    return shareOf(r);
  }

  /** Counts one opening of a link. */
  noteShareView(id: number): void {
    this.db.prepare("UPDATE share_links SET views = views + 1 WHERE id = ?").run(id);
  }

  /** Ends a share of the user's; false if there is no such one. */
  deleteShare(userId: number, id: number): boolean {
    return (
      this.db.prepare("DELETE FROM share_links WHERE id = ? AND user_id = ?").run(id, userId)
        .changes > 0
    );
  }

  // ---------- app passwords (WebDAV and other apps that keep a password on the device) ----------

  /**
   * Stores an app password by its hash; the password itself is shown once and never kept. With
   * `idleDays`, it ends that many days after it was last used (or made).
   */
  createAppPassword(
    userId: number,
    name: string,
    password: string,
    idleDays: number | null = null,
  ): AppPassword {
    const result = this.db
      .prepare(
        "INSERT INTO app_passwords (user_id, name, hash, created_at, idle_days) VALUES (?, ?, ?, ?, ?)",
      )
      .run(userId, name, sha256(password), now(), idleDays);
    return this.appPasswords(userId).find(
      (p) => p.id === Number(result.lastInsertRowid),
    ) as AppPassword;
  }

  appPasswords(userId: number): AppPassword[] {
    return (
      this.db
        .prepare(
          "SELECT id, name, created_at, last_used_at, idle_days FROM app_passwords WHERE user_id = ? ORDER BY id",
        )
        .all(userId) as unknown as AppPasswordRow[]
    ).map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
      expiresAt: expiresAt(r),
    }));
  }

  /** Revokes one of the user's app passwords; false if there is no such one. */
  deleteAppPassword(userId: number, id: number): boolean {
    return (
      this.db.prepare("DELETE FROM app_passwords WHERE id = ? AND user_id = ?").run(id, userId)
        .changes > 0
    );
  }

  /** The user an app password belongs to (not a disabled one), noting when it was last used. */
  appPasswordUser(username: string, password: string): User | undefined {
    const r = this.db
      .prepare(
        `SELECT users.*, app_passwords.id AS password_id, app_passwords.last_used_at,
           app_passwords.created_at AS password_created_at, app_passwords.idle_days
         FROM app_passwords JOIN users ON users.id = app_passwords.user_id
         WHERE app_passwords.hash = ? AND users.username = ?`,
      )
      .get(sha256(password), username) as
      | (UserRow & {
          password_id: number;
          last_used_at: string | null;
          password_created_at: string;
          idle_days: number | null;
        })
      | undefined;
    if (!r || r.disabled === 1) return undefined;
    const ends = expiresAt({ ...r, created_at: r.password_created_at });
    if (ends && Date.parse(ends) <= Date.now()) return undefined;
    // Written at most once a minute: a backup sends many requests.
    const at = now();
    if (!r.last_used_at || Date.parse(at) - Date.parse(r.last_used_at) > 60_000)
      this.db
        .prepare("UPDATE app_passwords SET last_used_at = ? WHERE id = ?")
        .run(at, r.password_id);
    return user(r);
  }

  // ---------- secrets (encrypted by the caller, see secrets.ts) ----------

  secret(scope: string): string | undefined {
    const r = this.db.prepare("SELECT value FROM secrets WHERE scope = ?").get(scope) as
      | { value: string }
      | undefined;
    return r?.value;
  }

  setSecret(scope: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO secrets (scope, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (scope) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      )
      .run(scope, value, now());
  }

  deleteSecret(scope: string): void {
    this.db.prepare("DELETE FROM secrets WHERE scope = ?").run(scope);
  }

  // ---------- settings ----------

  setting<T>(key: string, fallback: T): T {
    const r = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return r ? (JSON.parse(r.value) as T) : fallback;
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .prepare(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .run(key, JSON.stringify(value));
  }
}

export class StateError extends Error {}
