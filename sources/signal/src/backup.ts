// The signal-backup source: Signal's on-device backup (Signal → Settings → Chats → Chat backups,
// Android and iPhone), the format Signal also uses for its own cloud backups. A folder
// "SignalBackups" with one or more snapshots ("signal-backup-<time>/": metadata, main, files)
// and the attachments in "files/<2 hex>/<name>". Opened with the account's recovery key (the
// "Account Entropy Pool", 64 letters and digits). See "signal-backup" in spec/sources.md.
//
// Keys (libsignal, account-keys/src/backup.rs and message-backup/src/key.rs):
//   backup key        = HKDF-SHA256(recovery key, info "20240801_SIGNAL_BACKUP_KEY", 32)
//   metadata key      = HKDF(backup key, info "20241011_SIGNAL_LOCAL_BACKUP_METADATA_KEY", 32)
//   backup id         = AES-256-CTR(metadata key, metadata's iv ‖ counter 0) of its encryptedId
//   message keys      = HKDF(backup key, info "20241007_SIGNAL_BACKUP_ENCRYPT_MESSAGE_BACKUP:" ‖
//                       backup id, 64): HMAC key, then AES key
// main = ["SBACKUP\x01" + varint + forward-secrecy data] ‖ IV ‖ AES-256-CBC(gzip(frames)) ‖
// HMAC-SHA256; frames are varint-length-delimited protobufs (Backup.proto): BackupInfo, then
// Frame{account, recipient, chat, chatItem, …}. An attachment's file is named
// hex(SHA-256(plaintextHash ‖ localKey)) and encrypted with its localKey (64 bytes: AES, HMAC) as
// Signal encrypts attachments: IV ‖ AES-256-CBC(padded) ‖ HMAC-SHA256.

import { createDecipheriv, createHash, createHmac, hkdfSync } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline, type Readable, Transform } from "node:stream";
import { gunzipSync } from "node:zlib";
import {
  type AttachmentKind,
  type ChatInfo,
  type ChatReport,
  type IncomingMessage,
  isoTime,
  type MessageLibrary,
  messageId,
  type StagedFile,
} from "@allod/messages-server";

export const BACKUP_SOURCE_TYPE = "signal-backup";

// ---------- keys ----------

/**
 * The recovery key as Signal shows it or as typed: 64 letters and digits, in groups or not, any
 * case. Signal shows the letter O as "#" and the digit 0 as "=" (they look alike in some fonts):
 * turned back here, as Signal does. Answers the bytes the keys come from (lower case), or throws.
 */
