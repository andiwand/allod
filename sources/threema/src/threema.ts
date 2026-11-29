// The threema-backup source: Threema's data backup from Android (Settings → Backups → Data
// backup), a ZIP protected with the backup password (AES), or the unpacked folder. Inside:
//
//   contacts.csv, groups.csv                      who is who
//   message_<IDENTITY>.csv                        one direct chat
//   group_message_<id>-<creator>.csv              one group chat (with a sender column)
//   message_media_<uid>, group_message_media_<uid>  the media of a message
//
// Columns are read by name (Threema adds columns over time); times may be epoch milliseconds or
// ISO text. Media metadata sits in the body as JSON (file name, MIME type, caption).

import { createReadStream, openAsBlob } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  type AttachmentKind,
  type ChatInfo,
  type ChatReport,
  type IncomingMessage,
  isoTime,
  type MessageLibrary,
  messageId,
  parseTime,
} from "@allod/messages-server";
import {
  BlobReader,
  type Entry,
  type FileEntry,
  Uint8ArrayWriter,
  ZipReader,
} from "@zip.js/zip.js";

export const SOURCE_TYPE = "threema-backup";

/** RFC 4180 CSV: quoted fields, doubled quotes, line breaks inside quotes. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const input = text.replace(/^\ufeff/, "");
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] as string;
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  const [header, ...data] = rows.filter((r) => r.length > 1 || r[0] !== "");
  if (!header) return [];
  return data.map((r) =>
    Object.fromEntries(header.map((h, i) => [h.trim().toLowerCase(), r[i] ?? ""])),
  );
}

/** A file in the backup, from the ZIP or from an unpacked folder. */
interface BackupFile {
  name: string;
  text(): Promise<string>;
  stream(): Promise<Readable>;
}

async function openBackup(
  path: string,
  password?: string,
): Promise<{ files: Map<string, BackupFile>; close: () => Promise<void> }> {
  const info = await stat(path);
  const files = new Map<string, BackupFile>();
  if (info.isDirectory()) {
    for (const name of await readdir(path)) {
      files.set(name, {
        name,
        text: () => readFile(join(path, name), "utf8"),
        stream: async () => createReadStream(join(path, name)),
      });
    }
    return { files, close: async () => {} };
  }
  // Read from the file as needed, not into memory: a backup with media can be gigabytes.
  const reader = new ZipReader(
    new BlobReader(await openAsBlob(path)),
    password ? { password } : {},
  );
  let entries: Entry[];
  try {
    entries = await reader.getEntries();
  } catch (error) {
    throw new Error(`${path}: not a ZIP file (${(error as Error).message})`);
  }
  if (entries.some((e) => e.encrypted) && !password) {
    throw new Error("this backup is protected: give the backup password");
  }
  const options = password ? { password } : {};
  const clear = (error: unknown) =>
    /password/i.test((error as Error).message)
      ? new Error("the backup password is wrong")
      : (error as Error);
  const read = async (entry: FileEntry) => {
    try {
      return await entry.getData(new Uint8ArrayWriter(), options);
    } catch (error) {
      throw clear(error);
    }
  };
  // Media streams as it is decrypted: a video can be larger than the memory there is.
  const stream = (entry: FileEntry) => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const out = Readable.fromWeb(readable as WebReadableStream<Uint8Array>);
    entry.getData(writable, options).catch((error: unknown) => out.destroy(clear(error)));
    return out;
  };
  for (const entry of entries) {
    if (entry.directory) continue;
    const name = entry.filename.split("/").at(-1) as string;
    files.set(name, {
      name,
      text: async () => new TextDecoder().decode(await read(entry as FileEntry)),
      stream: async () => stream(entry as FileEntry),
    });
  }
  return { files, close: () => reader.close() };
}

const truthy = (v: string | undefined) => v === "1" || v?.toLowerCase() === "true";

/** Epoch seconds or milliseconds, or ISO text (read in `zone` when it has no offset). */
export function timeOf(row: Record<string, string>, zone: string): number {
  for (const key of ["posted_at", "created_at", "modified_at"]) {
    const v = row[key]?.trim();
    if (!v) continue;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
    const t = parseTime(v, zone);
    if (t !== undefined) return t;
  }
  return 0;
}

interface MediaInfo {
  name?: string;
  mime?: string;
  caption?: string;
}

/** The JSON in a media message's body (short keys in newer versions, long in older). */
function mediaInfo(body: string): MediaInfo {
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    const str = (...keys: string[]) => {
      for (const k of keys) if (typeof j[k] === "string" && j[k]) return j[k] as string;
      return undefined;
    };
    const info: MediaInfo = {};
    const name = str("n", "fileName", "filename");
    const mime = str("m", "mimeType", "mime");
    const caption = str("c", "caption", "d");
    if (name) info.name = name;
    if (mime) info.mime = mime;
    if (caption) info.caption = caption;
    return info;
  } catch {
    return {};
  }
}

function kindOf(type: string, mime: string | undefined): AttachmentKind {
  const t = type.toUpperCase();
  if (t === "IMAGE") return "image";
  if (t === "VIDEO") return "video";
  if (t === "VOICEMESSAGE" || t === "AUDIO") return "voice";
  if (mime?.startsWith("image/")) return "image";
  if (mime?.startsWith("video/")) return "video";
  if (mime?.startsWith("audio/")) return "audio";
  return "document";
}

const EXT: Record<string, string> = { IMAGE: "jpg", VIDEO: "mp4", VOICEMESSAGE: "aac" };

const hashId = (chat: string, id: string) => messageId("threema", chat, id);

