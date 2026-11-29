// Reads WhatsApp's iPhone database, ChatStorage.sqlite (Core Data: ZWACHATSESSION, ZWAMESSAGE,
// ZWAMEDIAITEM, ZWAGROUPMEMBER, ZWAPROFILEPUSHNAME), with the media under Message/Media/.
// Tables, columns and message types as read by WhatsApp-Chat-Exporter
// (github.com/KnugiHK/WhatsApp-Chat-Exporter, ios_handler.py); optional columns are looked up.

import { basename } from "node:path";
import { type AttachmentKind, attachmentKind } from "@allod/messages-server";
import { openSqlite } from "./android.ts";
import {
  type BackupChat,
  type BackupMessage,
  type BackupReader,
  isChatJid,
  jidName,
  OSM,
} from "./backup-types.ts";
import { decodeProto, protoBytes } from "./crypt.ts";

/** Seconds from 1970 to 2001-01-01 (Core Data's epoch). */
export const APPLE_EPOCH = 978307200;

/** ZWAMESSAGE.ZMESSAGETYPE. */
const TYPE = {
  text: 0,
  image: 1,
  video: 2,
  voice: 3,
  contact: 4,
  location: 5,
  system: 6,
  link: 7,
  document: 8,
  gif: 11,
  deleted: 14,
  sticker: 15,
} as const;

const MEDIA_KIND = new Map<number, AttachmentKind>([
  [TYPE.image, "image"],
  [TYPE.video, "video"],
  [TYPE.voice, "voice"],
  [TYPE.document, "document"],
  [TYPE.gif, "video"],
  [TYPE.sticker, "sticker"],
]);

