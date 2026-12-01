// Reads WhatsApp's Android message database (msgstore.db, decrypted) in the schema WhatsApp has
// used since about 2022: tables message, chat, jid, message_media, message_quoted,
// message_system. The older schema (one table "messages") is not read. Names come from wa.db
// (wa_contacts) when the user has it; msgstore.db itself has none for people.
// Tables and columns as read by WhatsApp-Chat-Exporter (github.com/KnugiHK/WhatsApp-Chat-Exporter,
// android_handler.py); they change with WhatsApp versions, so optional ones are looked up first.

import { stat } from "node:fs/promises";
import { basename, join, normalize, sep } from "node:path";
import { type AttachmentKind, attachmentKind } from "@allod/messages-server";
import Database from "better-sqlite3-multiple-ciphers";
import {
  type BackupChat,
  type BackupMessage,
  type BackupReader,
  isChatJid,
  jidName,
  OSM,
} from "./backup-types.ts";

/** Opens a plain SQLite file read-only, with a clear error when it isn't one. */
export function openSqlite(path: string, what: string): Database.Database {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    db.prepare("SELECT count(*) FROM sqlite_master").get();
  } catch {
    db.close();
    throw new Error(`${what} is not a plain SQLite database (still encrypted?)`);
  }
  return db;
}

function tables(db: Database.Database): Set<string> {
  return new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((r) => r.name),
  );
}

function columns(db: Database.Database, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((r) => r.name),
  );
}

/** Message types of the new schema (message.message_type). */
const TYPE = {
  text: 0,
  image: 1,
  audio: 2,
  video: 3,
  contact: 4,
  location: 5,
  system: 7,
  document: 9,
  gif: 13,
  revoked: 15,
  liveLocation: 16,
  sticker: 20,
  viewOnceImage: 42,
  viewOnceVideo: 43,
  adminRevoked: 64,
} as const;

const MEDIA_KIND = new Map<number, AttachmentKind>([
  [TYPE.image, "image"],
  [TYPE.audio, "audio"],
  [TYPE.video, "video"],
  [TYPE.document, "document"],
  [TYPE.gif, "video"],
  [TYPE.sticker, "sticker"],
  [TYPE.viewOnceImage, "image"],
  [TYPE.viewOnceVideo, "video"],
]);

/** Group events (message_system.action_type) worth a line, as WhatsApp-Chat-Exporter reads them. */
function systemText(action: number, who: string, data: string | undefined, others: string[]) {
  const them = others.length ? others.join(", ") : "someone";
  switch (action) {
    case 1:
      return `${who} changed the group name to "${data ?? ""}"`;
    case 4:
      return `${others.length ? them : who} was added`;
    case 5:
      return `${who} left`;
    case 6:
      return `${who} changed the group icon`;
    case 7:
      return "You were removed";
    case 11:
      return `${who} created the group "${data ?? ""}"`;
    case 12:
      return `${who} added ${them}`;
    case 14:
      return `${who} removed ${them}`;
    case 20:
      return `${others.length ? them : "Someone"} joined using an invite link`;
    case 27:
      return `${who} changed the group description`;
    default:
      return undefined;
  }
}

/** The part of a stored media path from its "Media/" folder on: relative to the WhatsApp folder. */
export function mediaRelative(filePath: string): string | undefined {
  const p = filePath.replace(/\\/g, "/");
  const m = /(?:^|\/)(Media\/.+)$/.exec(p);
  const rel = m?.[1];
  if (!rel || rel.split("/").some((s) => s === "..")) return undefined;
  return rel;
}

export async function findFile(roots: string[], rel: string): Promise<string | undefined> {
  for (const root of roots) {
    const path = normalize(join(root, rel));
    if (!path.startsWith(normalize(root) + sep) && path !== normalize(root)) continue;
    try {
      if ((await stat(path)).isFile()) return path;
    } catch {}
  }
  return undefined;
}

/** Names from wa.db (wa_contacts: jid, display_name, wa_name), if the user has it. */
export function readContacts(path: string | undefined): Map<string, string> {
  const names = new Map<string, string>();
  if (!path) return names;
  const db = openSqlite(path, "wa.db");
  try {
    if (!tables(db).has("wa_contacts")) return names;
    const cols = columns(db, "wa_contacts");
    const name = cols.has("wa_name") ? "COALESCE(display_name, wa_name)" : "display_name";
    for (const row of db
      .prepare(`SELECT jid, ${name} AS name FROM wa_contacts WHERE jid IS NOT NULL`)
      .all() as { jid: string; name: string | null }[]) {
      if (row.name?.trim()) names.set(row.jid, row.name.trim());
    }
  } finally {
    db.close();
  }
  return names;
}

interface MessageRow {
  id: number;
  key_id: string | null;
  from_me: number;
  timestamp: number;
  message_type: number;
  status: number | null;
  text_data: string | Buffer | null;
  sender_jid: string | null;
  file_path: string | null;
  media_name: string | null;
  caption: string | null;
  quoted_key: string | null;
  action_type: number | null;
  me_joined: number | null;
  lat: number | null;
  lon: number | null;
}

