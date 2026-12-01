// Small WhatsApp backups the way the readers expect them: an Android msgstore.db in the new
// schema (plain, and encrypted as crypt15/crypt14 by `encryptBackup`, the mirror of the
// decryption), and an iPhone ChatStorage.sqlite, also inside a minimal iTunes/Finder backup.
//
// The encryption here is written from the same description as the decryption, so these tests
// prove the code is self-consistent, not that it reads real backups; that needs a real one.

import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import Database from "better-sqlite3-multiple-ciphers";
import { crypt15Key } from "../src/index.ts";

export const ROOT_KEY = "0123456789abcdef".repeat(4);

export const ANNA = "436641111111@s.whatsapp.net";
export const BEN = "436642222222@s.whatsapp.net";
export const CARLA = "436643333333@s.whatsapp.net";
export const CARLA_LID = "100000000000001@lid";
export const GROUP = "120363000000000001@g.us";

/** 2024-05-01 at UTC h:m:s (14:30 in Vienna is 12:30 UTC). */
export const at = (h: number, m: number, s = 0) => Date.UTC(2024, 4, 1, h, m, s);

export const PHOTO = Buffer.from("not really a jpeg, but bytes");

function varint(n: number): Buffer {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Buffer.from(out);
}

/** A protobuf field: numbers as varints, buffers and strings length-delimited. */
export function field(n: number, value: number | string | Buffer): Buffer {
  if (typeof value === "number") return Buffer.concat([varint(n << 3), varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([varint((n << 3) | 2), varint(bytes.length), bytes]);
}

/**
 * Encrypts a database like WhatsApp: varint size, BackupPrefix header (IV in field 3 for
 * crypt15, field 2.5 for crypt14), AES-256-GCM of the zlib'd database, tag, and (unless
 * `multifile`) the MD5 of everything before it.
 */
export function encryptBackup(
  plain: Buffer,
  key: Buffer,
  format: "crypt15" | "crypt14" = "crypt15",
  multifile = false,
): Buffer {
  const iv = randomBytes(16);
  const header = Buffer.concat([
    field(1, format === "crypt15" ? 1 : 0),
    format === "crypt15"
      ? field(3, field(1, iv))
      : field(
          2,
          Buffer.concat([
            field(1, Buffer.from([0, 1])),
            field(2, "1"),
            field(3, randomBytes(32)),
            field(4, randomBytes(16)),
            field(5, iv),
          ]),
        ),
    field(4, Buffer.concat([field(1, "2.24.10.75"), field(2, "11")])),
  ]);
  const aesKey = format === "crypt15" ? crypt15Key(key) : key;
  const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
  const body = Buffer.concat([cipher.update(deflateSync(plain)), cipher.final()]);
  const out = Buffer.concat([varint(header.length), header, body, cipher.getAuthTag()]);
  return multifile ? out : Buffer.concat([out, createHash("md5").update(out).digest()]);
}

/** A crypt14 `key` file: a Java-serialized byte[131] whose last 32 bytes are the AES key. */
export function crypt14KeyFile(key: Buffer): Buffer {
  const javaHeader = Buffer.from("aced0005757200025b42acf317f8060854e0020000787000000083", "hex");
  const googleId = randomBytes(16);
  return Buffer.concat([
    javaHeader,
    Buffer.from([0, 1, 1]),
    randomBytes(32),
    googleId,
    createHash("sha256").update(googleId).digest(),
    Buffer.alloc(16),
    key,
  ]);
}

/**
 * msgstore.db in the new schema: a direct chat with Anna (text, a photo with caption, a reply,
 * a deleted message, a voice note whose file is missing), a group with system lines and a
 * member known by a LID, and a status update that is left out.
 */
export function makeMsgstore(path: string): void {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE jid (_id INTEGER PRIMARY KEY, user TEXT, server TEXT, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
    CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER);
    CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, hidden INTEGER, subject TEXT, created_timestamp INTEGER);
    CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, from_me INTEGER, key_id TEXT, sender_jid_row_id INTEGER, status INTEGER, broadcast INTEGER, recipient_count INTEGER, timestamp INTEGER, received_timestamp INTEGER, message_type INTEGER, text_data TEXT, starred INTEGER, sort_id INTEGER);
    CREATE TABLE message_media (message_row_id INTEGER PRIMARY KEY, chat_row_id INTEGER, file_path TEXT, file_size INTEGER, mime_type TEXT, media_name TEXT, media_caption TEXT, file_hash TEXT);
    CREATE TABLE message_quoted (message_row_id INTEGER PRIMARY KEY, chat_row_id INTEGER, parent_message_chat_row_id INTEGER, from_me INTEGER, sender_jid_row_id INTEGER, key_id TEXT, timestamp INTEGER, message_type INTEGER, text_data TEXT);
    CREATE TABLE message_system (message_row_id INTEGER PRIMARY KEY, action_type INTEGER);
    CREATE TABLE message_system_group (message_row_id INTEGER PRIMARY KEY, is_me_joined INTEGER);
    CREATE TABLE message_system_chat_participant (message_row_id INTEGER, user_jid_row_id INTEGER);
    CREATE TABLE message_location (message_row_id INTEGER PRIMARY KEY, chat_row_id INTEGER, latitude REAL, longitude REAL);
    CREATE TABLE message_add_on (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, from_me INTEGER, key_id TEXT, sender_jid_row_id INTEGER, parent_message_row_id INTEGER, timestamp INTEGER, status INTEGER, message_add_on_type INTEGER);
    CREATE TABLE message_add_on_reaction (message_add_on_row_id INTEGER PRIMARY KEY, reaction TEXT, sender_timestamp INTEGER);
  `);
  const jid = db.prepare("INSERT INTO jid VALUES (?, ?, ?, 0, 0, ?, ?)");
  for (const [id, raw, type] of [
    [1, ANNA, 0],
    [2, GROUP, 1],
    [3, BEN, 0],
    [4, CARLA_LID, 0],
    [5, CARLA, 0],
    [6, "status@broadcast", 5],
  ] as const) {
    const [user, server] = raw.split("@");
    jid.run(id, user, server, type, raw);
  }
  db.prepare("INSERT INTO jid_map VALUES (4, 5)").run();
  const chat = db.prepare("INSERT INTO chat VALUES (?, ?, 0, ?, 0)");
  chat.run(1, 1, null);
  chat.run(2, 2, "Family");
  chat.run(3, 6, null);
  const msg = db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, 0, ?)");
  const add = (
    id: number,
    chatId: number,
    fromMe: number,
    key: string,
    sender: number,
    ms: number,
    type: number,
    text: string | null,
    status = fromMe ? 13 : 0,
  ) => msg.run(id, chatId, fromMe, key, sender, status, ms, ms, type, text, id);

  // Anna
  add(10, 1, 0, "3EB0A1", 0, at(12, 30, 12), 0, "Hi there");
  add(11, 1, 1, "3EB0A2", 0, at(12, 31, 5), 0, "Hello Anna");
  add(12, 1, 0, "3EB0A3", 0, at(12, 32), 1, "Look!");
  db.prepare("INSERT INTO message_media VALUES (12, 1, ?, ?, 'image/jpeg', NULL, NULL, 'h')").run(
    "Media/WhatsApp Images/IMG-20240501-WA0003.jpg",
    PHOTO.length,
  );
  add(13, 1, 1, "3EB0A4", 0, at(12, 33, 30), 0, "Nice");
  db.prepare("INSERT INTO message_quoted VALUES (13, 1, 1, 0, 0, '3EB0A3', ?, 1, 'Look!')").run(
    at(12, 32),
  );
  add(14, 1, 0, "3EB0A5", 0, at(12, 34), 15, null); // deleted for everyone
  add(15, 1, 1, "3EB0A6", 0, at(12, 35), 2, null);
  db.prepare("INSERT INTO message_media VALUES (15, 1, ?, 9, 'audio/ogg', NULL, NULL, 'h')").run(
    "Media/WhatsApp Voice Notes/202418/PTT-20240501-WA0004.opus",
  );

  // Family
  add(20, 2, 1, "3EB0G1", 0, at(9, 0), 7, "Family", 6);
  db.prepare("INSERT INTO message_system VALUES (20, 11)").run();
  add(21, 2, 1, "3EB0G2", 0, at(9, 1), 7, null, 6);
  db.prepare("INSERT INTO message_system VALUES (21, 12)").run();
  db.prepare("INSERT INTO message_system_chat_participant VALUES (21, 3), (21, 4)").run();
  add(22, 2, 0, "3EB0G3", 3, at(9, 2), 0, "Hello all");
  add(23, 2, 0, "3EB0G4", 4, at(9, 3), 0, "Hi");
  add(24, 2, 0, "3EB0G5", 3, at(9, 4), 7, null, 6);
  db.prepare("INSERT INTO message_system VALUES (24, 18)").run(); // security code: left out
  add(25, 2, 0, "3EB0G6", 3, at(9, 5), 5, null);
  db.prepare("INSERT INTO message_location VALUES (25, 2, 48.2, 16.37)").run();

  // Reactions: Anna on "Hello Anna", the user on the photo, one taken back; Carla (by her LID)
  // on "Hello all".
  const addOn = db.prepare("INSERT INTO message_add_on VALUES (?, ?, ?, ?, ?, ?, ?, 0, 56)");
  const reaction = db.prepare("INSERT INTO message_add_on_reaction VALUES (?, ?, ?)");
  for (const [id, chatId, fromMe, sender, parent, ms, emoji] of [
    [1, 1, 0, 0, 11, at(12, 31, 30), "❤️"],
    [2, 1, 1, 0, 12, at(12, 32, 40), "😮"],
    [3, 1, 0, 0, 10, at(12, 30, 50), ""],
    [4, 2, 0, 4, 22, at(9, 2, 30), "👍"],
  ] as const) {
    addOn.run(id, chatId, fromMe, `R${id}`, sender, parent, ms);
    reaction.run(id, emoji, ms);
  }

  // A status update
  add(30, 3, 0, "3EB0S1", 3, at(9, 0), 0, "my status");
  db.close();
}

export function makeWaDb(path: string): void {
  const db = new Database(path);
  db.exec(
    "CREATE TABLE wa_contacts (_id INTEGER PRIMARY KEY, jid TEXT, display_name TEXT, wa_name TEXT)",
  );
  const c = db.prepare("INSERT INTO wa_contacts (jid, display_name, wa_name) VALUES (?, ?, ?)");
  c.run(ANNA, "Anna", "Anna B.");
  c.run(BEN, null, "Ben");
  db.close();
}

/** An Android WhatsApp folder: Databases/<file> and Media/ with the photo. */
export async function makeAndroidFolder(
  dir: string,
  database: { name: string; content: Buffer },
  extra: Record<string, Buffer> = {},
): Promise<void> {
  await mkdir(join(dir, "Databases"), { recursive: true });
  await mkdir(join(dir, "Media", "WhatsApp Images"), { recursive: true });
  await writeFile(join(dir, "Databases", database.name), database.content);
  await writeFile(join(dir, "Media", "WhatsApp Images", "IMG-20240501-WA0003.jpg"), PHOTO);
  for (const [name, content] of Object.entries(extra)) await writeFile(join(dir, name), content);
}

export async function msgstoreBytes(dir: string): Promise<Buffer> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, `msgstore-${randomBytes(4).toString("hex")}.db`);
  makeMsgstore(path);
  return readFile(path);
}

const APPLE = 978307200;
const appleDate = (ms: number) => ms / 1000 - APPLE;
export const IOS_PHOTO = "Media/436641111111@s.whatsapp.net/a/b/5f1c-photo.jpg";

/**
 * ChatStorage.sqlite with Anna (the same first four messages as the Android backup, same
 * stanza ids) and the Family group, plus a status session that is left out.
 */
export function makeChatStorage(path: string): void {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT, ZPARTNERNAME TEXT, ZSESSIONTYPE INTEGER);
    CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZMEMBERJID TEXT, ZCONTACTNAME TEXT);
    CREATE TABLE ZWAPROFILEPUSHNAME (Z_PK INTEGER PRIMARY KEY, ZJID TEXT, ZPUSHNAME TEXT);
    CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZISFROMME INTEGER, ZFROMJID TEXT, ZTEXT TEXT, ZMESSAGEDATE REAL, ZMESSAGETYPE INTEGER, ZSTANZAID TEXT, ZMEDIAITEM INTEGER, ZGROUPMEMBER INTEGER, ZMETADATA BLOB);
    CREATE TABLE ZWAMEDIAITEM (Z_PK INTEGER PRIMARY KEY, ZMESSAGE INTEGER, ZMEDIALOCALPATH TEXT, ZTITLE TEXT, ZLATITUDE REAL, ZLONGITUDE REAL);
  `);
  const s = db.prepare("INSERT INTO ZWACHATSESSION VALUES (?, ?, ?, ?)");
  s.run(1, ANNA, "Anna", 0);
  s.run(2, GROUP, "Family", 1);
  s.run(3, "status@broadcast", null, 3);
  db.prepare("INSERT INTO ZWAGROUPMEMBER VALUES (1, 2, ?, NULL)").run(BEN);
  db.prepare("INSERT INTO ZWAPROFILEPUSHNAME VALUES (1, ?, 'Benny')").run(BEN);
  const m = db.prepare("INSERT INTO ZWAMESSAGE VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  m.run(1, 1, 0, ANNA, "Hi there", appleDate(at(12, 30, 12)), 0, "3EB0A1", null, null, null);
  m.run(2, 1, 1, null, "Hello Anna", appleDate(at(12, 31, 5)), 0, "3EB0A2", null, null, null);
  m.run(3, 1, 0, ANNA, null, appleDate(at(12, 32)), 1, "3EB0A3", 1, null, null);
  db.prepare("INSERT INTO ZWAMEDIAITEM VALUES (1, 3, ?, 'Look!', NULL, NULL)").run(IOS_PHOTO);
  m.run(
    4,
    1,
    1,
    null,
    "Nice",
    appleDate(at(12, 33, 30)),
    0,
    "3EB0A4",
    null,
    null,
    field(5, "3EB0A3"),
  );
  m.run(5, 1, 0, ANNA, null, appleDate(at(12, 34)), 14, "3EB0A5", null, null, null); // deleted
  m.run(6, 2, 0, null, "Family", appleDate(at(9, 0)), 6, "3EB0G1", null, null, null);
  m.run(7, 2, 0, BEN, "Hello all", appleDate(at(9, 2)), 0, "3EB0G3", null, 1, null);
  m.run(8, 3, 0, BEN, "my status", appleDate(at(9, 0)), 0, "3EB0S1", null, null, null);
  db.close();
}

