// The signal-desktop source: reads Signal Desktop's data folder (the encrypted database
// sql/db.sqlite and attachments.noindex/) and imports every conversation into the Messages
// archive. See "signal-desktop" in spec/sources.md.
//
// The database key is in config.json: plain ("key", older versions) or encrypted with the
// operating system's secret store ("encryptedKey", Electron safeStorage): on macOS with the
// Keychain item "Signal Safe Storage", on Linux with libsecret or the fixed fallback password.
// Attachments of newer versions are encrypted on disk too, each with its own key.

import { execFile } from "node:child_process";
import { createDecipheriv, createHmac, pbkdf2Sync } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pipeline, Readable, Transform } from "node:stream";
import { promisify } from "node:util";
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
import Database from "better-sqlite3-multiple-ciphers";

const run = promisify(execFile);

export const SOURCE_TYPE = "signal-desktop";

/** Signal Desktop's data folder on each system. */
export function defaultSignalFolder(): string {
  const home = process.env.HOME ?? "";
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "Signal");
  if (process.platform === "win32") return join(process.env.APPDATA ?? "", "Signal");
  return join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "Signal");
}

/** Decrypts a Chromium/Electron safeStorage value ("v10…"/"v11…" + AES-128-CBC). */
export function decryptSafeStorage(
  encrypted: Buffer,
  password: string,
  iterations: number,
): string {
  const prefix = encrypted.subarray(0, 3).toString("latin1");
  if (prefix !== "v10" && prefix !== "v11")
    throw new Error(`unknown key format ${JSON.stringify(prefix)}`);
  const key = pbkdf2Sync(password, "saltysalt", iterations, 16, "sha1");
  const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
  return Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()]).toString("utf8");
}

/** The database key: given, plain in config.json, or decrypted with the system's secret store. */
export async function signalKey(folder: string, given?: string): Promise<string> {
  if (given) return given.trim().replace(/^x'|'$/g, "");
  const config = JSON.parse(await readFile(join(folder, "config.json"), "utf8")) as {
    key?: string;
    encryptedKey?: string;
  };
  if (config.key) return config.key;
  if (!config.encryptedKey) throw new Error("config.json has no key");
  const encrypted = Buffer.from(config.encryptedKey, "hex");
  const attempts: { password: () => Promise<string>; iterations: number }[] = [];
  if (process.platform === "darwin") {
    attempts.push({
      password: async () =>
        (
          await run("security", ["find-generic-password", "-ws", "Signal Safe Storage"])
        ).stdout.trim(),
      iterations: 1003,
    });
  } else if (process.platform === "linux") {
    for (const app of ["Signal", "signal"]) {
      attempts.push({
        password: async () =>
          (await run("secret-tool", ["lookup", "application", app])).stdout.trim(),
        iterations: 1,
      });
    }
    attempts.push({ password: async () => "peanuts", iterations: 1 });
  }
  for (const attempt of attempts) {
    try {
      const key = decryptSafeStorage(encrypted, await attempt.password(), attempt.iterations);
      if (/^[0-9a-f]{64}$/i.test(key)) return key;
    } catch {}
  }
  throw new Error(
    "can't decrypt Signal's database key here; run this on the computer where Signal Desktop is installed, or give the key (64 hex digits) with --key",
  );
}

export function openSignalDatabase(path: string, key: string): Database.Database {
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error("the database key is not 64 hex digits");
  const db = new Database(path, { readonly: true, fileMustExist: true });
  db.pragma("cipher='sqlcipher'");
  db.pragma("legacy=4");
  db.pragma(`key="x'${key}'"`);
  try {
    db.prepare("SELECT count(*) FROM sqlite_master").get();
  } catch {
    db.close();
    throw new Error("the database key doesn't fit (wrong key, or not a Signal database)");
  }
  return db;
}

interface Conversation {
  id: string;
  type: "private" | "group";
  name?: string;
  profileName?: string;
  profileFamilyName?: string;
  profileFullName?: string;
  systemGivenName?: string;
  e164?: string;
  serviceId?: string;
  uuid?: string;
  groupId?: string;
}

interface SignalAttachment {
  path?: string;
  contentType?: string;
  fileName?: string;
  size?: number;
  flags?: number;
  version?: number;
  localKey?: string;
}

