// The whatsapp-backup source: imports WhatsApp's full history from a phone backup into the
// Messages archive, into the same whatsapp/<chat>/ folders as chat exports. See
// "whatsapp-backup" in spec/sources.md.
//
// Android: msgstore.db.crypt15 (or .crypt14 with the key file, or an already decrypted
// msgstore.db), with the WhatsApp folder's Media/ beside Databases/ and, optionally, wa.db for
// names. iPhone: ChatStorage.sqlite with Message/Media/, as a folder or inside an unencrypted
// iTunes/Finder backup (found through Manifest.db).

import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  type ChatInfo,
  type ChatReport,
  type IncomingMessage,
  isoTime,
  type MessageLibrary,
  messageId,
  type StagedFile,
} from "@allod/messages-server";
import { findFile, openAndroid, openSqlite, readContacts } from "./android.ts";
import type { BackupReader } from "./backup-types.ts";
import { decryptBackup, readBackupKey } from "./crypt.ts";
import { foldIntoExisting } from "./dedupe.ts";
import { openIos } from "./ios.ts";

export const BACKUP_SOURCE_TYPE = "whatsapp-backup";

/** The iTunes/Finder backup domain of WhatsApp's shared container (and WhatsApp Business'). */
export const IOS_DOMAINS = [
  "AppDomainGroup-group.net.whatsapp.WhatsApp.shared",
  "AppDomainGroup-group.net.whatsapp.WhatsAppSMB.shared",
];

export interface WhatsAppBackupOptions {
  /**
   * Android: the 64 hex digits of the end-to-end encrypted backup (crypt15), or the path of a
   * key file (crypt15's encrypted_backup.key, crypt14's key).
   */
  key?: string;
  /** The user's own name, for their messages (default "Me"). */
  me?: string;
  sourceId?: string;
  onProgress?: (done: number, total: number, title: string) => void;
}

export interface WhatsAppBackupChatReport extends ChatReport {
  /** Messages the chat already had from a chat export (under the export's ids). */
  matched: number;
}

export interface WhatsAppBackupSummary {
  platform: "android" | "iphone";
  chats: WhatsAppBackupChatReport[];
  added: number;
}

/** A messageId from the chat's jid and WhatsApp's key id: the same on Android and iPhone. */
export const backupMessageId = (chatJid: string, keyId: string) =>
  messageId("whatsapp", chatJid, keyId);

const exists = (path: string) =>
  stat(path).then(
    (s) => s,
    () => undefined,
  );

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

interface AndroidInput {
  platform: "android";
  database: string;
  encrypted: boolean;
  mediaRoots: string[];
  contacts?: string;
  keyFile?: string;
}

interface IosInput {
  platform: "iphone";
  database: string;
  findMedia: (relative: string) => Promise<string | undefined>;
}

/** The newest msgstore of a Databases folder: the current one first, then dated ones. */
async function findMsgstore(dir: string): Promise<string | undefined> {
  const names = await listDir(dir);
  for (const name of ["msgstore.db.crypt15", "msgstore.db.crypt14", "msgstore.db"]) {
    if (names.includes(name)) return join(dir, name);
  }
  const dated = names.filter((n) => /^msgstore-.*\.db\.crypt1[45]$/.test(n)).sort();
  return dated.length ? join(dir, dated.at(-1) as string) : undefined;
}

async function androidInput(database: string, base: string): Promise<AndroidInput> {
  const dbDir = dirname(database);
  const roots = [
    basename(dbDir) === "Databases" ? dirname(dbDir) : undefined,
    dbDir,
    base,
    join(base, "WhatsApp"),
    join(base, "Android", "media", "com.whatsapp", "WhatsApp"),
  ].filter((r): r is string => Boolean(r));
  const mediaRoots: string[] = [];
  for (const root of [...new Set(roots)]) {
    if ((await exists(join(root, "Media")))?.isDirectory()) mediaRoots.push(root);
  }
  const input: AndroidInput = {
    platform: "android",
    database,
    encrypted: /\.crypt1[45]$/.test(database),
    mediaRoots,
  };
  for (const dir of [dbDir, base]) {
    if (!input.contacts && (await exists(join(dir, "wa.db")))?.isFile())
      input.contacts = join(dir, "wa.db");
    // The key file of the phone: crypt14's "key", crypt15's "encrypted_backup.key".
    const keyName = database.endsWith(".crypt14") ? "key" : "encrypted_backup.key";
    if (!input.keyFile && (await exists(join(dir, keyName)))?.isFile())
      input.keyFile = join(dir, keyName);
  }
  return input;
}

