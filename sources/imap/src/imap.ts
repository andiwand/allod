// The imap source: copies the mail of an IMAP account into the archive and keeps it in step.
// Every folder that can hold mail is copied; for Gmail only "All Mail", once, with its labels
// kept as labels (each message would otherwise come once per label). New mail is found by
// UIDVALIDITY and the last UID per folder; flags follow the server's changes. Mail deleted on
// the server stays in the archive. The state is a cache in .allod/sources/imap/; a sync that
// broke off goes on where it stopped.

import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type AccountConfig,
  cleanId,
  flagsFromImap,
  folderPath,
  gmailPlacement,
  type ImapSettings,
  type MailLibrary,
  sortFlags,
} from "@allod/mail-server";
import { ImapFlow } from "imapflow";

export const SOURCE_TYPE = "imap";

export interface ImapFolder {
  path: string;
  delimiter: string;
  flags: Set<string>;
  specialUse?: string;
}

export interface ImapBox {
  uidValidity: bigint;
  uidNext: number;
  exists: number;
  highestModseq?: bigint;
}

export interface ImapMeta {
  uid: number;
  flags: Set<string>;
  size?: number;
  internalDate?: Date;
  messageId?: string;
  labels?: Set<string>;
}

/** What the sync needs of an IMAP connection; imapflow gives it, tests give a fake. */
export interface ImapSession {
  capabilities: Set<string>;
  list(): Promise<ImapFolder[]>;
  open(path: string): Promise<ImapBox>;
  /** Flags, size, date, Message-ID (and Gmail's labels) of the messages in a UID range. */
  meta(
    range: string,
    options?: { changedSince?: bigint; labels?: boolean; envelope?: boolean },
  ): Promise<ImapMeta[]>;
  /** The raw messages of these UIDs. */
  bodies(uids: number[]): Promise<Map<number, Uint8Array>>;
  close(): Promise<void>;
}

export interface Login extends Pick<ImapSettings, "host" | "port" | "tls" | "user"> {
  password: string;
}

export type ImapConnect = (login: Login) => Promise<ImapSession>;

/** Says what went wrong in plain words, for the web app and the command line. */
export class ImapError extends Error {
  /** Trying again won't help (a wrong password). */
  readonly final: boolean;
  constructor(message: string, final = false) {
    super(message);
    this.final = final;
  }
}

export function plainError(error: unknown, login: Pick<Login, "host" | "port">): ImapError {
  if (error instanceof ImapError) return error;
  const e = error as {
    code?: string;
    authenticationFailed?: boolean;
    message?: string;
    responseText?: string;
  };
  const code = e.code ?? "";
  if (
    e.authenticationFailed ||
    code === "AUTHENTICATIONFAILED" ||
    /auth/i.test(e.responseText ?? "")
  )
    return new ImapError(
      "the server refused the username or password. Gmail, iCloud, Outlook and others need an app password here, not your usual one",
      true,
    );
  if (code === "ENOTFOUND" || code === "EAI_AGAIN")
    return new ImapError(`the server ${login.host} wasn't found; check its name`, true);
  if (code === "ECONNREFUSED")
    return new ImapError(
      `nothing answers at ${login.host}, port ${login.port}; check the port`,
      true,
    );
  if (
    code === "ETIMEDOUT" ||
    code === "ETIMEOUT" ||
    code === "CONNECT_TIMEOUT" ||
    code === "GREETING_TIMEOUT"
  )
    return new ImapError(`${login.host} didn't answer in time`);
  if (/CERT|SSL|TLS|self.signed/i.test(`${code} ${e.message ?? ""}`))
    return new ImapError(
      `the connection to ${login.host} isn't safe: its certificate isn't trusted`,
      true,
    );
  if (code === "ECONNRESET" || code === "EPIPE" || code === "NoConnection")
    return new ImapError(`the connection to ${login.host} broke off`);
  return new ImapError(e.message ? `${login.host}: ${e.message}` : `${login.host} gave an error`);
}

