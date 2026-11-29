// A small Signal Desktop data folder the way Signal writes it: SQLCipher database with JSON
// rows, an encrypted (version 2) attachment, an old plain one.

import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Database from "better-sqlite3-multiple-ciphers";

export const KEY = `${"c0ffee".repeat(10)}abcd`;

/** Encrypts like Signal's version-2 attachments on disk: IV, AES-256-CBC (padded), HMAC. */
export function encryptAttachment(plain: Buffer, localKey: Buffer, padTo: number): Buffer {
  const iv = randomBytes(16);
  const padded = Buffer.concat([plain, Buffer.alloc(padTo - plain.length)]);
  const cipher = createCipheriv("aes-256-cbc", localKey.subarray(0, 32), iv);
  const body = Buffer.concat([iv, cipher.update(padded), cipher.final()]);
  const mac = createHmac("sha256", localKey.subarray(32)).update(body).digest();
  return Buffer.concat([body, mac]);
}

export async function makeProfile(dir: string) {
  await mkdir(join(dir, "sql"), { recursive: true });
  await mkdir(join(dir, "attachments.noindex", "ab"), { recursive: true });
  await writeFile(join(dir, "config.json"), JSON.stringify({ key: KEY }));
  const db = new Database(join(dir, "sql", "db.sqlite"));
  db.pragma("cipher='sqlcipher'");
  db.pragma("legacy=4");
  db.pragma(`key="x'${KEY}'"`);
  db.exec(`
    CREATE TABLE conversations (id STRING PRIMARY KEY, json TEXT, type STRING);
    CREATE TABLE messages (id STRING PRIMARY KEY, json TEXT, conversationId STRING, sent_at INTEGER, received_at INTEGER, type STRING, body TEXT);
    CREATE TABLE items (id STRING PRIMARY KEY, json TEXT);
  `);
  const conv = (c: Record<string, unknown> & { id: string; type: string }) =>
    db.prepare("INSERT INTO conversations VALUES (?, ?, ?)").run(c.id, JSON.stringify(c), c.type);
  conv({
    id: "c-me",
    type: "private",
    serviceId: "aci-me",
    profileName: "Jonas",
    profileFamilyName: "Berg",
  });
  conv({ id: "c-mara", type: "private", serviceId: "aci-mara", name: "Mara" });
  conv({ id: "c-lea", type: "private", serviceId: "aci-lea", profileFullName: "Lea Stein" });
  conv({ id: "c-group", type: "group", groupId: "g1", name: "Climbing crew" });
  db.prepare("INSERT INTO items VALUES ('uuid_id', ?)").run(
    JSON.stringify({ id: "uuid_id", value: "aci-me.1" }),
  );

  const photo = Buffer.from("a photo from signal");
  const localKey = randomBytes(64);
  await writeFile(
    join(dir, "attachments.noindex", "ab", "abcdef"),
    encryptAttachment(photo, localKey, 48),
  );
  await writeFile(join(dir, "attachments.noindex", "ab", "legacy"), "an old plain voice note");

  const msg = (
    m: Record<string, unknown> & {
      id: string;
      conversationId: string;
      sent_at: number;
      type: string;
    },
  ) =>
    db
      .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(m.id, JSON.stringify(m), m.conversationId, m.sent_at, m.sent_at, m.type, null);
  const t = (iso: string) => Date.parse(iso);
  msg({
    id: "m1",
    conversationId: "c-mara",
    type: "incoming",
    sent_at: t("2024-08-16T18:10:00Z"),
    sourceServiceId: "aci-mara",
    body: "Switching to Signal",
  });
  msg({
    id: "m2",
    conversationId: "c-mara",
    type: "outgoing",
    sent_at: t("2024-08-16T18:11:30Z"),
    body: "Sure. Pier at 8?",
    quote: { id: t("2024-08-16T18:10:00Z") },
    editHistory: [{}, {}],
  });
  msg({
    id: "m3",
    conversationId: "c-mara",
    type: "incoming",
    sent_at: t("2024-08-16T18:12:00Z"),
    sourceServiceId: "aci-mara",
    attachments: [
      {
        path: "ab/abcdef",
        contentType: "image/jpeg",
        size: photo.length,
        version: 2,
        localKey: localKey.toString("base64"),
      },
    ],
  });
  msg({
    id: "m4",
    conversationId: "c-mara",
    type: "incoming",
    sent_at: t("2024-08-16T18:13:00Z"),
    sourceServiceId: "aci-mara",
    attachments: [{ path: "ab/legacy", contentType: "audio/aac", flags: 1 }],
  });
  msg({
    id: "m5",
    conversationId: "c-mara",
    type: "keychange",
    sent_at: t("2024-08-16T18:14:00Z"),
  });
  msg({
    id: "m6",
    conversationId: "c-mara",
    type: "call-history",
    sent_at: t("2024-08-16T18:15:00Z"),
    callId: "x",
  });
  msg({
    id: "m7",
    conversationId: "c-mara",
    type: "incoming",
    sent_at: t("2024-08-16T18:16:00Z"),
    sourceServiceId: "aci-mara",
    body: "gone",
    isErased: true,
  });
  msg({
    id: "m8",
    conversationId: "c-mara",
    type: "incoming",
    sent_at: t("2024-08-16T18:17:00Z"),
    sourceServiceId: "aci-mara",
    attachments: [{ path: "ab/missing", contentType: "video/mp4" }],
  });
  // Not kept: a type of no interest, and a message with nothing to show.
  msg({
    id: "m9",
    conversationId: "c-mara",
    type: "joined-signal-notification",
    sent_at: t("2024-08-16T18:18:00Z"),
  });
  msg({
    id: "m10",
    conversationId: "c-mara",
    type: "incoming",
    sent_at: t("2024-08-16T18:19:00Z"),
    sourceServiceId: "aci-mara",
  });
  msg({
    id: "g1",
    conversationId: "c-group",
    type: "incoming",
    sent_at: t("2024-07-02T05:10:00Z"),
    sourceServiceId: "aci-lea",
    body: "Saturday?",
  });
  msg({
    id: "g2",
    conversationId: "c-group",
    type: "outgoing",
    sent_at: t("2024-07-02T05:11:00Z"),
    body: "In!",
  });
  db.close();
}