/** The quoted message's stanza id in ZMETADATA (a protobuf; field 5). */
export function quotedStanzaId(metadata: Buffer | null): string | undefined {
  if (!metadata?.length) return undefined;
  try {
    const id = protoBytes(decodeProto(metadata), 5)?.toString("utf8");
    return id && /^[\x21-\x7e]+$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

interface Row {
  pk: number;
  stanza: string | null;
  from_me: number | null;
  from_jid: string | null;
  text: string | null;
  date: number | null;
  type: number | null;
  metadata: Buffer | null;
  member_jid: string | null;
  member_name: string | null;
  local_path: string | null;
  title: string | null;
  lat: number | null;
  lon: number | null;
}

/**
 * Opens ChatStorage.sqlite. `findMedia` turns a path relative to the folder holding
 * ChatStorage.sqlite ("Message/Media/…") into a file on disk, or undefined.
 */
export function openIos(
  path: string,
  findMedia: (relative: string) => Promise<string | undefined>,
): BackupReader {
  const db = openSqlite(path, "ChatStorage.sqlite");
  try {
    const cols = (table: string) =>
      new Set(
        (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map(
          (r) => r.name,
        ),
      );
    const session = cols("ZWACHATSESSION");
    const message = cols("ZWAMESSAGE");
    if (!session.size || !message.size)
      throw new Error("not a WhatsApp ChatStorage.sqlite (no ZWACHATSESSION and ZWAMESSAGE)");
    const media = cols("ZWAMEDIAITEM");
    const member = cols("ZWAGROUPMEMBER");
    const push = cols("ZWAPROFILEPUSHNAME");

    const pushNames = new Map<string, string>();
    if (push.has("ZJID") && push.has("ZPUSHNAME")) {
      for (const r of db.prepare("SELECT ZJID, ZPUSHNAME FROM ZWAPROFILEPUSHNAME").all() as {
        ZJID: string | null;
        ZPUSHNAME: string | null;
      }[]) {
        if (r.ZJID && r.ZPUSHNAME?.trim()) pushNames.set(r.ZJID, r.ZPUSHNAME.trim());
      }
    }
    const nameOf = (jid: string, given?: string | null) =>
      given?.trim() || pushNames.get(jid) || jidName(jid);

    const chats: BackupChat[] = [];
    const sessionType = session.has("ZSESSIONTYPE") ? "ZSESSIONTYPE" : "NULL";
    for (const r of db
      .prepare(
        `SELECT Z_PK AS pk, ZCONTACTJID AS jid, ZPARTNERNAME AS name, ${sessionType} AS type FROM ZWACHATSESSION`,
      )
      .all() as { pk: number; jid: string | null; name: string | null; type: number | null }[]) {
      if (!r.jid || !isChatJid(r.jid)) continue;
      // 0: a person, 1: a group; others (broadcast lists, status, communities) are left out.
      if (r.type !== null && r.type !== 0 && r.type !== 1) continue;
      const group = r.type === 1 || r.jid.endsWith("@g.us");
      chats.push({
        key: r.pk,
        jid: r.jid,
        title: nameOf(r.jid, r.name),
        kind: group ? "group" : "direct",
      });
    }

    const opt = (set: Set<string>, table: string, col: string, as: string) =>
      set.has(col) ? `${table}.${col} AS ${as}` : `NULL AS ${as}`;
    const joins: string[] = [];
    if (member.size) joins.push("LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER");
    if (media.size) {
      joins.push(
        media.has("ZMESSAGE")
          ? "LEFT JOIN ZWAMEDIAITEM mi ON mi.ZMESSAGE = m.Z_PK"
          : "LEFT JOIN ZWAMEDIAITEM mi ON mi.Z_PK = m.ZMEDIAITEM",
      );
    }
    const stmt = db.prepare(
      `SELECT m.Z_PK AS pk,
        ${opt(message, "m", "ZSTANZAID", "stanza")},
        ${opt(message, "m", "ZISFROMME", "from_me")},
        ${opt(message, "m", "ZFROMJID", "from_jid")},
        ${opt(message, "m", "ZTEXT", "text")},
        ${opt(message, "m", "ZMESSAGEDATE", "date")},
        ${opt(message, "m", "ZMESSAGETYPE", "type")},
        ${opt(message, "m", "ZMETADATA", "metadata")},
        ${opt(member, "gm", "ZMEMBERJID", "member_jid")},
        ${opt(member, "gm", "ZCONTACTNAME", "member_name")},
        ${opt(media, "mi", "ZMEDIALOCALPATH", "local_path")},
        ${opt(media, "mi", "ZTITLE", "title")},
        ${opt(media, "mi", "ZLATITUDE", "lat")},
        ${opt(media, "mi", "ZLONGITUDE", "lon")}
       FROM ZWAMESSAGE m ${joins.join(" ")}
       WHERE m.ZCHATSESSION = ? GROUP BY m.Z_PK ORDER BY date, m.Z_PK`,
    );

    return {
      platform: "iphone",
      chats: () => chats,
      async messages(chat) {
        const out: BackupMessage[] = [];
        for (const r of stmt.all(chat.key) as Row[]) {
          if (r.type === TYPE.deleted || r.date === null) continue;
          const ms = Math.round((r.date + APPLE_EPOCH) * 1000);
          const keyId = r.stanza || `t${ms}-${r.pk}`;
          const fromMe = r.from_me === 1;
          if (r.type === TYPE.system) {
            // Group events; only a new group name has a readable text (in ZTEXT).
            if (chat.kind === "group" && r.text && !/^\d+$/.test(r.text))
              out.push({
                keyId,
                ms,
                fromMe: false,
                system: true,
                text: `The group name changed to "${r.text}"`,
              });
            continue;
          }
          const m: BackupMessage = { keyId, ms, fromMe };
          if (!fromMe) {
            m.sender =
              chat.kind === "group"
                ? r.member_jid
                  ? nameOf(r.member_jid, r.member_name)
                  : r.from_jid
                    ? nameOf(r.from_jid)
                    : "Unknown"
                : chat.title;
          }
          const quoted = quotedStanzaId(r.metadata);
          if (quoted) m.quotedKeyId = quoted;
          const mediaKind = r.type !== null ? MEDIA_KIND.get(r.type) : undefined;
          if (r.type === TYPE.location) {
            m.text = r.lat !== null && r.lon !== null ? OSM(r.lat, r.lon) : "📍 Location";
          } else if (r.type === TYPE.contact) {
            m.text = `👤 ${r.text ?? r.title ?? "Contact"}`;
          } else {
            // Media captions are in ZTITLE (for documents: the file's title, not a caption).
            const caption =
              r.text ?? (mediaKind && r.type !== TYPE.document ? r.title : null) ?? undefined;
            if (caption) m.text = caption;
          }
          if (mediaKind || (r.local_path && r.type !== TYPE.link)) {
            const local = r.local_path?.replace(/\\/g, "/").replace(/^\/+/, "");
            const rel = local
              ? local.startsWith("Message/")
                ? local
                : `Message/${local}`
              : undefined;
            const path = rel && !rel.split("/").includes("..") ? await findMedia(rel) : undefined;
            const name =
              r.type === TYPE.document && r.title && /\.\w{1,5}$/.test(r.title) && local
                ? r.title
                : basename(local ?? `whatsapp-${keyId}`);
            m.media = { name, kind: mediaKind ?? attachmentKind(name), ...(path ? { path } : {}) };
          }
          if (!m.text && !m.media) continue;
          out.push(m);
        }
        return out;
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