interface SignalMessage {
  id: string;
  type?: string;
  body?: string;
  sent_at?: number;
  timestamp?: number;
  conversationId?: string;
  sourceServiceId?: string;
  sourceUuid?: string;
  source?: string;
  attachments?: SignalAttachment[];
  sticker?: { data?: SignalAttachment; emoji?: string };
  quote?: { id?: number };
  editHistory?: unknown[];
  isErased?: boolean;
  deletedForEveryone?: boolean;
}

const VOICE_FLAG = 1;

function displayName(c: Conversation | undefined): string {
  if (!c) return "Unknown";
  return (
    c.name ||
    c.profileFullName ||
    [c.profileName, c.profileFamilyName].filter(Boolean).join(" ") ||
    c.systemGivenName ||
    c.e164 ||
    "Unknown"
  );
}

function kindOf(a: SignalAttachment, sticker = false): AttachmentKind {
  if (sticker) return "sticker";
  const type = a.contentType ?? "";
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("audio/")) return (a.flags ?? 0) & VOICE_FLAG ? "voice" : "audio";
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
};

function fileName(a: SignalAttachment, fallback: string): string {
  if (a.fileName) return a.fileName;
  const ext = EXTENSIONS[a.contentType ?? ""];
  return ext ? `${fallback}.${ext}` : fallback;
}

/**
 * Reads an attachment from disk: as it is (older versions), or decrypted (version 2: IV,
 * AES-256-CBC, HMAC-SHA256 with the attachment's localKey; padding cut to its size).
 */
export async function attachmentStream(path: string, a: SignalAttachment): Promise<Readable> {
  if (!(a.version === 2 && a.localKey)) return createReadStream(path);
  const keys = Buffer.from(a.localKey, "base64");
  if (keys.length !== 64) throw new Error("attachment key has the wrong length");
  const aesKey = keys.subarray(0, 32);
  const macKey = keys.subarray(32);
  const { size } = await stat(path);
  if (size < 16 + 16 + 32) throw new Error("attachment too short");
  // Check the MAC first: a wrong key or a damaged file must not end up in the archive.
  const mac = createHmac("sha256", macKey);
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
  const decipher = createDecipheriv("aes-256-cbc", aesKey, iv);
  let left = a.size ?? Number.POSITIVE_INFINITY;
  const cut = new Transform({
    transform(chunk: Buffer, _e, done) {
      const take = chunk.subarray(0, Math.max(0, Math.min(chunk.length, left)));
      left -= take.length;
      done(null, take);
    },
  });
  // pipeline, not pipe: a read or padding error must fail the stream the caller reads.
  return pipeline(createReadStream(path, { start: 16, end: size - 33 }), decipher, cut, () => {});
}

/** `path` (from the database) below `dir`, or undefined when it would leave it. */
function inside(dir: string, path: string): string | undefined {
  const full = resolve(dir, path);
  const rel = relative(resolve(dir), full);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? full : undefined;
}

const hashId = (id: string) => messageId("signal", id);

/**
 * The message types kept: messages, calls and group changes. The rest (key changes, safety
 * numbers, profile updates, timers, stories, …) is not worth keeping in an archive.
 */
const KEPT = new Set(["incoming", "outgoing", "call-history", "group-v2-change"]);

export interface SignalOptions {
  sourceId?: string;
  /** The database key (64 hex digits), if config.json's can't be decrypted here. */
  key?: string;
  /** Import only conversations whose names contain this (case-insensitive). */
  only?: string;
  onProgress?: (done: number, total: number, title: string) => void;
}

export interface SignalSummary {
  chats: ChatReport[];
  added: number;
}