/** The real thing: imapflow, TLS checked, nothing logged. */
export const imapflowConnect: ImapConnect = async (login) => {
  const client = new ImapFlow({
    host: login.host,
    port: login.port,
    secure: login.tls,
    auth: { user: login.user, pass: login.password },
    logger: false,
    connectionTimeout: 30_000,
    greetingTimeout: 20_000,
    socketTimeout: 10 * 60_000,
    disableAutoIdle: true,
    clientInfo: { name: "Allod" },
  });
  // A dropped connection is an error event; without a listener it would end the server.
  client.on("error", () => {});
  try {
    await client.connect();
  } catch (error) {
    throw plainError(error, login);
  }
  return {
    capabilities: new Set([...client.capabilities.keys()].map((c) => c.toUpperCase())),
    async list() {
      return (await client.list()).map((f) => ({
        path: f.path,
        delimiter: f.delimiter,
        flags: f.flags,
        ...(f.specialUse ? { specialUse: f.specialUse } : {}),
      }));
    },
    async open(path) {
      const box = await client.mailboxOpen(path, { readOnly: true });
      return {
        uidValidity: BigInt(box.uidValidity),
        uidNext: box.uidNext,
        exists: box.exists,
        ...(box.highestModseq !== undefined ? { highestModseq: BigInt(box.highestModseq) } : {}),
      };
    },
    async meta(range, options = {}) {
      const out: ImapMeta[] = [];
      for await (const m of client.fetch(
        range,
        {
          uid: true,
          flags: true,
          size: true,
          internalDate: true,
          ...(options.envelope === false ? {} : { envelope: true }),
          ...(options.labels ? { labels: true } : {}),
        },
        {
          uid: true,
          ...(options.changedSince !== undefined ? { changedSince: options.changedSince } : {}),
        },
      )) {
        const meta: ImapMeta = { uid: m.uid, flags: m.flags ?? new Set() };
        if (m.size !== undefined) meta.size = m.size;
        if (m.internalDate) meta.internalDate = new Date(m.internalDate);
        if (m.envelope?.messageId) meta.messageId = m.envelope.messageId;
        if (m.labels) meta.labels = m.labels;
        out.push(meta);
      }
      return out;
    },
    async bodies(uids) {
      const out = new Map<number, Uint8Array>();
      if (uids.length === 0) return out;
      for await (const m of client.fetch(
        uids.join(","),
        { uid: true, source: true },
        { uid: true },
      ))
        if (m.source) out.set(m.uid, m.source);
      return out;
    },
    async close() {
      await client.logout().catch(() => client.close());
    },
  };
};

/** Signs in and lists the folders: whether the settings work, before they are saved. */
export async function checkLogin(
  login: Login,
  connect: ImapConnect = imapflowConnect,
): Promise<{ gmail: boolean; folders: number }> {
  let session: ImapSession | undefined;
  try {
    session = await connect(login);
    const folders = await session.list();
    return { gmail: session.capabilities.has("X-GM-EXT-1"), folders: folders.length };
  } catch (error) {
    throw plainError(error, login);
  } finally {
    await session?.close().catch(() => {});
  }
}

// ---------- state ----------

interface FolderState {
  uidValidity: string;
  lastUid: number;
  modseq?: string;
  /** Messages the server sent no content for, by uid: tries so far (given up after a few). */
  missing?: Record<string, number>;
}

/** Syncs that ask again for a message the server sends no content for, before it is skipped. */
const MISSING_TRIES = 3;

export interface SyncState {
  lastSync?: string;
  lastAttempt?: string;
  lastError?: string | null;
  /** Messages the account had on the server at the last sync. */
  messages?: number;
  folders: Record<string, FolderState>;
}

/** What is known of each UID: the message it is here, and its flags and labels as last seen. */
interface Known {
  local: string;
  flags: string;
  labels?: string;
}

export async function readSyncState(library: MailLibrary, account: string): Promise<SyncState> {
  try {
    return JSON.parse(await readFile(library.statePath(SOURCE_TYPE, account), "utf8")) as SyncState;
  } catch {
    return { folders: {} };
  }
}

async function writeSyncState(
  library: MailLibrary,
  account: string,
  state: SyncState,
): Promise<void> {
  const path = library.statePath(SOURCE_TYPE, account);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, JSON.stringify(state, null, 1));
  await rename(`${path}.tmp`, path);
}