/**
 * Opens a decrypted msgstore.db. `mediaRoots` are folders holding "Media/" (the WhatsApp
 * folder); `contacts` names people by jid (from wa.db).
 */
export function openAndroid(
  path: string,
  mediaRoots: string[],
  contacts: Map<string, string>,
): BackupReader {
  const db = openSqlite(path, basename(path));
  try {
    const have = tables(db);
    if (!have.has("message") || !have.has("chat") || !have.has("jid")) {
      if (have.has("messages")) {
        throw new Error(
          "this msgstore.db uses WhatsApp's old database layout (before 2022), which is not supported; update WhatsApp and make a new backup",
        );
      }
      throw new Error("not a WhatsApp msgstore.db (no message, chat and jid tables)");
    }
    const mapped = have.has("jid_map");
    // A LID (WhatsApp's newer, number-less id) mapped to the phone jid where the backup knows it.
    const jidOf = (alias: string) =>
      mapped
        ? `COALESCE((SELECT j2.raw_string FROM jid_map jm JOIN jid j2 ON j2._id = jm.jid_row_id WHERE jm.lid_row_id = ${alias}._id), ${alias}.raw_string, ${alias}.user || '@' || ${alias}.server)`
        : `COALESCE(${alias}.raw_string, ${alias}.user || '@' || ${alias}.server)`;

    const chatCols = columns(db, "chat");
    const chatRows = db
      .prepare(
        `SELECT chat._id AS id, ${jidOf("j")} AS jid, ${chatCols.has("subject") ? "chat.subject" : "NULL"} AS subject
         FROM chat JOIN jid j ON j._id = chat.jid_row_id`,
      )
      .all() as { id: number; jid: string | null; subject: string | null }[];
    const chats: BackupChat[] = [];
    for (const row of chatRows) {
      if (!row.jid || !isChatJid(row.jid)) continue;
      const group = row.jid.endsWith("@g.us");
      chats.push({
        key: row.id,
        jid: row.jid,
        title: group
          ? row.subject?.trim() || jidName(row.jid)
          : (contacts.get(row.jid) ?? jidName(row.jid)),
        kind: group ? "group" : "direct",
      });
    }

    const mediaCols = have.has("message_media") ? columns(db, "message_media") : new Set<string>();
    const joins: string[] = [`LEFT JOIN jid sj ON sj._id = m.sender_jid_row_id`];
    const select: string[] = [
      "m._id AS id",
      "m.key_id",
      "m.from_me",
      "m.timestamp",
      "m.message_type",
      "m.status",
      "m.text_data",
      `CASE WHEN sj._id IS NULL THEN NULL ELSE ${jidOf("sj")} END AS sender_jid`,
    ];
    if (mediaCols.size) {
      joins.push("LEFT JOIN message_media mm ON mm.message_row_id = m._id");
      select.push(
        "mm.file_path",
        mediaCols.has("media_name") ? "mm.media_name" : "NULL AS media_name",
        mediaCols.has("media_caption") ? "mm.media_caption AS caption" : "NULL AS caption",
      );
    } else select.push("NULL AS file_path", "NULL AS media_name", "NULL AS caption");
    if (have.has("message_quoted")) {
      joins.push("LEFT JOIN message_quoted q ON q.message_row_id = m._id");
      select.push("q.key_id AS quoted_key");
    } else select.push("NULL AS quoted_key");
    if (have.has("message_system")) {
      joins.push("LEFT JOIN message_system s ON s.message_row_id = m._id");
      select.push("s.action_type");
    } else select.push("NULL AS action_type");
    if (have.has("message_system_group")) {
      joins.push("LEFT JOIN message_system_group sg ON sg.message_row_id = m._id");
      select.push("sg.is_me_joined AS me_joined");
    } else select.push("NULL AS me_joined");
    if (have.has("message_location")) {
      joins.push("LEFT JOIN message_location loc ON loc.message_row_id = m._id");
      select.push("loc.latitude AS lat", "loc.longitude AS lon");
    } else select.push("NULL AS lat", "NULL AS lon");
    const messageStmt = db.prepare(
      `SELECT ${select.join(", ")} FROM message m ${joins.join(" ")}
       WHERE m.chat_row_id = ? GROUP BY m._id ORDER BY m.timestamp, m._id`,
    );
    const participantStmt = have.has("message_system_chat_participant")
      ? db.prepare(
          `SELECT ${jidOf("pj")} AS jid FROM message_system_chat_participant p
           JOIN jid pj ON pj._id = p.user_jid_row_id WHERE p.message_row_id = ?`,
        )
      : undefined;

    const nameOf = (jid: string) => contacts.get(jid) ?? jidName(jid);
    // Reactions: an add-on (who, when, on which message) with its emoji; an empty one was taken
    // back.
    const addOn = have.has("message_add_on") ? columns(db, "message_add_on") : new Set<string>();
    const reactionCols = have.has("message_add_on_reaction")
      ? columns(db, "message_add_on_reaction")
      : new Set<string>();
    const reactionStmt =
      ["parent_message_row_id", "chat_row_id", "from_me", "sender_jid_row_id"].every((c) =>
        addOn.has(c),
      ) &&
      reactionCols.has("message_add_on_row_id") &&
      reactionCols.has("reaction")
        ? db.prepare(
            `SELECT a.parent_message_row_id AS parent, r.reaction AS emoji, a.from_me,
               ${addOn.has("timestamp") ? "a.timestamp" : "NULL"} AS timestamp,
               CASE WHEN aj._id IS NULL THEN NULL ELSE ${jidOf("aj")} END AS sender_jid
             FROM message_add_on a
             JOIN message_add_on_reaction r ON r.message_add_on_row_id = a._id
             LEFT JOIN jid aj ON aj._id = a.sender_jid_row_id
             WHERE a.chat_row_id = ? AND r.reaction IS NOT NULL AND r.reaction != ''
             ORDER BY ${addOn.has("timestamp") ? "a.timestamp, " : ""}a._id`,
          )
        : undefined;

    return {
      platform: "android",
      chats: () => chats,
      async messages(chat) {
        const rows = messageStmt.all(chat.key) as MessageRow[];
        const reactions = new Map<number, NonNullable<BackupMessage["reactions"]>>();
        for (const a of (reactionStmt?.all(chat.key) ?? []) as {
          parent: number;
          emoji: string;
          from_me: number;
          timestamp: number | null;
          sender_jid: string | null;
        }[]) {
          const fromMe = a.from_me === 1;
          const sender = fromMe
            ? undefined
            : a.sender_jid
              ? nameOf(a.sender_jid)
              : chat.kind === "direct"
                ? chat.title
                : undefined;
          const list = reactions.get(a.parent) ?? [];
          list.push({
            emoji: a.emoji,
            fromMe,
            ...(sender ? { sender } : {}),
            ...(a.timestamp ? { ms: a.timestamp } : {}),
          });
          reactions.set(a.parent, list);
        }
        const out: BackupMessage[] = [];
        for (const r of rows) {
          if (r.message_type === TYPE.revoked || r.message_type === TYPE.adminRevoked) continue;
          const text = typeof r.text_data === "string" ? r.text_data : undefined;
          const keyId = r.key_id && r.key_id !== "-1" ? r.key_id : `t${r.timestamp}-${r.id}`;
          const fromMe = r.from_me === 1;
          const sender = fromMe
            ? undefined
            : r.sender_jid
              ? nameOf(r.sender_jid)
              : chat.kind === "direct"
                ? chat.title
                : undefined;
          // System lines: status 6 (metadata) or type 7.
          if (r.status === 6 || r.message_type === TYPE.system) {
            // No sender on a group event: the user did it.
            const who = r.sender_jid ? nameOf(r.sender_jid) : "You";
            const others = participantStmt
              ? (participantStmt.all(r.id) as { jid: string }[]).map((p) => nameOf(p.jid))
              : [];
            const line =
              r.me_joined === 1
                ? `${who} added you`
                : r.action_type !== null
                  ? systemText(r.action_type, who, text, others)
                  : undefined;
            if (line) out.push({ keyId, ms: r.timestamp, fromMe: false, system: true, text: line });
            continue;
          }
          const message: BackupMessage = { keyId, ms: r.timestamp, fromMe };
          if (sender) message.sender = sender;
          if (r.quoted_key) message.quotedKeyId = r.quoted_key;
          const mediaKind = MEDIA_KIND.get(r.message_type);
          if (r.message_type === TYPE.location || r.message_type === TYPE.liveLocation) {
            message.text =
              r.lat !== null && r.lon !== null ? OSM(r.lat, r.lon) : (text ?? "📍 Location");
          } else if (r.message_type === TYPE.contact) {
            message.text = `👤 ${text ?? "Contact"}`;
          } else {
            const caption = text ?? r.caption ?? undefined;
            if (caption) message.text = caption;
          }
          if (mediaKind || r.file_path) {
            const rel = r.file_path ? mediaRelative(r.file_path) : undefined;
            const name = basename(
              (r.file_path ?? r.media_name ?? `whatsapp-${keyId}`).replace(/\\/g, "/"),
            );
            const path = rel ? await findFile(mediaRoots, rel) : undefined;
            let kind = mediaKind ?? attachmentKind(name);
            if (kind === "audio" && /(^|\/)PTT-|Voice Notes|\.opus$/i.test(r.file_path ?? name))
              kind = "voice";
            message.media = { name, kind, ...(path ? { path } : {}) };
          }
          if (!message.text && !message.media) continue;
          const put = reactions.get(r.id);
          if (put) message.reactions = put;
          out.push(message);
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