/** Imports every conversation of a Signal Desktop data folder. */
export async function importSignalDesktop(
  library: MessageLibrary,
  folder: string,
  options: SignalOptions = {},
): Promise<SignalSummary> {
  const sourceId = options.sourceId ?? SOURCE_TYPE;
  const key = await signalKey(folder, options.key);
  const db = openSignalDatabase(join(folder, "sql", "db.sqlite"), key);
  try {
    const conversations = (
      db.prepare("SELECT json FROM conversations").all() as { json: string }[]
    ).map((r) => JSON.parse(r.json) as Conversation);
    const byService = new Map<string, Conversation>();
    for (const c of conversations) {
      for (const id of [c.serviceId, c.uuid, c.e164]) if (id) byService.set(id, c);
    }
    const ourRow = db.prepare("SELECT json FROM items WHERE id = 'uuid_id'").get() as
      | { json: string }
      | undefined;
    const ourAci = ourRow
      ? (String((JSON.parse(ourRow.json) as { value?: string }).value ?? "").split(".")[0] ?? "")
      : "";
    const ourName = ourAci ? displayName(byService.get(ourAci)) : "Me";
    const messageStmt = db.prepare(
      "SELECT json FROM messages WHERE conversationId = ? ORDER BY sent_at, received_at",
    );

    const zone = library.config.defaultTimezone;
    const summary: SignalSummary = { chats: [], added: 0 };
    const chosen = conversations.filter(
      (c) =>
        (c.type === "private" || c.type === "group") &&
        (!options.only || displayName(c).toLowerCase().includes(options.only.toLowerCase())),
    );
    for (const [index, conv] of chosen.entries()) {
      const rows = messageStmt.all(conv.id) as { json: string }[];
      if (rows.length === 0) continue;
      const title = conv.id === byService.get(ourAci)?.id ? "Note to Self" : displayName(conv);
      options.onProgress?.(index, chosen.length, title);
      const messages = rows.map((r) => JSON.parse(r.json) as SignalMessage);
      const idBySent = new Map<number, string>();
      for (const m of messages) if (m.sent_at) idBySent.set(m.sent_at, hashId(m.id));

      const info: ChatInfo = {
        service: "signal",
        title,
        id: conv.groupId ?? conv.serviceId ?? conv.uuid ?? conv.id,
        kind: conv.type === "group" ? "group" : "direct",
        me: ourName,
      };
      // Attachments of messages the archive has complete are not decrypted again on every run.
      const complete = await library.complete(info);
      const participants = new Set<string>();
      const incoming: IncomingMessage[] = [];
      let omitted = 0;
      for (const m of messages) {
        if (m.isErased || m.deletedForEveryone || !KEPT.has(m.type ?? "")) continue;
        const ms = m.sent_at ?? m.timestamp ?? 0;
        const message: IncomingMessage = {
          id: hashId(m.id),
          time: isoTime(ms, zone),
        };
        if (m.type === "call-history") {
          message.kind = "system";
          message.text = "📞 Call";
          incoming.push(message);
          continue;
        }
        if (m.type === "group-v2-change") {
          message.kind = "system";
          message.text = "The group was changed";
          incoming.push(message);
          continue;
        }
        if (m.type === "outgoing") {
          message.fromMe = true;
          message.sender = ourName;
        } else {
          const from = byService.get(m.sourceServiceId ?? m.sourceUuid ?? m.source ?? "");
          message.sender = from
            ? displayName(from)
            : conv.type === "private"
              ? displayName(conv)
              : "Unknown";
        }
        participants.add(message.sender as string);
        if (m.body) message.text = m.body;
        if (m.sticker?.emoji && !m.body) message.text = m.sticker.emoji;
        if ((m.editHistory?.length ?? 0) > 1) message.edited = true;
        const quoted = m.quote?.id !== undefined ? idBySent.get(m.quote.id) : undefined;
        if (quoted) message.replyTo = quoted;

        const files: { a: SignalAttachment; base: string; sticker: boolean }[] = complete(
          message.id,
        )
          ? []
          : [
              ...(m.attachments ?? []).map((a) => ({
                a,
                base: "attachments.noindex",
                sticker: false,
              })),
              ...(m.sticker?.data?.path
                ? [{ a: m.sticker.data, base: "stickers.noindex", sticker: true }]
                : []),
            ];
        const attachments: NonNullable<IncomingMessage["attachments"]> = [];
        for (const [i, { a, base, sticker }] of files.entries()) {
          let file: StagedFile | undefined;
          const path = a.path ? inside(join(folder, base), a.path) : undefined;
          if (path) {
            try {
              file = await library.stage(await attachmentStream(path, a));
            } catch {
              file = undefined;
            }
          }
          if (file) {
            attachments.push({
              name: fileName(a, `signal-${hashId(m.id)}-${i}`),
              file,
              kind: kindOf(a, sticker),
            });
          } else {
            message.omitted = true;
          }
        }
        if (attachments.length) message.attachments = attachments;
        // Nothing to show (a payment, a story reply without text, …).
        if (!message.text && !attachments.length && !message.omitted && !complete(message.id))
          continue;
        if (message.omitted) omitted++;
        incoming.push(message);
      }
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
  } finally {
    db.close();
  }
}

/** For tests and tools: a Readable from a Buffer. */
export const bufferStream = (b: Buffer) => Readable.from([b]);