async function iosFolder(dir: string): Promise<IosInput> {
  return {
    platform: "iphone",
    database: join(dir, "ChatStorage.sqlite"),
    findMedia: (rel) => findFile([dir], rel),
  };
}

const ENCRYPTED_ITUNES =
  "this iPhone backup is encrypted, which is not supported: make an unencrypted backup in Finder or iTunes (uncheck “Encrypt local backup”), or decrypt it with another tool first";

/** WhatsApp's files inside an unencrypted iTunes/Finder backup, through Manifest.db. */
async function iosBackup(dir: string): Promise<IosInput> {
  const plist = await readFile(join(dir, "Manifest.plist"), "latin1").catch(() => "");
  if (/<key>IsEncrypted<\/key>\s*<true\/>/.test(plist)) throw new Error(ENCRYPTED_ITUNES);
  let db: ReturnType<typeof openSqlite>;
  try {
    db = openSqlite(join(dir, "Manifest.db"), "Manifest.db");
  } catch {
    throw new Error(ENCRYPTED_ITUNES);
  }
  const files = new Map<string, string>();
  try {
    let rows: { fileID: string; domain: string; relativePath: string }[];
    try {
      rows = db
        .prepare(
          `SELECT fileID, domain, relativePath FROM Files
           WHERE domain IN (${IOS_DOMAINS.map(() => "?").join(", ")})
             AND (relativePath = 'ChatStorage.sqlite' OR relativePath LIKE 'Message/%')`,
        )
        .all(...IOS_DOMAINS) as typeof rows;
    } catch {
      throw new Error(ENCRYPTED_ITUNES);
    }
    // WhatsApp's own app first, WhatsApp Business only when the backup has no WhatsApp.
    const domain = IOS_DOMAINS.find((d) =>
      rows.some((r) => r.domain === d && r.relativePath === "ChatStorage.sqlite"),
    );
    if (!domain) throw new Error(`${dir}: this iPhone backup has no WhatsApp (ChatStorage.sqlite)`);
    for (const r of rows) {
      if (r.domain === domain && /^[0-9a-f]{40}$/i.test(r.fileID))
        files.set(r.relativePath, r.fileID);
    }
  } finally {
    db.close();
  }
  const locate = async (rel: string) => {
    const id = files.get(rel);
    if (!id) return undefined;
    for (const path of [join(dir, id.slice(0, 2), id), join(dir, id)]) {
      if ((await exists(path))?.isFile()) return path;
    }
    return undefined;
  };
  const database = await locate("ChatStorage.sqlite");
  if (!database)
    throw new Error(`${dir}: ChatStorage.sqlite is listed but missing from the backup`);
  return { platform: "iphone", database, findMedia: locate };
}

/** Works out what `path` is: an Android or iPhone backup, a folder or a database file. */
export async function locateBackup(path: string): Promise<AndroidInput | IosInput> {
  const info = await exists(path);
  if (!info) throw new Error(`${path}: not found`);
  if (info.isFile()) {
    const name = basename(path);
    if (name === "ChatStorage.sqlite") return iosFolder(dirname(path));
    if (name === "Manifest.db") return iosBackup(dirname(path));
    return androidInput(path, dirname(path));
  }
  if ((await exists(join(path, "Manifest.db")))?.isFile()) return iosBackup(path);
  for (const dir of [path, ...IOS_DOMAINS.map((d) => join(path, d))]) {
    if ((await exists(join(dir, "ChatStorage.sqlite")))?.isFile()) return iosFolder(dir);
  }
  for (const dir of [
    path,
    join(path, "Databases"),
    join(path, "WhatsApp", "Databases"),
    join(path, "Android", "media", "com.whatsapp", "WhatsApp", "Databases"),
  ]) {
    const database = await findMsgstore(dir);
    if (database) return androidInput(database, path);
  }
  throw new Error(
    `${path}: no WhatsApp backup found (Android: msgstore.db.crypt15 or msgstore.db, iPhone: ChatStorage.sqlite or an iTunes/Finder backup)`,
  );
}