export function recoveryKey(typed: string): Buffer {
  const key = typed.replace(/[\s-]/g, "").replace(/#/g, "o").replace(/=/g, "0").toLowerCase();
  if (/[^0-9a-z]/.test(key))
    throw new Error(
      "the recovery key has a character that isn't a letter (a–z) or a digit; it is 64 of those",
    );
  if (key.length !== 64)
    throw new Error(
      `the recovery key is 64 letters and digits, this was ${key.length} (Signal shows it when backups are turned on)`,
    );
  return Buffer.from(key, "ascii");
}

const hkdf = (ikm: Buffer, info: Buffer | string, length: number) =>
  Buffer.from(hkdfSync("sha256", ikm, Buffer.alloc(0), info, length));

export function backupKey(entropy: Buffer): Buffer {
  return hkdf(entropy, "20240801_SIGNAL_BACKUP_KEY", 32);
}

/** The backup id of an account (its ACI, 16 bytes): for checks; a local backup carries its own. */
export function backupIdFor(key: Buffer, aci: Buffer): Buffer {
  return hkdf(key, Buffer.concat([Buffer.from("20241024_SIGNAL_BACKUP_ID:"), aci]), 16);
}

export function messageBackupKeys(key: Buffer, backupId: Buffer): { hmac: Buffer; aes: Buffer } {
  const both = hkdf(
    key,
    Buffer.concat([Buffer.from("20241007_SIGNAL_BACKUP_ENCRYPT_MESSAGE_BACKUP:"), backupId]),
    64,
  );
  return { hmac: both.subarray(0, 32), aes: both.subarray(32) };
}

/** The backup id from a snapshot's metadata file (Metadata{version, backupId{iv, encryptedId}}). */
export function backupIdFromMetadata(key: Buffer, metadata: Buffer): Buffer {
  const m = fields(metadata);
  const version = Number(varintOf(m, 1) ?? 0);
  if (version > 1)
    throw new Error(`this backup is of a newer kind (version ${version}) than Allod reads`);
  const encrypted = bytesOf(m, 2);
  if (!encrypted) throw new Error("the backup's metadata has no backup id");
  const e = fields(encrypted);
  const iv = bytesOf(e, 1);
  const id = bytesOf(e, 2);
  if (iv?.length !== 12 || !id) throw new Error("the backup's metadata is damaged");
  const metadataKey = hkdf(key, "20241011_SIGNAL_LOCAL_BACKUP_METADATA_KEY", 32);
  const decipher = createDecipheriv(
    "aes-256-ctr",
    metadataKey,
    Buffer.concat([iv, Buffer.alloc(4)]),
  );
  return Buffer.concat([decipher.update(id), decipher.final()]);
}

const MAGIC = Buffer.from("SBACKUP\x01", "latin1");
/** The most a snapshot's main file may unpack to (its media are files of their own). */
const MAX_MAIN = 2 * 1024 * 1024 * 1024 - 1;
/** The version of Backup.proto read here; a newer one may mean something else. */
const BACKUP_VERSION = 1n;

/** The frames of a snapshot's main file, decrypted, checked and unpacked. */
export function openMain(main: Buffer, keys: { hmac: Buffer; aes: Buffer }): Buffer[] {
  let body = main;
  // A forward-secrecy prefix (Signal's cloud backups): skipped, the rest is the same.
  if (body.subarray(0, 8).equals(MAGIC)) {
    const [length, at] = readVarint(body, 8);
    body = body.subarray(at + Number(length));
  }
  if (body.length < 16 + 16 + 32) throw new Error("the backup is too short");
  const mac = createHmac("sha256", keys.hmac).update(body.subarray(0, -32)).digest();
  if (!mac.equals(body.subarray(-32)))
    throw new Error("the recovery key doesn't open this backup (or the backup is damaged)");
  const decipher = createDecipheriv("aes-256-cbc", keys.aes, body.subarray(0, 16));
  const zipped = Buffer.concat([decipher.update(body.subarray(16, -32)), decipher.final()]);
  // Chats are text: a backup that unpacks to more than this is damaged, not big.
  let plain: Buffer;
  try {
    plain = gunzipSync(zipped, { maxOutputLength: MAX_MAIN });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE")
      throw new Error("the backup unpacks to far more than chats take; is it damaged?");
    throw error;
  }
  const frames: Buffer[] = [];
  let at = 0;
  while (at < plain.length) {
    const [length, next] = readVarint(plain, at);
    frames.push(plain.subarray(next, next + Number(length)));
    at = next + Number(length);
  }
  return frames;
}

// ---------- protobuf, as far as needed ----------

/** A message's fields by number: varints as bigint, length-delimited as Buffer. */
export type Fields = Map<number, (bigint | Buffer)[]>;

function readVarint(b: Buffer, start: number): [bigint, number] {
  let value = 0n;
  let shift = 0n;
  let at = start;
  for (;;) {
    if (at >= b.length) throw new Error("the backup is damaged (a number runs off its end)");
    const byte = b[at++] as number;
    value |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return [value, at];
    shift += 7n;
    if (shift > 70n) throw new Error("the backup is damaged (a number too long)");
  }
}

export function fields(b: Buffer): Fields {
  const out: Fields = new Map();
  let at = 0;
  while (at < b.length) {
    const [tag, next] = readVarint(b, at);
    at = next;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    let value: bigint | Buffer;
    if (wire === 0) {
      [value, at] = readVarint(b, at);
    } else if (wire === 2) {
      const [length, start] = readVarint(b, at);
      value = b.subarray(start, start + Number(length));
      at = start + Number(length);
    } else if (wire === 1) {
      value = b.readBigUInt64LE(at);
      at += 8;
    } else if (wire === 5) {
      value = BigInt(b.readUInt32LE(at));
      at += 4;
    } else {
      throw new Error(`the backup is damaged (wire type ${wire})`);
    }
    const list = out.get(field);
    if (list) list.push(value);
    else out.set(field, [value]);
  }
  return out;
}

const bytesOf = (f: Fields, n: number): Buffer | undefined => {
  const v = f.get(n)?.at(-1);
  return Buffer.isBuffer(v) ? v : undefined;
};
const allOf = (f: Fields, n: number): Buffer[] =>
  (f.get(n) ?? []).filter((v): v is Buffer => Buffer.isBuffer(v));
const varintOf = (f: Fields, n: number): bigint | undefined => {
  const v = f.get(n)?.at(-1);
  return typeof v === "bigint" ? v : undefined;
};
const textOf = (f: Fields, n: number): string | undefined => bytesOf(f, n)?.toString("utf8");
const sub = (f: Fields, n: number): Fields | undefined => {
  const b = bytesOf(f, n);
  return b ? fields(b) : undefined;
};

// ---------- what the backup holds ----------

interface Recipient {
  kind: "contact" | "group" | "self" | "other";
  name: string;
  /** A stable id at Signal: the contact's ACI (as a UUID), or a hash of the group's master key. */
  id?: string;
}

const uuid = (b: Buffer) => {
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

const joined = (...parts: (string | undefined)[]) =>
  parts
    .map((p) => p?.trim())
    .filter(Boolean)
    .join(" ");

/** A contact's name as Signal shows it: the nickname, the name in the phone's contacts, the profile. */
function contactName(c: Fields): string {
  const nickname = sub(c, 16);
  return (
    (nickname && joined(textOf(nickname, 1), textOf(nickname, 2))) ||
    joined(textOf(c, 18), textOf(c, 19)) ||
    textOf(c, 20) ||
    joined(textOf(c, 11), textOf(c, 12)) ||
    (varintOf(c, 4) ? `+${varintOf(c, 4)}` : "") ||
    textOf(c, 3) ||
    "Unknown"
  );
}

function recipientOf(r: Fields): [bigint, Recipient] | undefined {
  const id = varintOf(r, 1);
  if (id === undefined) return undefined;
  const contact = sub(r, 2);
  if (contact) {
    const aci = bytesOf(contact, 1);
    return [
      id,
      {
        kind: "contact",
        name: contactName(contact),
        ...(aci?.length === 16 ? { id: uuid(aci) } : {}),
      },
    ];
  }
  const group = sub(r, 3);
  if (group) {
    const snapshot = sub(group, 5);
    const title = snapshot ? sub(snapshot, 2) : undefined;
    const masterKey = bytesOf(group, 1);
    return [
      id,
      {
        kind: "group",
        name: (title && textOf(title, 1)?.trim()) || "Group",
        ...(masterKey
          ? { id: `group-${createHash("sha256").update(masterKey).digest("hex").slice(0, 32)}` }
          : {}),
      },
    ];
  }
  if (r.has(5)) return [id, { kind: "self", name: "" }];
  return [id, { kind: "other", name: "" }];
}

interface Pointer {
  contentType?: string;
  fileName?: string;
  size?: number;
  localKey?: Buffer;
  plaintextHash?: Buffer;
}

function pointerOf(p: Fields): Pointer {
  const out: Pointer = {};
  const contentType = textOf(p, 4);
  if (contentType) out.contentType = contentType;
  const fileName = textOf(p, 7);
  if (fileName) out.fileName = fileName;
  const locator = sub(p, 13);
  if (locator) {
    const size = varintOf(locator, 3);
    if (size !== undefined) out.size = Number(size);
    const localKey = bytesOf(locator, 9);
    if (localKey?.length === 64) out.localKey = localKey;
    const hash = bytesOf(locator, 10);
    if (hash?.length) out.plaintextHash = hash;
  }
  return out;
}

const VOICE = 1n;

function kindOf(p: Pointer, flag: bigint | undefined, sticker: boolean): AttachmentKind {
  if (sticker) return "sticker";
  const type = p.contentType ?? "";
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("audio/")) return flag === VOICE ? "voice" : "audio";
  return "document";
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "audio/aac": "aac",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "application/pdf": "pdf",
  "text/x-signal-plain": "txt",
};

function fileName(p: Pointer, fallback: string): string {
  if (p.fileName) return p.fileName.replace(/[/\\\0]/g, "_");
  const ext = EXTENSIONS[p.contentType ?? ""];
  return ext ? `${fallback}.${ext}` : fallback;
}

/** Where an attachment's file is in the backup, if it has one there. */
function attachmentPath(files: string, p: Pointer): string | undefined {
  if (!p.localKey || !p.plaintextHash) return undefined;
  const name = createHash("sha256")
    .update(Buffer.concat([p.plaintextHash, p.localKey]))
    .digest("hex");
  return join(files, name.slice(0, 2), name);
}

/**
 * An attachment's plaintext, as a stream: the MAC checked first (a wrong key or a damaged file
 * must not end up in the archive), then decrypted, its padding cut to its size.
 */
export async function attachmentPlain(path: string, p: Pointer): Promise<Readable> {
  const key = p.localKey as Buffer;
  const { size } = await stat(path);
  if (size < 16 + 16 + 32) throw new Error("attachment too short");
  const mac = createHmac("sha256", key.subarray(32));
  for await (const chunk of createReadStream(path, { end: size - 33 })) mac.update(chunk as Buffer);
  const expected = Buffer.alloc(32);
  const iv = Buffer.alloc(16);
  const handle = await open(path, "r");
  try {
    await handle.read(expected, 0, 32, size - 32);
    await handle.read(iv, 0, 16, 0);
  } finally {
    await handle.close();
  }
  if (!mac.digest().equals(expected)) throw new Error("attachment doesn't match its key");
  const decipher = createDecipheriv("aes-256-cbc", key.subarray(0, 32), iv);
  let left = p.size ?? Number.POSITIVE_INFINITY;
  const cut = new Transform({
    transform(chunk: Buffer, _e, done) {
      const take = chunk.subarray(0, Math.max(0, Math.min(chunk.length, left)));
      left -= take.length;
      done(null, take);
    },
  });
  return pipeline(createReadStream(path, { start: 16, end: size - 33 }), decipher, cut, () => {});
}

// ---------- finding the backup ----------

/**
 * The newest snapshot in a folder: the SignalBackups folder itself, a folder holding it, or a
 * snapshot folder. Answers the snapshot and the attachments' folder.
 */
export async function findSnapshot(folder: string): Promise<{ snapshot: string; files: string }> {
  const isSnapshot = async (dir: string) =>
    (await stat(join(dir, "main")).catch(() => undefined))?.isFile() &&
    (await stat(join(dir, "metadata")).catch(() => undefined))?.isFile();
  const look = async (dir: string, depth: number): Promise<string | undefined> => {
    if (await isSnapshot(dir)) return dir;
    if (depth === 0) return undefined;
    const names = (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "files")
      .map((e) => e.name)
      // Snapshots are named by time: the newest last.
      .sort()
      .reverse();
    for (const name of names) {
      const found = await look(join(dir, name), depth - 1);
      if (found) return found;
    }
    return undefined;
  };
  const snapshot = await look(folder, 3);
  if (!snapshot)
    throw new Error(
      "no Signal backup here: the SignalBackups folder holds signal-backup-…/ with main and metadata",
    );
  return { snapshot, files: join(snapshot, "..", "files") };
}

// ---------- the import ----------

export interface SignalBackupOptions {
  sourceId?: string;
  /** The recovery key (64 letters and digits). */
  key: string;
  /** Import only chats whose names contain this (case-insensitive). */
  only?: string;
  onProgress?: (done: number, total: number, title: string) => void;
}

export interface SignalBackupSummary {
  chats: ChatReport[];
  added: number;
}

interface Item {
  f: Fields;
  dateSent: number;
}

/** Imports every chat of a Signal backup into the archive. */
export async function importSignalBackup(
  library: MessageLibrary,
  folder: string,
  options: SignalBackupOptions,
): Promise<SignalBackupSummary> {
  const sourceId = options.sourceId ?? BACKUP_SOURCE_TYPE;
  const { snapshot, files } = await findSnapshot(folder);
  const key = backupKey(recoveryKey(options.key));
  const backupId = backupIdFromMetadata(key, await readFile(join(snapshot, "metadata")));
  const frames = openMain(await readFile(join(snapshot, "main")), messageBackupKeys(key, backupId));

  // Frame 0 is BackupInfo; then the account, recipients, chats and their items, in order.
  const version = frames[0] ? varintOf(fields(frames[0]), 1) : undefined;
  if (version === undefined || version > BACKUP_VERSION)
    throw new Error(
      `this Signal backup is of a newer kind (version ${version ?? "unknown"}) than Allod reads; an update of Allod reads it`,
    );
  const recipients = new Map<bigint, Recipient>();
  const chats = new Map<bigint, bigint>();
  const items = new Map<bigint, Item[]>();
  let me = "Me";
  for (const frame of frames.slice(1)) {
    const f = fields(frame);
    const account = sub(f, 1);
    if (account) {
      me = joined(textOf(account, 4), textOf(account, 5)) || me;
      continue;
    }
    const recipient = sub(f, 2);
    if (recipient) {
      const r = recipientOf(recipient);
      if (r) recipients.set(r[0], r[1]);
      continue;
    }
    const chat = sub(f, 3);
    if (chat) {
      const id = varintOf(chat, 1);
      const recipientId = varintOf(chat, 2);
      if (id !== undefined && recipientId !== undefined) chats.set(id, recipientId);
      continue;
    }
    const item = sub(f, 4);
    if (item) {
      const chatId = varintOf(item, 1);
      if (chatId === undefined) continue;
      const list = items.get(chatId) ?? [];
      list.push({ f: item, dateSent: Number(varintOf(item, 3) ?? 0) });
      items.set(chatId, list);
    }
  }
  for (const r of recipients.values()) if (r.kind === "self") r.name = me;

  const zone = library.config.defaultTimezone;
  const summary: SignalBackupSummary = { chats: [], added: 0 };
  const chosen = [...chats.entries()]
    .map(([chatId, recipientId]) => ({ chatId, recipient: recipients.get(recipientId) }))
    .filter(
      (c): c is { chatId: bigint; recipient: Recipient } =>
        c.recipient !== undefined &&
        c.recipient.kind !== "other" &&
        (items.get(c.chatId)?.length ?? 0) > 0,
    )
    .map((c) => ({
      ...c,
      title: c.recipient.kind === "self" ? "Note to Self" : c.recipient.name,
    }))
    .filter((c) => !options.only || c.title.toLowerCase().includes(options.only.toLowerCase()));

  for (const [index, { chatId, recipient, title }] of chosen.entries()) {
    options.onProgress?.(index, chosen.length, title);
    const chatKey = recipient.id ?? (recipient.kind === "self" ? "self" : title);
    const info: ChatInfo = {
      service: "signal",
      title,
      id: recipient.id ?? chatKey,
      kind: recipient.kind === "group" ? "group" : "direct",
      me,
    };
    const list = items.get(chatId) ?? [];
    // A message's id: the chat, its author and when it was sent (unique in a chat at Signal).
    const idOf = (author: bigint | undefined, dateSent: number) =>
      messageId("signal", chatKey, recipients.get(author ?? -1n)?.id ?? String(author), dateSent);
    // Replies name the message by its author and when it was sent.
    const bySent = new Map<string, string>();
    for (const { f, dateSent } of list) {
      const author = varintOf(f, 2);
      bySent.set(`${author}:${dateSent}`, idOf(author, dateSent));
    }
    const complete = await library.complete(info);
    const participants = new Set<string>();
    const incoming: IncomingMessage[] = [];
    let omitted = 0;

    for (const { f, dateSent } of list) {
      const author = varintOf(f, 2);
      const message: IncomingMessage = {
        id: idOf(author, dateSent),
        time: isoTime(dateSent, zone),
      };
      const update = sub(f, 15);
      if (update) {
        const text =
          update.has(7) || update.has(8)
            ? "📞 Call"
            : update.has(2)
              ? "The group was changed"
              : undefined;
        if (!text) continue;
        message.kind = "system";
        message.text = text;
        incoming.push(message);
        continue;
      }
      // Deleted for everyone, payments, badges: nothing to keep.
      if (f.has(14) || f.has(22) || f.has(16) || f.has(17)) continue;
      if (f.has(9)) {
        message.fromMe = true;
        message.sender = me;
      } else {
        const from = recipients.get(author ?? -1n);
        message.sender =
          from?.kind === "self"
            ? me
            : (from?.name ?? (recipient.kind === "group" ? "Unknown" : title));
        if (from?.kind === "self") message.fromMe = true;
      }
      if ((f.get(6)?.length ?? 0) > 0) message.edited = true;

      const pointers: { p: Pointer; flag: bigint | undefined; sticker: boolean }[] = [];
      let longText: Pointer | undefined;
      const standard = sub(f, 11);
      if (standard) {
        const text = sub(standard, 2);
        const body = text ? textOf(text, 1) : undefined;
        if (body) message.text = body;
        const quote = sub(standard, 1);
        const target = quote ? varintOf(quote, 1) : undefined;
        const quoted =
          quote && target !== undefined
            ? bySent.get(`${varintOf(quote, 2)}:${Number(target)}`)
            : undefined;
        if (quoted) message.replyTo = quoted;
        for (const a of allOf(standard, 3)) {
          const attachment = fields(a);
          const pointer = sub(attachment, 1);
          if (pointer)
            pointers.push({ p: pointerOf(pointer), flag: varintOf(attachment, 2), sticker: false });
        }
        const long = sub(standard, 5);
        if (long) longText = pointerOf(long);
      }
      const sticker = sub(f, 13);
      if (sticker) {
        const s = sub(sticker, 1);
        const emoji = s ? textOf(s, 4) : undefined;
        const data = s ? sub(s, 5) : undefined;
        if (data) pointers.push({ p: pointerOf(data), flag: undefined, sticker: true });
        else if (emoji) message.text = emoji;
      }
      const contact = sub(f, 12);
      if (contact) {
        const card = sub(contact, 1);
        const name = card ? sub(card, 1) : undefined;
        message.text = `👤 ${(name && joined(textOf(name, 1), textOf(name, 5), textOf(name, 2))) || "Contact"}`;
      }
      const viewOnce = sub(f, 18);
      if (viewOnce) {
        const attachment = sub(viewOnce, 1);
        const pointer = attachment ? sub(attachment, 1) : undefined;
        if (pointer) pointers.push({ p: pointerOf(pointer), flag: undefined, sticker: false });
        else message.omitted = true;
      }
      const storyReply = sub(f, 19);
      if (storyReply) {
        const reply = sub(storyReply, 1);
        const text = reply ? sub(reply, 1) : undefined;
        const said = (text && textOf(text, 1)) || textOf(storyReply, 2);
        if (said) message.text = said;
      }
      const poll = sub(f, 20);
      if (poll) {
        const options = allOf(poll, 3).map((o) => textOf(fields(o), 1) ?? "");
        message.text = [`📊 ${textOf(poll, 1) ?? ""}`, ...options.map((o) => `• ${o}`)].join("\n");
      }
      // Reactions: in a standard message field 6, in a contact, sticker or view-once one 2;
      // Reaction{emoji 1, author 2, sent 3, sortOrder 4}.
      const reacted = [
        ...(standard ? allOf(standard, 6) : []),
        ...[contact, sticker, viewOnce].flatMap((m) => (m ? allOf(m, 2) : [])),
      ]
        .map(fields)
        .map((r) => ({
          emoji: textOf(r, 1) ?? "",
          author: varintOf(r, 2),
          sent: varintOf(r, 3),
          order: varintOf(r, 4) ?? 0n,
        }))
        .filter((r) => r.emoji)
        .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
      if (reacted.length)
        message.reactions = reacted.map((r) => {
          const by = recipients.get(r.author ?? -1n);
          const mine = by?.kind === "self";
          return {
            emoji: r.emoji,
            sender: mine ? me : (by?.name ?? (recipient.kind === "group" ? "Unknown" : title)),
            ...(mine ? { fromMe: true } : {}),
            ...(r.sent ? { time: isoTime(Number(r.sent), zone) } : {}),
          };
        });

      const done = complete(message.id);
      // A long text is in a file of its own: it replaces the cut-off text.
      if (longText && !done) {
        const path = attachmentPath(files, longText);
        if (path) {
          try {
            const chunks: Buffer[] = [];
            for await (const c of await attachmentPlain(path, longText)) chunks.push(c as Buffer);
            message.text = Buffer.concat(chunks).toString("utf8");
          } catch {}
        }
      }
      const attachments: NonNullable<IncomingMessage["attachments"]> = [];
      if (!done) {
        for (const [i, { p, flag, sticker: isSticker }] of pointers.entries()) {
          const path = attachmentPath(files, p);
          let file: StagedFile | undefined;
          if (path) {
            try {
              file = await library.stage(await attachmentPlain(path, p));
              // The content must be what the sender sent (its hash is in the backup).
              if (p.plaintextHash && file.sha256 !== p.plaintextHash.toString("hex")) {
                await library.discard(file);
                file = undefined;
              }
            } catch {
              file = undefined;
            }
          }
          if (file) {
            attachments.push({
              name: fileName(p, `signal-${message.id}-${i}`),
              file,
              kind: kindOf(p, flag, isSticker),
            });
          } else {
            message.omitted = true;
          }
        }
      }
      if (attachments.length) message.attachments = attachments;
      if (!message.text && !attachments.length && !message.omitted && !done) continue;
      if (message.omitted) omitted++;
      if (message.sender) participants.add(message.sender);
      incoming.push(message);
    }
    // Nothing kept (only updates left out): no chat for it.
    if (!incoming.length) continue;
    const result = await library.importChat(
      { ...info, participants: [...participants] },
      incoming,
      sourceId,
    );
    summary.chats.push({ ...result, title, messages: incoming.length, omitted });
    summary.added += result.added;
  }
  options.onProgress?.(chosen.length, chosen.length, "");
  return summary;
}
