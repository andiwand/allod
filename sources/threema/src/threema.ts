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

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import type {
  AttachmentKind,
  ChatImportResult,
  IncomingMessage,
  MessageLibrary,
  StagedFile,
} from "@allod/messages-server";
import { type Entry, type FileEntry, Uint8ArrayWriter, ZipReader } from "@zip.js/zip.js";
import { DateTime } from "luxon";

export const SOURCE_TYPE = "threema-backup";

/** RFC 4180 CSV: quoted fields, doubled quotes, line breaks inside quotes. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const input = text.replace(/^﻿/, "");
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
  const bytes = new Uint8Array(await readFile(path));
  const { Uint8ArrayReader } = await import("@zip.js/zip.js");
  const reader = new ZipReader(new Uint8ArrayReader(bytes), password ? { password } : {});
  let entries: Entry[];
  try {
    entries = await reader.getEntries();
  } catch (error) {
    throw new Error(`${path}: not a ZIP file (${(error as Error).message})`);
  }
  if (entries.some((e) => e.encrypted) && !password) {
    throw new Error("this backup is protected: give the backup password");
  }
  const read = async (entry: FileEntry) => {
    try {
      return await entry.getData(new Uint8ArrayWriter(), password ? { password } : {});
    } catch (error) {
      if (/password/i.test((error as Error).message))
        throw new Error("the backup password is wrong");
      throw error;
    }
  };
  for (const entry of entries) {
    if (entry.directory) continue;
    const name = entry.filename.split("/").at(-1) as string;
    files.set(name, {
      name,
      text: async () => new TextDecoder().decode(await read(entry as FileEntry)),
      stream: async () => Readable.from([Buffer.from(await read(entry as FileEntry))]),
    });
  }
  return { files, close: () => reader.close() };
}

const truthy = (v: string | undefined) => v === "1" || v?.toLowerCase() === "true";

function timeOf(row: Record<string, string>): number {
  for (const key of ["posted_at", "created_at", "modified_at"]) {
    const v = row[key];
    if (!v) continue;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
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

const hashId = (chat: string, id: string) =>
  createHash("sha256").update(`threema\u0000${chat}\u0000${id}`).digest("hex").slice(0, 16);

export interface ThreemaOptions {
  sourceId?: string;
  /** The backup password. */
  password?: string;
  /** Your own name in the chats (Threema's backup doesn't carry it). */
  me?: string;
  onProgress?: (done: number, total: number, title: string) => void;
}

export interface ThreemaSummary {
  chats: (ChatImportResult & { title: string; messages: number; omitted: number })[];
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
      const participants = new Set<string>([me]);
      const incoming: IncomingMessage[] = [];
      let omitted = 0;
      for (const row of rows) {
        const uid = row.uid || row.apiid || "";
        const ms = timeOf(row);
        if (!uid || !ms) continue;
        const type = (row.type ?? "TEXT").toUpperCase();
        if (["DATE_SEPARATOR", "GROUP_CALL_STATUS"].includes(type)) continue;
        const message: IncomingMessage = {
          id: hashId(key, row.apiid || uid),
          time: DateTime.fromMillis(ms, { zone }).toISO({ suppressMilliseconds: true }) ?? "",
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
          message.sender = contacts.get(identity) ?? identity ?? title;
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
          const info = mediaInfo(row.body ?? "");
          const caption = info.caption ?? row.caption;
          if (caption) message.text = caption;
          const media = files.get(`${group ? "group_" : ""}message_media_${uid}`);
          let file: StagedFile | undefined;
          if (media) file = await library.stage(await media.stream());
          if (file) {
            const name = info.name ?? `threema-${uid}.${EXT[type] ?? "bin"}`;
            message.attachments = [{ name, file, kind: kindOf(type, info.mime) }];
          } else {
            message.omitted = true;
            omitted++;
          }
        }
        incoming.push(message);
      }
      for (const m of group ? (groups.get(key)?.members ?? []) : [])
        participants.add(contacts.get(m) ?? m);
      const result = await library.importChat(
        {
          service: "threema",
          title,
          id: key,
          kind: group ? "group" : "direct",
          participants: [...participants],
          me,
        },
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