/** The UID log of a folder: one JSON array per line, [uid, local, flags, labels?]; last wins. */
function uidLog(library: MailLibrary, account: string, folder: string): string {
  const name = createHash("sha256").update(folder).digest("hex").slice(0, 16);
  return join(library.statePath(SOURCE_TYPE, account).replace(/\.json$/, ""), `${name}.jsonl`);
}

async function readUids(path: string): Promise<Map<number, Known>> {
  const map = new Map<number, Known>();
  const text = await readFile(path, "utf8").catch(() => "");
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const [uid, local, flags, labels] = JSON.parse(line) as [number, string, string, string?];
      map.set(uid, { local, flags, ...(labels !== undefined ? { labels } : {}) });
    } catch {}
  }
  // Long logs are written again with one line per UID (to the side first: a break must not
  // lose what is known).
  if (text.length > 0 && text.split("\n").length > map.size * 2 + 100) {
    const lines = [...map].map(([uid, k]) =>
      JSON.stringify([uid, k.local, k.flags, ...(k.labels !== undefined ? [k.labels] : [])]),
    );
    await writeFile(`${path}.tmp`, `${lines.join("\n")}\n`);
    await rename(`${path}.tmp`, path);
  }
  return map;
}

// ---------- sync ----------

export interface SyncSummary {
  account: string;
  folders: number;
  added: number;
  /** Already in the archive (another folder, another source). */
  duplicates: number;
  /** Deleted in Allod before; kept out. */
  deleted: number;
  damaged: number;
  /** Messages whose flags (or labels) changed on the server. */
  updated: number;
}

export interface SyncOptions {
  connect?: ImapConnect;
  onProgress?: (p: { phase: string; done?: number; total?: number; message?: string }) => void;
  /** Tries before giving up on a broken connection (default 3). */
  attempts?: number;
  /** Waits between tries (default 5 s, then 30 s). */
  retryDelays?: number[];
}

/** The folder on disk for a folder on the server: "INBOX.Sent" (delimiter ".") → INBOX/Sent. */
export function localFolder(folder: Pick<ImapFolder, "path" | "delimiter">): string {
  const segments = folder.delimiter ? folder.path.split(folder.delimiter) : [folder.path];
  if (/^inbox$/i.test(segments[0] ?? "")) segments[0] = "INBOX";
  const named = segments.filter(Boolean);
  // A name of only delimiters ("/", "."): one folder, made safe, not none.
  return folderPath(named.length ? named : [folder.path]);
}

const BATCH = 50;

/** The account was removed (in the web app) while it synced: the sync stops. */
class Removed extends ImapError {
  constructor(account: string) {
    super(`${account} was removed`, true);
  }
}

async function stillThere(library: MailLibrary, account: string): Promise<void> {
  if (!(await library.account(account))?.imap) throw new Removed(account);
}

/**
 * Brings one account up to date: new mail from every folder, flags as they are now. Safe to run
 * again at any time; a sync that broke off goes on where it stopped.
 */
export async function syncAccount(
  library: MailLibrary,
  account: AccountConfig,
  password: string,
  options: SyncOptions = {},
): Promise<SyncSummary> {
  const imap = account.imap;
  if (!imap) throw new ImapError(`${account.name} has no IMAP server`, true);
  const login: Login = {
    host: imap.host,
    port: imap.port,
    tls: imap.tls,
    user: imap.user,
    password,
  };
  const connect = options.connect ?? imapflowConnect;
  const summary: SyncSummary = {
    account: account.name,
    folders: 0,
    added: 0,
    duplicates: 0,
    deleted: 0,
    damaged: 0,
    updated: 0,
  };
  const state = await readSyncState(library, account.name);
  state.lastAttempt = new Date().toISOString();
  const attempts = options.attempts ?? 3;
  const delays = options.retryDelays ?? [5_000, 30_000];
  for (let attempt = 1; ; attempt++) {
    let session: ImapSession | undefined;
    try {
      options.onProgress?.({ phase: "Connecting", message: imap.host });
      session = await connect(login);
      await syncSession(library, account, session, state, summary, options);
      state.lastSync = new Date().toISOString();
      state.lastError = null;
      await writeSyncState(library, account.name, state);
      await library.settle();
      return summary;
    } catch (error) {
      // Removed: nothing more is written for it, no state either.
      if (error instanceof Removed) throw error;
      const plain = plainError(error, login);
      if (plain.final || attempt >= attempts) {
        state.lastError = plain.message;
        await writeSyncState(library, account.name, state).catch(() => {});
        await library.settle().catch(() => {});
        throw plain;
      }
      options.onProgress?.({ phase: "Connecting again", message: plain.message });
      await new Promise((r) => setTimeout(r, delays[attempt - 1] ?? delays.at(-1) ?? 5_000));
    } finally {
      await session?.close().catch(() => {});
    }
  }
}