/** A folder like WhatsApp's shared container: ChatStorage.sqlite and Message/Media/. */
export async function makeIosFolder(dir: string): Promise<void> {
  await mkdir(dirname(join(dir, "Message", IOS_PHOTO)), { recursive: true });
  makeChatStorage(join(dir, "ChatStorage.sqlite"));
  await writeFile(join(dir, "Message", IOS_PHOTO), PHOTO);
}

const DOMAIN = "AppDomainGroup-group.net.whatsapp.WhatsApp.shared";
const fileId = (rel: string) => createHash("sha1").update(`${DOMAIN}-${rel}`).digest("hex");

/** An unencrypted iTunes/Finder backup holding the container above, through Manifest.db. */
export async function makeItunesBackup(dir: string, container: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const db = new Database(join(dir, "Manifest.db"));
  db.exec(
    "CREATE TABLE Files (fileID TEXT PRIMARY KEY, domain TEXT, relativePath TEXT, flags INTEGER, file BLOB)",
  );
  const add = db.prepare("INSERT INTO Files VALUES (?, ?, ?, ?, NULL)");
  add.run(fileId("Message"), DOMAIN, "Message", 2);
  add.run(fileId("Message/Media"), "AppDomain-other.app", "Message/Media", 2);
  for (const rel of ["ChatStorage.sqlite", `Message/${IOS_PHOTO}`]) {
    const id = fileId(rel);
    add.run(id, DOMAIN, rel, 1);
    await mkdir(join(dir, id.slice(0, 2)), { recursive: true });
    await copyFile(join(container, rel), join(dir, id.slice(0, 2), id));
  }
  db.close();
  await writeFile(
    join(dir, "Manifest.plist"),
    '<?xml version="1.0"?><plist><dict><key>IsEncrypted</key><false/></dict></plist>',
  );
}