/** Imports every chat of a WhatsApp backup (Android or iPhone). */
export async function importWhatsAppBackup(
  library: MessageLibrary,
  path: string,
  options: WhatsAppBackupOptions = {},
): Promise<WhatsAppBackupSummary> {
  const sourceId = options.sourceId ?? BACKUP_SOURCE_TYPE;
  const input = await locateBackup(path);
  let temp: string | undefined;
  try {
    let reader: BackupReader;
    if (input.platform === "android") {
      let database = input.database;
      if (input.encrypted) {
        const given = options.key ?? input.keyFile;
        if (!given) {
          throw new Error(
            input.database.endsWith(".crypt14")
              ? "a crypt14 backup needs the key file from the phone (/data/data/com.whatsapp/files/key): put it next to the backup or give its path as the key"
              : "the backup is encrypted: give the 64-digit key of the end-to-end encrypted backup",
          );
        }
        temp = join(library.root, ".allod", "tmp", `${randomUUID()}.db`);
        await decryptBackup(input.database, await readBackupKey(given), temp);
        database = temp;
      }
      reader = openAndroid(database, input.mediaRoots, readContacts(input.contacts));
    } else {
      reader = openIos(input.database, input.findMedia);
    }
    try {
      return await importChats(library, reader, sourceId, options);
    } finally {
      reader.close();
    }
  } finally {
    if (temp) await rm(temp, { force: true });
  }
}

async function importChats(
  library: MessageLibrary,
  reader: BackupReader,
  sourceId: string,
  options: WhatsAppBackupOptions,
): Promise<WhatsAppBackupSummary> {
  const me = options.me?.trim() || "Me";
  const zone = library.config.defaultTimezone;
  const chats = reader.chats();
  const summary: WhatsAppBackupSummary = { platform: reader.platform, chats: [], added: 0 };
  for (const [index, chat] of chats.entries()) {
    options.onProgress?.(index, chats.length, chat.title);
    const messages = await reader.messages(chat);
    if (messages.length === 0) continue;
    const known = new Set(messages.map((m) => m.keyId));
    const participants = new Set<string>([me]);
    const info: ChatInfo = {
      service: "whatsapp",
      title: chat.title,
      id: chat.jid,
      kind: chat.kind,
      ...(options.me ? { me: options.me } : {}),
    };
    // Media of messages the archive has complete is not copied again on every new backup.
    const complete = await library.complete(info);
    const incoming: IncomingMessage[] = [];
    let omitted = 0;
    try {
      for (const m of messages) {
        const message: IncomingMessage = {
          id: backupMessageId(chat.jid, m.keyId),
          time: isoTime(m.ms, zone),
        };
        if (m.system) {
          message.kind = "system";
          if (m.text) message.text = m.text;
          incoming.push(message);
          continue;
        }
        message.sender = m.fromMe ? me : (m.sender ?? "Unknown");
        if (m.fromMe) message.fromMe = true;
        participants.add(message.sender);
        if (m.text) message.text = m.text;
        if (m.reactions?.length)
          message.reactions = m.reactions.map((r) => ({
            emoji: r.emoji,
            ...(r.fromMe ? { sender: me, fromMe: true } : { sender: r.sender ?? "Unknown" }),
            ...(r.ms ? { time: isoTime(r.ms, zone) } : {}),
          }));
        if (m.quotedKeyId && m.quotedKeyId !== m.keyId && known.has(m.quotedKeyId))
          message.replyTo = backupMessageId(chat.jid, m.quotedKeyId);
        if (m.media && !complete(message.id)) {
          let file: StagedFile | undefined;
          if (m.media.path) {
            try {
              file = await library.stage(createReadStream(m.media.path));
            } catch {
              file = undefined;
            }
          }
          if (file) message.attachments = [{ name: m.media.name, file, kind: m.media.kind }];
          else {
            message.omitted = true;
            omitted++;
          }
        }
        incoming.push(message);
      }
    } catch (error) {
      for (const m of incoming) for (const a of m.attachments ?? []) await library.discard(a.file);
      throw error;
    }
    let matched = 0;
    const result = await library.importChat(
      { ...info, participants: [...participants] },
      incoming,
      sourceId,
      {
        reconcile: (existing, wanted, gone) => {
          const folded = foldIntoExisting(existing, wanted, {
            ...(options.me ? { me: options.me } : {}),
            gone,
          });
          matched = folded.matched;
          return folded.messages;
        },
      },
    );
    summary.chats.push({
      ...result,
      title: chat.title,
      messages: incoming.length,
      omitted,
      matched,
    });
    summary.added += result.added;
  }
  options.onProgress?.(chats.length, chats.length, "");
  return summary;
}