async function syncSession(
  library: MailLibrary,
  account: AccountConfig,
  session: ImapSession,
  state: SyncState,
  summary: SyncSummary,
  options: SyncOptions,
): Promise<void> {
  await stillThere(library, account.name);
  const gmail = session.capabilities.has("X-GM-EXT-1");
  const imap = account.imap as ImapSettings;
  if (imap.gmail !== gmail) {
    imap.gmail = gmail;
    await library.saveAccount(account);
  }
  const all = (await session.list()).filter(
    (f) => !hasFlag(f.flags, "\\Noselect") && !hasFlag(f.flags, "\\NonExistent"),
  );
  const allMail = all.find((f) => f.specialUse === "\\All" || hasFlag(f.flags, "\\All"));
  const folders = gmail && allMail ? [allMail] : all;
  let messages = 0;
  for (const folder of folders) {
    await stillThere(library, account.name);
    summary.folders++;
    messages += await syncFolder(
      library,
      account.name,
      session,
      folder,
      gmail && folder === allMail,
      state,
      summary,
      options,
    );
  }
  state.messages = messages;
}

function hasFlag(flags: Set<string>, flag: string): boolean {
  for (const f of flags) if (f.toLowerCase() === flag.toLowerCase()) return true;
  return false;
}

/** Labels as the archive keeps them (Gmail's own, without the ones that are folders or flags). */
function keptLabels(labels: Set<string> | undefined): string[] {
  return labels ? gmailPlacement([...labels]).labels : [];
}