export interface ThreemaOptions {
  sourceId?: string;
  /** The backup password. */
  password?: string;
  /** Your own name in the chats (Threema's backup doesn't carry it). */
  me?: string;
  onProgress?: (done: number, total: number, title: string) => void;
}

export interface ThreemaSummary {
  chats: ChatReport[];
  added: number;
}

/** Imports a Threema data backup (ZIP with the backup password, or the unpacked folder). */
export async function importThreemaBackup(
  library: MessageLibrary,
  path: string,
  options: ThreemaOptions = {},
): Promise<ThreemaSummary> {
  const sourceId = options.sourceId ?? SOURCE_TYPE;
  const me = options.me?.trim() || "Me";
  const backup = await openBackup(path, options.password);
  try {
    const { files } = backup;
    const contacts = new Map<string, string>();
    const contactsFile = files.get("contacts.csv");
    if (contactsFile) {
      for (const c of parseCsv(await contactsFile.text())) {
        const name =
          [c.firstname, c.lastname].filter(Boolean).join(" ") ||
          c.nick_name ||
          c.nickname ||
          c.identity ||
          "";
        if (c.identity) contacts.set(c.identity, name.replace(/^~/, ""));
      }
    }
    const groups = new Map<string, { name: string; members: string[] }>();
    const groupsFile = files.get("groups.csv");
    if (groupsFile) {
      for (const g of parseCsv(await groupsFile.text())) {
        const key = [g.id, g.creator].filter(Boolean).join("-");
        groups.set(key, {
          name: g.groupname || g.name || key,
          members: (g.members ?? "").split(";").filter(Boolean),
        });
      }
    }
    const chatFiles = [...files.keys()]
      .filter((n) => /^(group_)?message_[^.]+\.csv$/.test(n))
      .sort();
    if (chatFiles.length === 0) throw new Error(`${path}: no chats found (message_*.csv)`);

    const zone = library.config.defaultTimezone;
    const summary: ThreemaSummary = { chats: [], added: 0 };
    for (const [index, fileName] of chatFiles.entries()) {
      const group = fileName.startsWith("group_");
      const key = fileName.replace(/^(group_)?message_/, "").replace(/\.csv$/, "");
      const title = group ? (groups.get(key)?.name ?? key) : (contacts.get(key) ?? key);
      options.onProgress?.(index, chatFiles.length, title);
      const rows = parseCsv(await (files.get(fileName) as BackupFile).text());
      const info: ChatInfo = {
        service: "threema",
        title,
        id: key,
        kind: group ? "group" : "direct",
        me,
      };
      // Media of messages the archive has complete is not read again.
      const complete = await library.complete(info);
      const participants = new Set<string>([me]);
      const incoming: IncomingMessage[] = [];
      let omitted = 0;
      try {
        for (const row of rows) {
          const uid = row.uid || row.apiid || "";
          const ms = timeOf(row, zone);
          if (!uid || !ms) continue;
          const type = (row.type ?? "TEXT").toUpperCase();
          if (["DATE_SEPARATOR", "GROUP_CALL_STATUS"].includes(type)) continue;
          const message: IncomingMessage = {
            id: hashId(key, row.apiid || uid),
            time: isoTime(ms, zone),
          };
          if (truthy(row.isstatusmessage) || type === "VOIP_STATUS") {
            message.kind = "system";
            message.text = type === "VOIP_STATUS" ? "📞 Call" : row.body || "Status";
            incoming.push(message);
            continue;
          }
          if (row.deleted_at) continue;
          if (truthy(row.isoutbox)) {
            message.fromMe = true;
            message.sender = me;
          } else {
            const identity = group ? row.identity || "" : key;
            message.sender = contacts.get(identity) ?? (identity || title);
            participants.add(message.sender);
          }
          if (row.edited_at) message.edited = true;
          if (row.quoted_message_apiid) message.replyTo = hashId(key, row.quoted_message_apiid);
          if (type === "TEXT") {
            if (row.body) message.text = row.body;
          } else if (type === "LOCATION") {
            const [lat, lon] = (row.body ?? "").split(",");
            message.text =
              lat && lon
                ? `📍 https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}`
                : "📍 Location";
          } else if (type === "BALLOT") {
            message.text = "📊 Poll";
          } else {
            const meta = mediaInfo(row.body ?? "");
            const caption = meta.caption ?? row.caption;
            if (caption) message.text = caption;
            if (complete(message.id)) {
              incoming.push(message);
              continue;
            }
            const media = files.get(`${group ? "group_" : ""}message_media_${uid}`);
            // A damaged file is left out, not the whole backup.
            const file = await media
              ?.stream()
              .then((stream) => library.stage(stream))
              .catch(() => undefined);
            if (file) {
              const name = meta.name ?? `threema-${uid}.${EXT[type] ?? "bin"}`;
              message.attachments = [{ name, file, kind: kindOf(type, meta.mime) }];
            } else {
              message.omitted = true;
              omitted++;
            }
          }
          incoming.push(message);
        }
      } catch (error) {
        for (const m of incoming)
          for (const a of m.attachments ?? []) await library.discard(a.file);
        throw error;
      }
      for (const m of group ? (groups.get(key)?.members ?? []) : [])
        participants.add(contacts.get(m) ?? m);
      const result = await library.importChat(
        { ...info, participants: [...participants] },
        incoming,
        sourceId,
      );
      summary.chats.push({ ...result, title, messages: incoming.length, omitted });
      summary.added += result.added;
    }
    options.onProgress?.(chatFiles.length, chatFiles.length, "");
    return summary;
  } finally {
    await backup.close();
  }
}
