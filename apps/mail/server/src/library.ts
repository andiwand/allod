// The Mail archive on disk: one folder per account, in it one Maildir per mail folder, the
// messages as they came (raw RFC 822, never changed). The index in .allod/ is rebuilt from the
// files. See spec/mail.md.
//
// An archive that encrypts (see "Encryption" in spec/mail.md) keeps its messages as age files,
// and its index on disk knows only when each came, its flags, folder and size. What they say is
// in encrypted summaries (.allod/sealed/); while the server holds a key that opens them, a full
// index is made from them in memory (a MailView), and dropped when the key is forgotten.

import { createHash, randomBytes } from "node:crypto";
import {
  appendFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { decryptBytes, encryptBytes, recipientOf } from "@allod/seal";
import { readRecipients, writeAtomic } from "@allod/seal/node";
import { parse as parseToml, stringify } from "smol-toml";
import {
  deliver,
  folderLabel,
  isMaildir,
  listMessages,
  parseName,
  removeMessage,
  setFlags as renameFlags,
  safeFolderName,
  sortFlags,
} from "./maildir.ts";
import {
  type AttachmentInfo,
  attachmentBytes,
  attachmentsOf,
  fingerprint,
  fromEmail,
  looksLikeMail,
  type Parsed,
  type Person,
  parse,
  parseMessage,
  snippetOf,
} from "./parse.ts";
import { parseSearch } from "./search.ts";
import { threads } from "./threads.ts";

export const CONFIG_FILE = "allod.toml";
export const ACCOUNT_FILE = "account.toml";
/** Labels (Gmail's) by message, one JSON object per line; the last line for a message counts. */
export const LABELS_FILE = "labels.jsonl";
/** Fingerprints of deleted mail, one JSON object per line. Part of the data. */
export const DELETED_FILE = "deleted.jsonl";
const CACHE_DIR = ".allod";
const INDEX_VERSION = 2;

/** Fingerprints of encrypted messages, per account (so the same mail isn't stored twice). */
export const SEALED_FILE = "sealed.jsonl";
/** Encrypted summaries of encrypted messages: what the index needs of each (a cache). */
const SEALED_DIR = "sealed";
/** How an age file begins. */
const AGE_MAGIC = Buffer.from("age-encryption.org/v1\n");
/** Of a message's text, this much is kept for search in an encrypted summary. */
const SEALED_TEXT = 16 * 1024;

/** What the index needs of an encrypted message, kept encrypted (`.allod/sealed/*.age`). */
interface SealedSummary {
  /** The message's unique name. */
  u: string;
  account: string;
  fingerprint: string;
  p: Omit<Parsed, "html">;
}

/**
 * The archive opened with a key the server holds: the full index, in memory. Reading through it
 * shows what encrypted messages say; it is made for one key and checked for every other.
 */
export interface MailView {
  readonly identity: string;
}
interface OpenView {
  db: DatabaseSync;
  /** Hashes of identities known to open it. */
  allowed: Set<string>;
  stale: boolean;
}

export const isSealedBytes = (bytes: Uint8Array) =>
  bytes.length >= AGE_MAGIC.length &&
  Buffer.from(bytes.subarray(0, AGE_MAGIC.length)).equals(AGE_MAGIC);

export interface ImapSettings {
  host: string;
  port: number;
  /** TLS from the start (993); false is STARTTLS where the server offers it. */
  tls: boolean;
  user: string;
  /** Minutes between syncs; 0 for only by hand. */
  every: number;
  /** Gmail: All Mail once, labels as labels. Found out at the first sync. */
  gmail?: boolean;
}

export interface AccountConfig {
  /** The account's folder, also its name: "anna@example.org". */
  name: string;
  /** The address of the account, if known. */
  address?: string;
  /** Where its mail comes from: an IMAP server, imports only, or a folder put there by hand. */
  source: "imap" | "import" | "folder";
  imap?: ImapSettings;
  /** Imports so far: what, from which file, when. */
  imports?: { kind: string; file: string; at: string; added: number }[];
}

export interface MessageSummary {
  /** Stable within the archive: the Maildir file name's unique part. */
  uid: string;
  account: string;
  folder: string;
  from: Person | null;
  to: Person[];
  subject: string;
  date: string | null;
  size: number;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  attachments: number;
  snippet: string;
  labels: string[];
  thread: string;
  /** Messages in its thread (with this one). */
  threadSize?: number;
  /** Kept encrypted; without the key, only when it came, its folder and flags are known. */
  encrypted?: true;
  /** Encrypted, and not opened here (no key): who and what aren't known. */
  locked?: true;
}

export interface MessageDetail extends MessageSummary {
  messageId: string | null;
  cc: Person[];
  replyTo: Person[];
  text: string;
  hasHtml: boolean;
  /** The HTML loads images or styles from elsewhere (blocked until the user asks). */
  remoteContent: boolean;
  attachmentList: AttachmentInfo[];
  /** The file, relative to the archive. */
  path: string;
}

export interface FolderInfo {
  account: string;
  /** Below the account, "/" between levels: "INBOX", "Archive/2019". */
  path: string;
  /** Its name for people: the last level, without what made it safe. */
  name: string;
  depth: number;
  /** Only holds other folders: no Maildir of its own. */
  holder?: boolean;
  total: number;
  unread: number;
}

export interface AddResult {
  /** "gone": the account was removed (asked for with `existing`). */
  status: "added" | "duplicate" | "deleted" | "damaged" | "gone";
  uid?: string;
}

export interface ListQuery {
  account?: string;
  folder?: string;
  label?: string;
  unread?: boolean;
  flagged?: boolean;
  attachments?: boolean;
  /** The last message the client has: "dateMs:uid". */
  after?: { dateMs: number; uid: string };
  limit?: number;
}

interface Row {
  id: number;
  uid: string;
  path: string;
  account: string;
  folder: string;
  size: number;
  mtime: number;
  flags: string;
  fingerprint: string;
  message_id: string | null;
  in_reply_to: string | null;
  refs: string | null;
  from_name: string | null;
  from_addr: string | null;
  recipients: string;
  subject: string;
  date_ms: number | null;
  snippet: string;
  attachments: number;
  labels: string;
  thread: string;
  sealed: number;
  thread_size?: number;
}

function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** An account's folder name from its address or a name: readable, safe. */
export function accountFolder(name: string): string {
  return safeFolderName(name.trim().toLowerCase() || "mail");
}

const toPosix = (p: string) => p.split(sep).join("/");

export class MailLibrary {
  readonly root: string;
  private readonly db: DatabaseSync;
  /** Deleted mail, by account and fingerprint ("account\0fingerprint"). */
  private readonly deleted = new Set<string>();
  private writes: Promise<unknown> = Promise.resolve();
  /** The full index in memory, while a key that opens it is held. */
  private view: OpenView | undefined;
  /** Summaries of encrypted messages not written yet (written together, on settle). */
  private pending: SealedSummary[] = [];
  /** Whether what comes in is encrypted (`[encryption] everything` in allod.toml). */
  encrypts = false;

  private constructor(root: string, db: DatabaseSync) {
    this.root = root;
    this.db = db;
  }

  /** Opens (and if needed creates) the archive at `root`, and brings the index up to date. */
  static async open(root: string, options: { refresh?: boolean } = {}): Promise<MailLibrary> {
    await mkdir(join(root, CACHE_DIR), { recursive: true });
    const config = join(root, CONFIG_FILE);
    await writeFile(
      config,
      `# Allod Mail archive. See spec/mail.md.\n\n${stringify({ layout: { default_timezone: systemTimezone() } })}\n`,
      { flag: "wx" },
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const db = new DatabaseSync(join(root, CACHE_DIR, "index.sqlite"), { allowExtension: false });
    const library = new MailLibrary(root, db);
    library.schema(db);
    await library.readEncryption();
    await library.loadDeleted();
    if (options.refresh !== false) await library.refresh();
    return library;
  }

  close(): void {
    this.lock();
    this.db.close();
  }

  private schema(db: DatabaseSync, memory = false): void {
    // What is deleted is overwritten (an encrypted message's text must not stay in free pages).
    db.exec(
      memory
        ? "PRAGMA secure_delete = ON;"
        : "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON;",
    );
    const version = (db.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version;
    if (version !== INDEX_VERSION) {
      db.exec(
        "DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS attachments; DROP TABLE IF EXISTS fts;",
      );
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY,
        uid TEXT NOT NULL UNIQUE,
        path TEXT NOT NULL UNIQUE,
        account TEXT NOT NULL,
        folder TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        flags TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        message_id TEXT,
        in_reply_to TEXT,
        refs TEXT,
        from_name TEXT,
        from_addr TEXT,
        recipients TEXT NOT NULL,
        subject TEXT NOT NULL,
        date_ms INTEGER,
        snippet TEXT NOT NULL,
        attachments INTEGER NOT NULL,
        labels TEXT NOT NULL DEFAULT '[]',
        thread TEXT NOT NULL,
        sealed INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS messages_date ON messages (date_ms DESC, uid);
      CREATE INDEX IF NOT EXISTS messages_folder ON messages (account, folder, date_ms DESC);
      CREATE INDEX IF NOT EXISTS messages_fingerprint ON messages (account, fingerprint);
      CREATE INDEX IF NOT EXISTS messages_thread ON messages (thread);
      CREATE TABLE IF NOT EXISTS attachments (
        message INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        part INTEGER NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        size INTEGER NOT NULL,
        inline INTEGER NOT NULL,
        PRIMARY KEY (message, part)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
        subject, sender, recipients, body, tokenize = 'unicode61 remove_diacritics 2'
      );
      PRAGMA foreign_keys = ON;
      PRAGMA user_version = ${INDEX_VERSION};
    `);
  }

  /** Changes run one at a time: a sync and an import must not deliver the same message twice. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writes.then(work, work);
    this.writes = run.catch(() => {});
    return run;
  }

  // ---------- accounts ----------

  async accounts(): Promise<AccountConfig[]> {
    const out: AccountConfig[] = [];
    const entries = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const account = await this.account(e.name);
      if (account) out.push(account);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** An account by its folder; a folder of Maildirs without account.toml is one too. */
  async account(name: string): Promise<AccountConfig | undefined> {
    let dir: string;
    try {
      dir = this.accountDir(name);
    } catch {
      return undefined; // Not a name an account can have: none by that name.
    }
    let text: string;
    try {
      text = await readFile(join(dir, ACCOUNT_FILE), "utf8");
    } catch {
      if (!(await stat(dir).catch(() => undefined))?.isDirectory()) return undefined;
      const folders = await this.maildirs(name);
      return folders.length > 0 ? { name, source: "folder" } : undefined;
    }
    const raw = parseToml(text) as Record<string, unknown>;
    const config: AccountConfig = {
      name,
      source: raw.source === "imap" || raw.source === "import" ? raw.source : "folder",
    };
    if (typeof raw.address === "string") config.address = raw.address;
    const imap = raw.imap as Record<string, unknown> | undefined;
    if (imap && typeof imap.host === "string") {
      config.imap = {
        host: imap.host,
        port: Number(imap.port) || 993,
        tls: imap.tls !== false,
        user: String(imap.user ?? ""),
        every: Number.isFinite(Number(imap.every_minutes)) ? Number(imap.every_minutes) : 15,
      };
      if (typeof imap.gmail === "boolean") config.imap.gmail = imap.gmail;
    }
    if (Array.isArray(raw.imports)) {
      config.imports = (raw.imports as Record<string, unknown>[]).map((i) => ({
        kind: String(i.kind ?? ""),
        file: String(i.file ?? ""),
        at: String(i.at ?? ""),
        added: Number(i.added ?? 0),
      }));
    }
    return config;
  }

  /** Writes account.toml (never with a password: those stay with the server). */
  async saveAccount(config: AccountConfig): Promise<void> {
    const dir = this.accountDir(config.name);
    await mkdir(dir, { recursive: true });
    const out: Record<string, unknown> = { source: config.source };
    if (config.address) out.address = config.address;
    if (config.imap) {
      out.imap = {
        host: config.imap.host,
        port: config.imap.port,
        tls: config.imap.tls,
        user: config.imap.user,
        every_minutes: config.imap.every,
        ...(config.imap.gmail === undefined ? {} : { gmail: config.imap.gmail }),
      };
    }
    if (config.imports?.length) out.imports = config.imports;
    await atomicWrite(
      join(dir, ACCOUNT_FILE),
      `# A mail account in the Allod Mail archive. See spec/mail.md.\n# No password here: the server keeps it, encrypted, in its own configuration.\n\n${stringify(out)}\n`,
    );
  }

  /** Notes an import in the account's account.toml, creating the account if needed. */
  async noteImport(account: string, entry: { kind: string; file: string; added: number }) {
    const config: AccountConfig = (await this.account(account)) ?? {
      name: account,
      source: "import",
    };
    if (config.source === "folder") config.source = "import";
    if (!config.address && /^[^@\s]+@[^@\s]+\.[a-z]+$/i.test(account)) config.address = account;
    config.imports = [...(config.imports ?? []), { ...entry, at: new Date().toISOString() }];
    await this.saveAccount(config);
  }

  /** Forgets an account; with `mail`, its mail goes too (else the folder stays, as an archive). */
  removeAccount(name: string, options: { mail?: boolean } = {}): Promise<void> {
    return this.exclusive(async () => {
      const dir = this.accountDir(name);
      if (options.mail) {
        await rm(dir, { recursive: true, force: true });
        this.db
          .prepare("DELETE FROM fts WHERE rowid IN (SELECT id FROM messages WHERE account = ?)")
          .run(name);
        this.db.prepare("DELETE FROM messages WHERE account = ?").run(name);
      } else {
        const config = await this.account(name);
        if (config && config.source === "imap") {
          delete config.imap;
          config.source = "folder";
          await this.saveAccount(config);
        }
      }
      await rm(this.statePath("imap", name), { force: true });
      await rm(this.statePath("imap", name).replace(/\.json$/, ""), {
        recursive: true,
        force: true,
      });
    });
  }

  accountDir(name: string): string {
    if (!name || name.startsWith(".") || /[/\\\0]/.test(name) || name === "..")
      throw new Error(`not an account: ${name}`);
    return join(this.root, name);
  }

  /** Where a source keeps its state for an account (UIDs seen, …): a cache in .allod/. */
  statePath(source: string, account: string): string {
    return join(this.root, CACHE_DIR, "sources", source, `${account}.json`);
  }

  // ---------- folders ----------

  /** The Maildirs below an account's folder ("INBOX", "Archive/2019"). */
  async maildirs(account: string): Promise<string[]> {
    const base = this.accountDir(account);
    const out: string[] = [];
    const walk = async (dir: string, depth: number) => {
      if (depth > 12) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      if (dir !== base && (await isMaildir(dir))) out.push(toPosix(relative(base, dir)));
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith(".")) continue;
        if (dir !== base && ["cur", "new", "tmp"].includes(e.name)) continue;
        await walk(join(dir, e.name), depth + 1);
      }
    };
    await walk(base, 0);
    return out.sort(folderOrder);
  }

  /** The folders of every account, with how many messages they hold and how many are unread. */
  async folders(): Promise<FolderInfo[]> {
    const counts = new Map<string, { total: number; unread: number }>();
    for (const r of this.db
      .prepare(
        "SELECT account, folder, COUNT(*) AS total, SUM(instr(flags, 'S') = 0) AS unread FROM messages GROUP BY account, folder",
      )
      .all() as { account: string; folder: string; total: number; unread: number }[])
      counts.set(`${r.account}\0${r.folder}`, { total: r.total, unread: r.unread });
    const out: FolderInfo[] = [];
    for (const account of await this.accounts()) {
      const paths = await this.maildirs(account.name);
      const seen = new Set<string>();
      for (const path of paths) {
        const parts = path.split("/");
        // A folder that only holds folders ("Archive" of "Archive/2019") is shown as their parent.
        for (let i = 1; i <= parts.length; i++) {
          const p = parts.slice(0, i).join("/");
          if (seen.has(p)) continue;
          seen.add(p);
          const isMaildir = i === parts.length || paths.includes(p);
          const c = counts.get(`${account.name}\0${p}`) ?? { total: 0, unread: 0 };
          out.push({
            account: account.name,
            path: p,
            name: folderLabel(parts[i - 1] as string),
            depth: i - 1,
            ...c,
            ...(isMaildir ? {} : { holder: true }),
          });
        }
      }
    }
    return out;
  }

  /** Labels in use, with counts (Gmail's, kept beside the folders). */
  labels(): { account: string; label: string; total: number; unread: number }[] {
    return this.db
      .prepare(
        `SELECT account, value AS label, COUNT(*) AS total, SUM(instr(flags, 'S') = 0) AS unread
         FROM messages, json_each(messages.labels) GROUP BY account, value ORDER BY account, value`,
      )
      .all() as { account: string; label: string; total: number; unread: number }[];
  }

  /** The Maildir of a folder, checked: no way out of the account. */
  folderDir(account: string, folder: string): string {
    const parts = folder.split("/");
    if (
      parts.some((p) => !p || p === "." || p === ".." || p.startsWith(".") || /[\\\0]/.test(p)) ||
      ["cur", "new", "tmp"].includes(parts.at(-1) as string)
    )
      throw new Error(`not a folder: ${folder}`);
    return join(this.accountDir(account), ...parts);
  }

  // ---------- adding mail ----------

  /** True if the archive has this message in the account already, or it was deleted. */
  has(account: string, print: string): "duplicate" | "deleted" | undefined {
    // Deleted in this account: another account that got the same message keeps its copy.
    if (this.deleted.has(`${account}\0${print}`) || this.deleted.has(print)) return "deleted";
    const row = this.db
      .prepare("SELECT 1 FROM messages WHERE account = ? AND fingerprint = ? LIMIT 1")
      .get(account, print);
    return row ? "duplicate" : undefined;
  }

  /** A message of the account with this Message-ID, if there is one (to skip a download). */
  byMessageId(account: string, messageId: string): string | undefined {
    const row = this.db
      .prepare("SELECT uid FROM messages WHERE account = ? AND message_id = ? LIMIT 1")
      .get(account, messageId) as { uid: string } | undefined;
    return row?.uid;
  }

  /** True if a message with this unique name is in the archive. */
  exists(uid: string): boolean {
    return !!this.row(uid);
  }

  /**
   * Adds a message to a folder of an account: once (the same message from another source, or
   * another folder, is not stored again), and never one that was deleted.
   */
  add(
    account: string,
    folder: string,
    bytes: Uint8Array,
    options: {
      flags?: string;
      received?: Date;
      labels?: string[];
      /** Only into an account that is there (a sync, while the account may be removed). */
      existing?: boolean;
    } = {},
  ): Promise<AddResult> {
    return this.exclusive(async () => {
      if (
        options.existing &&
        !(await stat(join(this.accountDir(account), ACCOUNT_FILE)).catch(() => undefined))
      )
        return { status: "gone" };
      if (!looksLikeMail(bytes)) return { status: "damaged" };
      const print = fingerprint(bytes);
      const known = this.has(account, print);
      if (known) {
        if (known === "duplicate" && options.labels?.length) {
          const row = this.db
            .prepare("SELECT uid, labels FROM messages WHERE account = ? AND fingerprint = ?")
            .get(account, print) as { uid: string; labels: string } | undefined;
          if (row) {
            const merged = [
              ...new Set([...(JSON.parse(row.labels) as string[]), ...options.labels]),
            ];
            if (merged.length !== (JSON.parse(row.labels) as string[]).length)
              await this.writeLabels(account, row.uid, merged);
          }
        }
        return { status: known };
      }
      const dir = this.folderDir(account, folder);
      // Encrypted as it comes in: only the age file is written.
      const recipients = this.encrypts ? await this.recipients() : [];
      if (this.encrypts && !recipients.length)
        throw new MailError("this archive encrypts, but nobody to encrypt for is set up");
      const stored = this.encrypts ? await encryptBytes(recipients, bytes) : bytes;
      const { unique, name } = await deliver(dir, stored, {
        flags: options.flags ?? "",
        ...(options.received ? { received: options.received } : {}),
      });
      if (this.encrypts)
        await appendFile(
          join(this.accountDir(account), SEALED_FILE),
          `${JSON.stringify({ message: unique, fingerprint: print })}\n`,
        );
      if (options.labels?.length) await this.appendLabels(account, unique, options.labels);
      await this.indexFile(account, folder, `cur/${name}`, unique, bytes, options.labels ?? [], {
        sealed: this.encrypts,
        size: stored.length,
      });
      return { status: "added", uid: unique };
    });
  }

  private async appendLabels(account: string, unique: string, labels: string[]): Promise<void> {
    await appendFile(
      join(this.accountDir(account), LABELS_FILE),
      `${JSON.stringify({ message: unique, labels })}\n`,
    );
  }

  /** Sets a message's labels (written to labels.jsonl, the last line counts). */
  private async writeLabels(account: string, uid: string, labels: string[]): Promise<void> {
    await this.appendLabels(account, uid, labels);
    for (const db of this.dbs())
      db.prepare("UPDATE messages SET labels = ? WHERE uid = ?").run(JSON.stringify(labels), uid);
  }

  setLabels(uid: string, labels: string[]): Promise<void> {
    return this.exclusive(async () => {
      const row = this.row(uid);
      if (!row) throw new MailError("no such message");
      await this.writeLabels(row.account, row.uid, labels);
    });
  }

  private async readLabels(account: string): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    const text = await readFile(join(this.accountDir(account), LABELS_FILE), "utf8").catch(
      () => "",
    );
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as { message?: string; labels?: unknown };
        if (e.message && Array.isArray(e.labels)) map.set(e.message, e.labels.map(String));
      } catch {}
    }
    return map;
  }

  // ---------- the index ----------

  /**
   * Indexes a message. An encrypted one (`sealed`) gets an outline on disk (when it came, its
   * flags, folder and size) and its summary goes encrypted to .allod/sealed/; the full row goes
   * only to the index in memory, if one is open.
   */
  private async indexFile(
    account: string,
    folder: string,
    file: string,
    uid: string,
    bytes: Uint8Array,
    labels: string[],
    options: { mtime?: number; sealed?: boolean; size?: number } = {},
  ): Promise<void> {
    const parsed = await parse(bytes);
    const path = `${account}/${folder}/${file}`;
    const fileTime = options.mtime ?? (await stat(join(this.root, path))).mtimeMs;
    const base = {
      uid,
      path,
      account,
      folder,
      size: options.size ?? bytes.length,
      mtime: Math.round(fileTime),
      flags: parseName(file.split("/")[1] as string).flags,
      fingerprint: fingerprint(bytes),
      labels,
    };
    if (!options.sealed) {
      for (const db of this.dbs()) this.insertRow(db, base, parsed);
      return;
    }
    this.insertRow(this.db, { ...base, sealed: true });
    if (this.view) this.insertRow(this.view.db, { ...base, sealed: true }, parsed);
    this.pending.push(summaryOf(uniqueOf(path), account, base.fingerprint, parsed));
    if (this.pending.length >= 500) await this.flushSealed();
  }

  /** One message's rows; without `parsed`, an outline (an encrypted message, not opened). */
  private insertRow(
    db: DatabaseSync,
    m: {
      uid: string;
      path: string;
      account: string;
      folder: string;
      size: number;
      mtime: number;
      flags: string;
      fingerprint: string;
      labels: string[];
      sealed?: boolean;
    },
    parsed?: Omit<Parsed, "html">,
  ): void {
    const dateMs = parsed?.dateMs ?? m.mtime;
    const recipients = parsed ? [...parsed.to, ...parsed.cc] : [];
    const files = parsed ? parsed.attachments.filter((a) => !a.inline).length : 0;
    // A quick thread until the next full pass: the parent's, if it is here.
    let thread = parsed?.messageId ? `m:${parsed.messageId}` : `u:${m.uid}`;
    const links = parsed
      ? [...parsed.references, ...(parsed.inReplyTo ? [parsed.inReplyTo] : [])]
      : [];
    for (const link of links) {
      const t = db.prepare("SELECT thread FROM messages WHERE message_id = ? LIMIT 1").get(link) as
        | { thread: string }
        | undefined;
      if (t) {
        thread = t.thread;
        break;
      }
    }
    if (parsed && thread === `m:${parsed.messageId}` && links[0]) thread = `m:${links[0]}`;
    const result = db
      .prepare(
        `INSERT INTO messages (uid, path, account, folder, size, mtime, flags, fingerprint, message_id,
          in_reply_to, refs, from_name, from_addr, recipients, subject, date_ms, snippet, attachments, labels, thread, sealed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.uid,
        m.path,
        m.account,
        m.folder,
        m.size,
        m.mtime,
        m.flags,
        m.fingerprint,
        parsed?.messageId ?? null,
        parsed?.inReplyTo ?? null,
        parsed?.references.length ? parsed.references.join(" ") : null,
        parsed?.from?.name ?? null,
        parsed?.from?.address ?? null,
        JSON.stringify(recipients),
        parsed?.subject ?? "",
        dateMs,
        parsed ? snippetOf(parsed.text) : "",
        files,
        JSON.stringify(m.labels),
        thread,
        m.sealed ? 1 : 0,
      );
    if (!parsed) return;
    const id = Number(result.lastInsertRowid);
    const insert = db.prepare(
      "INSERT INTO attachments (message, part, name, type, size, inline) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const a of parsed.attachments)
      insert.run(id, a.part, a.name, a.type, a.size, a.inline ? 1 : 0);
    db.prepare(
      "INSERT INTO fts (rowid, subject, sender, recipients, body) VALUES (?, ?, ?, ?, ?)",
    ).run(
      id,
      parsed.subject,
      parsed.from ? `${parsed.from.name} ${parsed.from.address}` : "",
      recipients.map((p) => `${p.name} ${p.address}`).join(" "),
      [
        parsed.text,
        ...parsed.attachments.filter((a) => !a.inline).map((a) => a.name),
        parsed.attachmentText,
      ].join("\n"),
    );
  }

  /** The index on disk, and the one in memory if it is open: changes go to both. */
  private dbs(): DatabaseSync[] {
    return this.view ? [this.db, this.view.db] : [this.db];
  }

  // ---------- encryption ----------

  private async readEncryption(): Promise<void> {
    const raw = parseToml(await readFile(join(this.root, CONFIG_FILE), "utf8").catch(() => "")) as {
      encryption?: { everything?: unknown };
    };
    this.encrypts = raw.encryption?.everything === true;
  }

  /** Turns "encrypt what comes in" on or off (`[encryption] everything` in allod.toml). */
  async setEncryption(on: boolean): Promise<void> {
    const path = join(this.root, CONFIG_FILE);
    const raw = parseToml(await readFile(path, "utf8").catch(() => "")) as Record<string, unknown>;
    const section =
      typeof raw.encryption === "object" && raw.encryption !== null
        ? (raw.encryption as Record<string, unknown>)
        : {};
    section.everything = on;
    raw.encryption = section;
    await writeAtomic(path, `# Allod Mail archive. See spec/mail.md.\n\n${stringify(raw)}\n`);
    this.encrypts = on;
  }

  /** Who the archive's messages are encrypted for. */
  async recipients(): Promise<string[]> {
    return (await readRecipients(this.root)).map((r) => r.recipient);
  }

  /** Whether any message is encrypted (cheap: for every request). */
  hasSealed(): boolean {
    return !!this.db.prepare("SELECT 1 FROM messages WHERE sealed = 1 LIMIT 1").get();
  }

  /** How many messages are encrypted, and how many not. */
  sealedCount(): { encrypted: number; plain: number } {
    const r = this.db
      .prepare("SELECT SUM(sealed = 1) AS e, SUM(sealed = 0) AS p FROM messages")
      .get() as { e: number | null; p: number | null };
    return { encrypted: r.e ?? 0, plain: r.p ?? 0 };
  }

  /** Writes the summaries of encrypted messages that came in, as one encrypted file. */
  private async flushSealed(): Promise<void> {
    if (!this.pending.length) return;
    const lines = this.pending;
    this.pending = [];
    const recipients = await this.recipients();
    if (!recipients.length) return;
    const dir = join(this.root, CACHE_DIR, SEALED_DIR);
    await mkdir(dir, { recursive: true });
    const text = `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
    await writeAtomic(
      join(dir, `${Date.now()}-${randomBytes(4).toString("hex")}.age`),
      await encryptBytes(recipients, text),
    );
  }

  /**
   * The archive opened with a key: the full index in memory, made from the encrypted summaries
   * (a message without one is read itself). Undefined if the key doesn't open the archive.
   */
  async unlock(identity: string): Promise<MailView | undefined> {
    const who = createHash("sha256").update(identity).digest("hex");
    if (this.view?.allowed.has(who) && !this.view.stale) return { identity };
    if (!this.encrypts && !this.hasSealed()) return undefined;
    const recipients = await this.recipients();
    if (!recipients.length) return undefined;
    const mine = await recipientOf(identity).catch(() => undefined);
    if (!mine || !recipients.includes(mine)) return undefined;
    if (this.view && !this.view.stale) {
      this.view.allowed.add(who);
      return { identity };
    }
    await this.exclusive(async () => {
      await this.flushSealed();
      this.view?.db.close();
      this.view = undefined;
      this.view = { db: await this.openIndex(identity), allowed: new Set([who]), stale: false };
    });
    return { identity };
  }

  /** Forgets what was opened: the index in memory goes (when a key is forgotten). */
  lock(): void {
    this.view?.db.close();
    this.view = undefined;
  }

  /** Makes the full index in memory: the one on disk, with what the encrypted ones say. */
  private async openIndex(identity: string): Promise<DatabaseSync> {
    const mem = new DatabaseSync(":memory:", { allowExtension: false });
    this.schema(mem, true);
    this.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    mem.prepare("ATTACH DATABASE ? AS disk").run(join(this.root, CACHE_DIR, "index.sqlite"));
    mem.exec(`
      INSERT INTO messages SELECT * FROM disk.messages;
      INSERT INTO attachments SELECT * FROM disk.attachments;
      INSERT INTO fts (rowid, subject, sender, recipients, body)
        SELECT rowid, subject, sender, recipients, body FROM disk.fts;
      DETACH DATABASE disk;
    `);
    // The summaries, by message.
    const dir = join(this.root, CACHE_DIR, SEALED_DIR);
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) =>
      f.endsWith(".age"),
    );
    const summaries = new Map<string, SealedSummary>();
    for (const f of files) {
      let text: string;
      try {
        text = new TextDecoder().decode(await decryptBytes(identity, await readFile(join(dir, f))));
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          const l = JSON.parse(line) as SealedSummary;
          if (l.u && l.p) summaries.set(l.u, l);
        } catch {}
      }
    }
    const outlines = mem
      .prepare("SELECT * FROM messages WHERE sealed = 1")
      .all() as unknown as Row[];
    const kept: SealedSummary[] = [];
    let fresh = 0;
    const del = mem.prepare("DELETE FROM messages WHERE id = ?");
    for (const row of outlines) {
      const unique = uniqueOf(row.path);
      let sum = summaries.get(unique);
      if (!sum) {
        // No summary (it was cut short, or the cache is new): the message is read itself.
        try {
          const plain = await decryptBytes(identity, await readFile(join(this.root, row.path)));
          sum = summaryOf(unique, row.account, row.fingerprint, await parse(plain));
          fresh++;
        } catch {
          continue;
        }
      }
      kept.push(sum);
      del.run(row.id);
      this.insertRow(
        mem,
        { ...row, labels: JSON.parse(row.labels) as string[], sealed: true },
        sum.p,
      );
    }
    this.rethreadIn(mem);
    // Many small files (or summaries made just now): written again as one.
    if (fresh || files.length > 1) {
      const recipients = await this.recipients();
      if (recipients.length) {
        await mkdir(dir, { recursive: true });
        const one = `${Date.now()}-${randomBytes(4).toString("hex")}.age`;
        await writeAtomic(
          join(dir, one),
          await encryptBytes(recipients, `${kept.map((l) => JSON.stringify(l)).join("\n")}\n`),
        );
        for (const f of files) await rm(join(dir, f), { force: true });
      }
    }
    return mem;
  }

  /**
   * Encrypts the messages that are plain (when the archive starts to encrypt): each file is
   * replaced by its age file, the index forgets what they say. Returns how many.
   */
  encryptExisting(onProgress?: (done: number, total: number) => void): Promise<number> {
    return this.exclusive(async () => {
      const recipients = await this.recipients();
      if (!recipients.length) throw new MailError("nobody to encrypt for is set up");
      const rows = this.db
        .prepare("SELECT * FROM messages WHERE sealed = 0")
        .all() as unknown as Row[];
      let done = 0;
      for (const row of rows) {
        const abs = join(this.root, row.path);
        const plain = await readFile(abs).catch(() => undefined);
        if (!plain || isSealedBytes(plain)) continue;
        const sealed = await encryptBytes(recipients, plain);
        const info = await stat(abs);
        const tmp = join(
          abs,
          "..",
          "..",
          "tmp",
          `${uniqueOf(row.path)}.${randomBytes(4).toString("hex")}`,
        );
        await mkdir(join(tmp, ".."), { recursive: true });
        const handle = await open(tmp, "wx");
        try {
          await handle.writeFile(sealed);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await utimes(tmp, info.atime, info.mtime);
        await rename(tmp, abs);
        await appendFile(
          join(this.accountDir(row.account), SEALED_FILE),
          `${JSON.stringify({ message: uniqueOf(row.path), fingerprint: row.fingerprint })}\n`,
        );
        const parsed = await parse(plain);
        this.pending.push(summaryOf(uniqueOf(row.path), row.account, row.fingerprint, parsed));
        // The index on disk forgets what it says.
        this.db.prepare("DELETE FROM fts WHERE rowid = ?").run(row.id);
        this.db.prepare("DELETE FROM attachments WHERE message = ?").run(row.id);
        this.db
          .prepare(
            `UPDATE messages SET sealed = 1, size = ?, message_id = NULL, in_reply_to = NULL, refs = NULL,
             from_name = NULL, from_addr = NULL, recipients = '[]', subject = '', snippet = '',
             attachments = 0, date_ms = ?, thread = ? WHERE id = ?`,
          )
          .run(sealed.length, row.mtime, `u:${row.uid}`, row.id);
        if (this.view)
          this.view.db
            .prepare("UPDATE messages SET sealed = 1, size = ? WHERE uid = ?")
            .run(sealed.length, row.uid);
        if (this.pending.length >= 500) await this.flushSealed();
        done++;
        onProgress?.(done, rows.length);
      }
      await this.flushSealed();
      // Nothing of what they said stays in the database's files: the search index keeps deleted
      // words in its segments until they are merged, and free pages until a vacuum.
      this.db.exec("INSERT INTO fts (fts) VALUES ('optimize')");
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      this.db.exec("VACUUM");
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      return done;
    });
  }

  /**
   * Brings the index in step with the files: new files are read, renamed ones (flags changed,
   * moved to another folder) followed, gone ones dropped. Then threads are worked out again.
   */
  refresh(onProgress?: (done: number, total: number) => void): Promise<number> {
    return this.exclusive(async () => {
      const onDisk = new Map<string, { account: string; folder: string; file: string }>();
      const uniques = new Map<string, string>();
      for (const account of await this.accounts()) {
        for (const folder of await this.maildirs(account.name)) {
          const dir = this.folderDir(account.name, folder);
          for (const m of await listMessages(dir)) {
            let uid = m.unique;
            const path = `${account.name}/${folder}/${m.part}/${m.name}`;
            // Two files with one unique name (copied by hand): the second is told apart.
            if (uniques.has(uid) && uniques.get(uid) !== path)
              uid = `${uid}~${createHash("sha256").update(path).digest("hex").slice(0, 8)}`;
            uniques.set(uid, path);
            onDisk.set(uid, { account: account.name, folder, file: `${m.part}/${m.name}` });
          }
        }
      }
      const known = new Map(
        (
          this.db.prepare("SELECT id, uid, path FROM messages").all() as {
            id: number;
            uid: string;
            path: string;
          }[]
        ).map((r) => [r.uid, r]),
      );
      this.db.exec("BEGIN");
      try {
        for (const [uid, row] of known) {
          if (onDisk.has(uid)) continue;
          this.db.prepare("DELETE FROM fts WHERE rowid = ?").run(row.id);
          this.db.prepare("DELETE FROM messages WHERE id = ?").run(row.id);
        }
        for (const [uid, f] of onDisk) {
          const row = known.get(uid);
          const path = `${f.account}/${f.folder}/${f.file}`;
          if (!row || row.path === path) continue;
          this.db
            .prepare(
              "UPDATE messages SET path = ?, account = ?, folder = ?, flags = ? WHERE id = ?",
            )
            .run(
              path,
              f.account,
              f.folder,
              parseName(f.file.split("/")[1] as string).flags,
              row.id,
            );
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      const missing = [...onDisk].filter(([uid]) => !known.has(uid));
      const labels = new Map<string, Map<string, string[]>>();
      const prints = new Map<string, Map<string, string>>();
      let done = 0;
      const BATCH = 200;
      for (let i = 0; i < missing.length; i += BATCH) {
        this.db.exec("BEGIN");
        try {
          for (const [uid, f] of missing.slice(i, i + BATCH)) {
            if (!labels.has(f.account)) labels.set(f.account, await this.readLabels(f.account));
            const abs = join(this.root, f.account, f.folder, f.file);
            const info = await stat(abs).catch(() => undefined);
            const bytes = info ? await readFile(abs).catch(() => undefined) : undefined;
            if (info && bytes) {
              const unique = parseName(f.file.split("/")[1] as string).unique;
              const l = labels.get(f.account)?.get(unique) ?? [];
              if (isSealedBytes(bytes)) {
                // Encrypted: an outline; what it says comes when the archive is opened.
                if (!prints.has(f.account)) prints.set(f.account, await this.readSealed(f.account));
                this.insertRow(this.db, {
                  uid,
                  path: `${f.account}/${f.folder}/${f.file}`,
                  account: f.account,
                  folder: f.folder,
                  size: bytes.length,
                  mtime: Math.round(info.mtimeMs),
                  flags: parseName(f.file.split("/")[1] as string).flags,
                  fingerprint: prints.get(f.account)?.get(unique) ?? `sealed:${unique}`,
                  labels: l,
                  sealed: true,
                });
              } else
                await this.indexFile(f.account, f.folder, f.file, uid, bytes, l, {
                  mtime: info.mtimeMs,
                }).catch(() => {});
            }
            onProgress?.(++done, missing.length);
          }
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      }
      if (missing.length > 0 || known.size !== onDisk.size) {
        this.rethreadIn(this.db);
        // The index in memory is made again when it is next used.
        if (this.view) this.view.stale = true;
      }
      return onDisk.size;
    });
  }

  private async readSealed(account: string): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const text = await readFile(join(this.accountDir(account), SEALED_FILE), "utf8").catch(
      () => "",
    );
    for (const line of text.split("\n")) {
      try {
        const e = JSON.parse(line) as { message?: string; fingerprint?: string };
        if (e.message && e.fingerprint) map.set(e.message, e.fingerprint);
      } catch {}
    }
    return map;
  }

  /** Reads every file again: the index starts over. */
  async rebuild(onProgress?: (done: number, total: number) => void): Promise<number> {
    await this.exclusive(async () => {
      this.db.exec("DELETE FROM fts; DELETE FROM attachments; DELETE FROM messages;");
      if (this.view) this.view.stale = true;
    });
    return this.refresh(onProgress);
  }

  /** Threads, worked out again for the whole archive (fast: ids only). */
  rethread(): void {
    for (const db of this.dbs()) this.rethreadIn(db);
  }

  private rethreadIn(db: DatabaseSync): void {
    const rows = db
      .prepare("SELECT id, account, message_id, in_reply_to, refs, subject, thread FROM messages")
      .all() as {
      id: number;
      account: string;
      message_id: string | null;
      in_reply_to: string | null;
      refs: string | null;
      subject: string;
      thread: string;
    }[];
    const keys = threads(
      rows.map((r) => ({
        id: r.id,
        account: r.account,
        messageId: r.message_id,
        inReplyTo: r.in_reply_to,
        refs: r.refs,
        subject: r.subject,
      })),
    );
    const update = db.prepare("UPDATE messages SET thread = ? WHERE id = ?");
    db.exec("BEGIN");
    for (const r of rows) {
      const key = keys.get(r.id) as string;
      if (key !== r.thread) update.run(key, r.id);
    }
    db.exec("COMMIT");
  }

  /** Sync and imports call this after a batch: threads follow what came in. */
  settle(): Promise<void> {
    return this.exclusive(async () => {
      await this.flushSealed();
      this.rethread();
    });
  }

  // ---------- reading ----------

  /** The index to read: the one in memory for a view that opened it, else the one on disk. */
  private reader(view?: MailView): DatabaseSync {
    if (!view || !this.view || this.view.stale) return this.db;
    const who = createHash("sha256").update(view.identity).digest("hex");
    return this.view.allowed.has(who) ? this.view.db : this.db;
  }

  private row(uid: string, view?: MailView): Row | undefined {
    return this.reader(view).prepare("SELECT * FROM messages WHERE uid = ?").get(uid) as
      | Row
      | undefined;
  }

  /** A message file's bytes: an encrypted one decrypted with the view's key. */
  private async bytesOf(row: Row, view?: MailView): Promise<Uint8Array | undefined> {
    const bytes = await readFile(join(this.root, row.path)).catch(() => undefined);
    if (!bytes || !isSealedBytes(bytes)) return bytes;
    if (!view) throw new MailLocked();
    try {
      return await decryptBytes(view.identity, bytes);
    } catch {
      throw new MailLocked();
    }
  }

  private summary(r: Row): MessageSummary {
    const from =
      r.from_addr !== null || r.from_name
        ? { name: r.from_name ?? "", address: r.from_addr ?? "" }
        : null;
    const s: MessageSummary = {
      uid: r.uid,
      account: r.account,
      folder: r.folder,
      from,
      to: JSON.parse(r.recipients) as Person[],
      subject: r.subject,
      date: r.date_ms === null ? null : new Date(r.date_ms).toISOString(),
      size: r.size,
      seen: r.flags.includes("S"),
      flagged: r.flags.includes("F"),
      answered: r.flags.includes("R"),
      attachments: r.attachments,
      snippet: r.snippet,
      labels: JSON.parse(r.labels) as string[],
      thread: r.thread,
    };
    if (r.thread_size !== undefined) s.threadSize = r.thread_size;
    if (r.sealed) {
      s.encrypted = true;
      // Read from the index on disk: what it says isn't known there.
      if (!r.subject && r.from_addr === null && r.snippet === "" && r.message_id === null)
        s.locked = true;
    }
    return s;
  }

  count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;
  }

  /** Messages, newest first, by folder or all, with filters; pages by the last one seen. */
  messages(query: ListQuery = {}, view?: MailView): MessageSummary[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (query.account) {
      where.push("account = ?");
      params.push(query.account);
    }
    if (query.folder) {
      where.push("folder = ?");
      params.push(query.folder);
    }
    if (query.label) {
      where.push("EXISTS (SELECT 1 FROM json_each(messages.labels) WHERE value = ?)");
      params.push(query.label);
    }
    return this.list(where, params, query, undefined, view);
  }

  private list(
    where: string[],
    params: (string | number)[],
    query: Pick<ListQuery, "unread" | "flagged" | "attachments" | "after" | "limit">,
    match?: string,
    view?: MailView,
  ): MessageSummary[] {
    const w = [...where];
    const p: (string | number | null)[] = [...params];
    if (query.unread) w.push("instr(flags, 'S') = 0");
    if (query.flagged) w.push("instr(flags, 'F') > 0");
    if (query.attachments) w.push("attachments > 0");
    if (query.after) {
      w.push("(date_ms < ? OR (date_ms = ? AND uid > ?))");
      p.push(query.after.dateMs, query.after.dateMs, query.after.uid);
    }
    if (match) {
      w.push("id IN (SELECT rowid FROM fts WHERE fts MATCH ?)");
      p.push(match);
    }
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 1000);
    const rows = this.reader(view)
      .prepare(
        `SELECT messages.*, (SELECT COUNT(*) FROM messages t WHERE t.thread = messages.thread) AS thread_size
         FROM messages ${w.length ? `WHERE ${w.join(" AND ")}` : ""}
         ORDER BY date_ms DESC, uid LIMIT ${limit}`,
      )
      .all(...p) as unknown as Row[];
    return rows.map((r) => this.summary(r));
  }

  /** Search with operators (see search.ts), newest first. */
  search(
    q: string,
    query: Pick<ListQuery, "after" | "limit" | "account"> = {},
    view?: MailView,
  ): MessageSummary[] {
    const s = parseSearch(q);
    if (!s.match && s.where.length === 0) return [];
    const where = [...s.where];
    const params = [...s.params];
    if (query.account) {
      where.push("account = ?");
      params.push(query.account);
    }
    try {
      return this.list(where, params, query, s.match || undefined, view);
    } catch {
      // A query FTS5 can't read: no hits rather than an error.
      return [];
    }
  }

  /** The messages of a message's thread, oldest first. */
  thread(uid: string, view?: MailView): MessageSummary[] {
    const row = this.row(uid, view);
    if (!row) return [];
    return (
      this.reader(view)
        .prepare("SELECT * FROM messages WHERE thread = ? ORDER BY date_ms, uid")
        .all(row.thread) as unknown as Row[]
    ).map((r) => this.summary(r));
  }

  /** The file of a message, absolute, if it is in the archive. */
  file(uid: string): string | undefined {
    const row = this.row(uid);
    return row ? join(this.root, row.path) : undefined;
  }

  /** A message as it is (RFC 822): an encrypted one decrypted with the view's key. */
  async raw(uid: string, view?: MailView): Promise<Uint8Array | undefined> {
    const row = this.row(uid);
    return row ? this.bytesOf(row, view) : undefined;
  }

  /** One message: who, what, its text, its attachments (read from the file). */
  async message(uid: string, view?: MailView): Promise<MessageDetail | undefined> {
    const row = this.row(uid, view);
    if (!row) return undefined;
    const bytes = await this.bytesOf(row, view);
    if (!bytes) return undefined;
    const email = await parseMessage(bytes);
    const parsed = fromEmail(email);
    const replyTo: Person[] = [];
    for (const a of email.replyTo ?? []) {
      if (a.address !== undefined) replyTo.push({ name: a.name ?? "", address: a.address });
    }
    return {
      ...this.summary({ ...row, thread_size: this.threadSize(row.thread, view) }),
      to: parsed.to,
      messageId: row.message_id,
      cc: parsed.cc,
      replyTo,
      text: parsed.text,
      hasHtml: !!email.html,
      remoteContent: !!email.html && hasRemoteContent(email.html),
      attachmentList: attachmentsOf(email),
      path: row.path,
    };
  }

  private threadSize(thread: string, view?: MailView): number {
    return (
      this.reader(view)
        .prepare("SELECT COUNT(*) AS n FROM messages WHERE thread = ?")
        .get(thread) as {
        n: number;
      }
    ).n;
  }

  /** One attachment's bytes, with its name and type. */
  async attachment(
    uid: string,
    part: number,
    view?: MailView,
  ): Promise<{ name: string; type: string; bytes: Uint8Array } | undefined> {
    const raw = await this.raw(uid, view);
    if (!raw) return undefined;
    const email = await parseMessage(raw);
    const info = attachmentsOf(email)[part];
    const bytes = attachmentBytes(email, part);
    if (!info || !bytes) return undefined;
    return { name: info.name, type: info.type, bytes };
  }

  /** Every attachment a message carries (not the pictures shown in its text), with its bytes. */
  async attachments(
    uid: string,
    view?: MailView,
  ): Promise<{ name: string; type: string; bytes: Uint8Array }[]> {
    const raw = await this.raw(uid, view);
    if (!raw) return [];
    const email = await parseMessage(raw);
    const out: { name: string; type: string; bytes: Uint8Array }[] = [];
    for (const info of attachmentsOf(email)) {
      if (info.inline) continue;
      const bytes = attachmentBytes(email, info.part);
      if (bytes) out.push({ name: info.name, type: info.type, bytes });
    }
    return out;
  }

  /**
   * The message as one HTML page for a sandboxed frame: its HTML (or its text), images it
   * carries put in place (cid:), nothing that refreshes or sends a referrer. Whether remote
   * images load is up to the page's Content-Security-Policy, not this.
   */
  async page(uid: string, view?: MailView): Promise<string | undefined> {
    const raw = await this.raw(uid, view);
    if (!raw) return undefined;
    const email = await parseMessage(raw);
    const head =
      '<meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="x-dns-prefetch-control" content="off"><base target="_blank">' +
      "<style>html{color-scheme:light}body{margin:0;padding:16px 20px;font:15px/1.55 system-ui,sans-serif;color:#1e1a15;background:#fff;overflow-wrap:anywhere}img{max-width:100%;height:auto}pre{white-space:pre-wrap;font:inherit}blockquote{margin-left:0;padding-left:12px;border-left:3px solid #ddd;color:#555}</style>";
    if (!email.html)
      return `<!doctype html><html><head>${head}</head><body><pre>${escapeHtml(email.text ?? "")}</pre></body></html>`;
    let html = email.html;
    // Images in the mail itself, by Content-ID: as data: URLs (the frame can't load ours).
    let budget = 15 * 1024 * 1024;
    for (const [part, a] of email.attachments.entries()) {
      const cid = a.contentId?.replace(/^<|>$/g, "");
      if (!cid || !a.mimeType.startsWith("image/") || a.mimeType.includes("svg")) continue;
      const bytes = attachmentBytes(email, part);
      if (!bytes || bytes.length > budget) continue;
      budget -= bytes.length;
      const data = `data:${a.mimeType};base64,${Buffer.from(bytes).toString("base64")}`;
      html = html.split(`cid:${cid}`).join(data);
    }
    html = html
      .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh[^>]*>/gi, "")
      .replace(/<link\b[^>]*>/gi, "")
      .replace(/<base\b[^>]*>/gi, "");
    return `<!doctype html><html><head>${head}</head><body>${html}</body></html>`;
  }

  // ---------- changing ----------

  /** Marks a message read or unread, flagged or not: in its file's name, as Maildir does. */
  setFlags(
    uid: string,
    change: { seen?: boolean; flagged?: boolean },
    view?: MailView,
  ): Promise<MessageSummary> {
    return this.exclusive(async () => {
      const row = this.row(uid);
      if (!row) throw new MailError("no such message");
      let flags = row.flags;
      const toggle = (letter: string, on: boolean | undefined) => {
        if (on === undefined) return;
        flags = on ? flags + letter : flags.replaceAll(letter, "");
      };
      toggle("S", change.seen);
      toggle("F", change.flagged);
      flags = sortFlags(flags);
      const parts = row.path.split("/");
      const file = parts.slice(-2).join("/");
      const dir = join(this.root, ...parts.slice(0, -2));
      const next = await renameFlags(dir, file, flags);
      const path = [...parts.slice(0, -2), ...next.split("/")].join("/");
      for (const db of this.dbs())
        db.prepare("UPDATE messages SET flags = ?, path = ? WHERE uid = ?").run(
          flags,
          path,
          row.uid,
        );
      return this.summary(this.row(uid, view) ?? { ...row, flags, path });
    });
  }

  /**
   * Sets flags as the server has them (a sync): by the message's unique name, wherever it is.
   * False if the message isn't here (deleted, or never came).
   */
  syncFlags(uid: string, flags: string): Promise<boolean> {
    return this.exclusive(async () => {
      const row = this.row(uid);
      if (!row) return false;
      const sorted = sortFlags(flags);
      if (sorted === row.flags) return true;
      const parts = row.path.split("/");
      const dir = join(this.root, ...parts.slice(0, -2));
      const next = await renameFlags(dir, parts.slice(-2).join("/"), sorted);
      const path = [...parts.slice(0, -2), ...next.split("/")].join("/");
      for (const db of this.dbs())
        db.prepare("UPDATE messages SET flags = ?, path = ? WHERE uid = ?").run(
          sorted,
          path,
          row.uid,
        );
      return true;
    });
  }

  /**
   * Deletes messages for good: the files go, their fingerprints stay in deleted.jsonl, so no
   * sync or import brings them back.
   */
  delete(uids: string[]): Promise<number> {
    return this.exclusive(async () => {
      const rows = [...new Set(uids)]
        .map((uid) => this.row(uid))
        .filter((r): r is Row => r !== undefined);
      if (rows.length === 0) return 0;
      // The fingerprints first: a crash after this leaves files that are deleted again, never
      // files gone without a word in deleted.jsonl (which an import would bring back).
      const at = new Date().toISOString();
      const lines = rows.map((row) =>
        JSON.stringify({
          fingerprint: row.fingerprint,
          ...(row.message_id ? { messageId: row.message_id } : {}),
          account: row.account,
          deletedAt: at,
        }),
      );
      await appendFile(join(this.root, DELETED_FILE), `${lines.join("\n")}\n`);
      for (const row of rows) {
        this.deleted.add(`${row.account}\0${row.fingerprint}`);
        const parts = row.path.split("/");
        await removeMessage(join(this.root, ...parts.slice(0, -2)), parts.slice(-2).join("/"));
        for (const db of this.dbs()) {
          const r = db.prepare("SELECT id FROM messages WHERE uid = ?").get(row.uid) as
            | { id: number }
            | undefined;
          if (!r) continue;
          db.prepare("DELETE FROM fts WHERE rowid = ?").run(r.id);
          db.prepare("DELETE FROM messages WHERE id = ?").run(r.id);
        }
      }
      return rows.length;
    });
  }

  private async loadDeleted(): Promise<void> {
    const text = await readFile(join(this.root, DELETED_FILE), "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as { fingerprint?: string; account?: string };
        if (e.fingerprint)
          this.deleted.add(e.account ? `${e.account}\0${e.fingerprint}` : e.fingerprint);
      } catch {}
    }
  }
}

/** Inbox first, then Sent, Drafts, Archive, the rest by name, Spam and Trash last. */
function folderOrder(a: string, b: string): number {
  const rank = (p: string) => {
    const top = folderLabel(p.split("/")[0] as string).toLowerCase();
    if (top === "inbox") return 0;
    if (/^(sent|gesendet)/.test(top)) return 1;
    if (/^(drafts?|entw)/.test(top)) return 2;
    if (/^(archive|archiv|all mail)/.test(top)) return 3;
    if (/^(spam|junk)/.test(top)) return 8;
    if (/^(trash|deleted|papierkorb|bin)/.test(top)) return 9;
    return 5;
  };
  return rank(a) - rank(b) || a.localeCompare(b);
}

/** The HTML loads something from elsewhere: images, styles, backgrounds. */
export function hasRemoteContent(html: string): boolean {
  return /(\b(src|background|poster|srcset)\s*=\s*["']?\s*(https?:)?\/\/)|(url\(\s*["']?\s*(https?:)?\/\/)/i.test(
    html,
  );
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export class MailError extends Error {}

/** An encrypted message, and no key that opens it. */
export class MailLocked extends MailError {
  constructor() {
    super("this message is encrypted; unlock (decrypting on the server) to read it");
  }
}

/** A message's unique name, from its path in the archive. */
function uniqueOf(path: string): string {
  return parseName(path.split("/").at(-1) as string).unique;
}

/** What an encrypted summary keeps of a parsed message (its text shortened). */
function summaryOf(u: string, account: string, print: string, parsed: Parsed): SealedSummary {
  const { html: _html, ...rest } = parsed;
  return {
    u,
    account,
    fingerprint: print,
    p: {
      ...rest,
      text: rest.text.slice(0, SEALED_TEXT),
      attachmentText: rest.attachmentText.slice(0, SEALED_TEXT / 4),
    },
  };
}

async function atomicWrite(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, text);
  const { rename } = await import("node:fs/promises");
  await rename(tmp, path);
}