async function syncFolder(
  library: MailLibrary,
  account: string,
  session: ImapSession,
  folder: ImapFolder,
  gmail: boolean,
  state: SyncState,
  summary: SyncSummary,
  options: SyncOptions,
): Promise<number> {
  const box = await session.open(folder.path);
  const local = localFolder(folder);
  const logPath = uidLog(library, account, folder.path);
  let fs = state.folders[folder.path];
  if (!fs || fs.uidValidity !== String(box.uidValidity)) {
    // New, or the server numbered the folder anew: read it all again (nothing is stored twice).
    fs = { uidValidity: String(box.uidValidity), lastUid: 0 };
    state.folders[folder.path] = fs;
    await mkdir(dirname(logPath), { recursive: true });
    await writeFile(logPath, "");
  }
  const known = await readUids(logPath);
  const label = folder.path;

  // Flags (and labels) of what came before: what changed on the server since the last sync.
  if (fs.lastUid > 0 && box.exists > 0) {
    options.onProgress?.({ phase: "Looking for changes", message: label });
    const since =
      fs.modseq !== undefined && box.highestModseq !== undefined ? BigInt(fs.modseq) : undefined;
    if (since === undefined || box.highestModseq !== since) {
      const changed = await session.meta(`1:${fs.lastUid}`, {
        envelope: false,
        labels: gmail,
        ...(since !== undefined ? { changedSince: since } : {}),
      });
      const lines: string[] = [];
      for (const m of changed) {
        const k = known.get(m.uid);
        if (!k) continue;
        const flags = flagsFromImap(m.flags);
        const labels = gmail ? JSON.stringify(keptLabels(m.labels)) : undefined;
        if (flags === k.flags && labels === k.labels) continue;
        if (flags !== k.flags) await library.syncFlags(k.local, flags);
        if (labels !== undefined && labels !== k.labels && library.exists(k.local))
          await library.setLabels(k.local, JSON.parse(labels) as string[]);
        k.flags = flags;
        if (labels !== undefined) k.labels = labels;
        lines.push(
          JSON.stringify([m.uid, k.local, flags, ...(labels !== undefined ? [labels] : [])]),
        );
        summary.updated++;
      }
      if (lines.length) await appendFile(logPath, `${lines.join("\n")}\n`);
    }
  }

  // New mail.
  if (box.exists > 0 && box.uidNext - 1 > fs.lastUid) {
    options.onProgress?.({ phase: "Looking for new mail", message: label });
    const fresh = (await session.meta(`${fs.lastUid + 1}:*`, { labels: gmail })).filter(
      (m) => m.uid > fs.lastUid,
    );
    fresh.sort((a, b) => a.uid - b.uid);
    let done = 0;
    for (let i = 0; i < fresh.length; i += BATCH) {
      const batch = fresh.slice(i, i + BATCH);
      await stillThere(library, account);
      const lines: string[] = [];
      const need: ImapMeta[] = [];
      for (const m of batch) {
        // A message already here (another folder, a Takeout import) isn't downloaded again.
        const id = cleanId(m.messageId);
        const have = id ? library.byMessageId(account, id) : undefined;
        if (have) {
          summary.duplicates++;
          const labels = gmail ? JSON.stringify(keptLabels(m.labels)) : undefined;
          lines.push(
            JSON.stringify([
              m.uid,
              have,
              flagsFromImap(m.flags),
              ...(labels !== undefined ? [labels] : []),
            ]),
          );
        } else need.push(m);
      }
      const bodies = await session.bodies(need.map((m) => m.uid));
      // A message the server sent nothing for (busy, a hiccup) is asked for again next time:
      // the sync stops short of it. After a few tries it is skipped and counted as damaged.
      let stopAt: number | undefined;
      for (const m of need) {
        if (bodies.get(m.uid)) continue;
        const tries = (fs.missing?.[m.uid] ?? 0) + 1;
        if (tries < MISSING_TRIES) {
          fs.missing = { ...fs.missing, [m.uid]: tries };
          stopAt = m.uid;
          break;
        }
        if (fs.missing) delete fs.missing[m.uid];
        summary.damaged++;
      }
      for (const m of need) {
        if (stopAt !== undefined && m.uid >= stopAt) break;
        const bytes = bodies.get(m.uid);
        if (!bytes) continue;
        if (fs.missing?.[m.uid] !== undefined) delete fs.missing[m.uid];
        const flags = flagsFromImap(m.flags);
        let folderOnDisk = local;
        let labels: string[] = [];
        if (gmail) {
          const place = gmailPlacement([...(m.labels ?? [])]);
          folderOnDisk = place.folder;
          labels = place.labels;
        }
        const r = await library.add(account, folderOnDisk, bytes, {
          flags: sortFlags(flags),
          ...(m.internalDate ? { received: m.internalDate } : {}),
          ...(labels.length ? { labels } : {}),
          existing: true,
        });
        if (r.status === "gone") throw new Removed(account);
        if (r.status === "added") summary.added++;
        else if (r.status === "duplicate") summary.duplicates++;
        else if (r.status === "deleted") summary.deleted++;
        else summary.damaged++;
        if (r.uid)
          lines.push(
            JSON.stringify([m.uid, r.uid, flags, ...(gmail ? [JSON.stringify(labels)] : [])]),
          );
      }
      if (lines.length) {
        await mkdir(dirname(logPath), { recursive: true });
        await appendFile(logPath, `${lines.join("\n")}\n`);
      }
      if (stopAt !== undefined) {
        // Known messages after the missing one are only noted again next time (cheap).
        fs.lastUid = Math.max(fs.lastUid, stopAt - 1);
        await writeSyncState(library, account, state);
        break;
      }
      // What is written is safe: a break after here goes on from the next message.
      fs.lastUid = (batch.at(-1) as ImapMeta).uid;
      if (fs.missing && !Object.keys(fs.missing).length) delete fs.missing;
      await writeSyncState(library, account, state);
      done += batch.length;
      options.onProgress?.({ phase: "Copying mail", done, total: fresh.length, message: label });
    }
  }
  if (box.highestModseq !== undefined) fs.modseq = String(box.highestModseq);
  await writeSyncState(library, account, state);
  return box.exists;
}
