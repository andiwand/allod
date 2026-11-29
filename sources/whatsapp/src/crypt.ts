// Decrypts WhatsApp's Android backups of the message database (msgstore.db.crypt15 and
// .crypt14) into a plain SQLite file. See "whatsapp-backup" in spec/sources.md.
//
// The format as read by wa-crypt-tools (github.com/ElDavoo/wa-crypt-tools, lib/db/dbfactory.py,
// db15.py, key15.py, utils.py):
//
//   varint      size of the header
//   header      protobuf BackupPrefix: field 3 (crypt15) or field 2 (crypt14) holds the IV
//   ciphertext  AES-256-GCM of the zlib-compressed SQLite database
//   tag         16 bytes, the GCM tag
//   md5         16 bytes, MD5 of everything before it (missing in "multifile" backups, where
//               the file ends with the tag)
//
// The crypt15 key: the 32-byte root key (the 64 hex digits WhatsApp shows) through WhatsApp's
// "encryption loop": HMAC-SHA256(key = HMAC-SHA256(key = 32 zero bytes, rootKey),
// "backup encryption" || 0x01). The crypt14 key is the last 32 bytes of the phone's `key` file.

import { createDecipheriv, createHash, createHmac } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, readFile, rm, stat } from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflate } from "node:zlib";

/** A protobuf field: varints as numbers (bigint when large), length-delimited as bytes. */
export type ProtoValue = number | bigint | Buffer;

/** Reads a varint at `offset`: its value and the offset after it. */
export function readVarint(buf: Buffer, offset: number): { value: bigint; next: number } {
  let value = 0n;
  let shift = 0n;
  for (let i = offset; i < buf.length && i < offset + 10; i++) {
    const byte = buf[i] as number;
    value |= BigInt(byte & 0x7f) << shift;
    shift += 7n;
    if ((byte & 0x80) === 0) return { value, next: i + 1 };
  }
  throw new Error("bad varint");
}

/** A tiny protobuf decoder: field number → values, in order. Groups are not supported. */
export function decodeProto(buf: Buffer): Map<number, ProtoValue[]> {
  const fields = new Map<number, ProtoValue[]>();
  let at = 0;
  while (at < buf.length) {
    const tag = readVarint(buf, at);
    at = tag.next;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    let value: ProtoValue;
    if (wire === 0) {
      const v = readVarint(buf, at);
      at = v.next;
      value = v.value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v.value) : v.value;
    } else if (wire === 2) {
      const len = readVarint(buf, at);
      const end = len.next + Number(len.value);
      if (end > buf.length) throw new Error("field longer than the message");
      value = buf.subarray(len.next, end);
      at = end;
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (at + size > buf.length) throw new Error("field longer than the message");
      value = buf.subarray(at, at + size);
      at += size;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
    if (field === 0) throw new Error("protobuf field 0");
    fields.set(field, [...(fields.get(field) ?? []), value]);
  }
  return fields;
}

/** The first length-delimited value of a field, if any. */
export function protoBytes(fields: Map<number, ProtoValue[]>, field: number): Buffer | undefined {
  const v = fields.get(field)?.find((x) => Buffer.isBuffer(x));
  return v as Buffer | undefined;
}

/** WhatsApp's key derivation for crypt15 (HKDF-like, one round). */
export function crypt15Key(rootKey: Buffer): Buffer {
  if (rootKey.length !== 32) throw new Error("the backup key must be 32 bytes (64 hex digits)");
  const privateKey = createHmac("sha256", Buffer.alloc(32)).update(rootKey).digest();
  return createHmac("sha256", privateKey)
    .update(Buffer.concat([Buffer.from("backup encryption"), Buffer.from([1])]))
    .digest();
}

/**
 * The key bytes from what the user gives: 64 hex digits (spaces and dashes allowed, as WhatsApp
 * shows them in groups), or the path of a key file (crypt15's `encrypted_backup.key` or
 * crypt14's `key`, Java-serialized byte arrays whose last 32 bytes are the key).
 */
export async function readBackupKey(given: string): Promise<Buffer> {
  const hex = given.replace(/[\s-]/g, "");
  if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, "hex");
  let file: Buffer;
  try {
    file = await readFile(given);
  } catch {
    throw new Error("the key is neither 64 hex digits nor a key file");
  }
  if (file.length < 32) throw new Error(`${given}: too short for a key file`);
  return file.subarray(file.length - 32);
}

export interface BackupHeader {
  /** "crypt15" (end-to-end key) or "crypt14" (key file). */
  format: "crypt15" | "crypt14";
  iv: Buffer;
  /** Where the ciphertext starts. */
  offset: number;
}

/** Reads the header at the start of an encrypted backup. */
export function parseHeader(head: Buffer): BackupHeader {
  let size: { value: bigint; next: number };
  try {
    size = readVarint(head, 0);
  } catch {
    throw new Error("not a WhatsApp backup (no header)");
  }
  const end = size.next + Number(size.value);
  if (size.value === 0n || end > head.length) throw new Error("not a WhatsApp backup (no header)");
  let fields: Map<number, ProtoValue[]>;
  try {
    fields = decodeProto(head.subarray(size.next, end));
  } catch {
    throw new Error(
      "not a crypt14/crypt15 backup (crypt12 and older are not supported; update WhatsApp and back up again)",
    );
  }
  for (const [field, subfield, format] of [
    [3, 1, "crypt15"],
    [2, 5, "crypt14"],
  ] as const) {
    const inner = protoBytes(fields, field);
    if (!inner) continue;
    const iv = protoBytes(decodeProto(inner), subfield);
    if (iv?.length === 16) return { format, iv, offset: end };
  }
  throw new Error(
    "not a crypt14/crypt15 backup (crypt12 and older are not supported; update WhatsApp and back up again)",
  );
}

async function md5Of(path: string, end: number): Promise<Buffer> {
  const hash = createHash("md5");
  if (end > 0) {
    for await (const chunk of createReadStream(path, { end: end - 1 }))
      hash.update(chunk as Buffer);
  }
  return hash.digest();
}

async function readAt(path: string, position: number, length: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, position);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** A zlib stream starts with 0x78 and a header that is a multiple of 31. */
const looksLikeZlib = (b: Buffer) =>
  b.length >= 2 &&
  ((b[0] as number) & 0x0f) === 8 &&
  (((b[0] as number) << 8) | (b[1] as number)) % 31 === 0;

/**
 * Decrypts `path` (crypt15 or crypt14) to the plain SQLite file `out`. `key` is the root key
 * (crypt15) or the AES key from the key file (crypt14). Throws a clear error for a wrong key or
 * a damaged file; `out` is removed then.
 */
export async function decryptBackup(path: string, key: Buffer, out: string): Promise<BackupHeader> {
  const { size } = await stat(path);
  const header = parseHeader(await readAt(path, 0, Math.min(size, 64 * 1024)));
  const aesKey = header.format === "crypt15" ? crypt15Key(key) : key;
  if (aesKey.length !== 32) throw new Error("the backup key must be 32 bytes");
  if (size < header.offset + 16) throw new Error("the backup is cut short");

  // With a checksum the file ends in tag + MD5; without (multifile backups) in the tag.
  let tagAt = size - 16;
  let checked = false;
  if (size >= header.offset + 32) {
    const md5 = await readAt(path, size - 16, 16);
    if ((await md5Of(path, size - 16)).equals(md5)) {
      tagAt = size - 32;
      checked = true;
    }
  }
  if (tagAt <= header.offset) throw new Error("the backup is cut short");
  const tag = await readAt(path, tagAt, 16);

  // A quick look at the first block: a wrong key gives no zlib header.
  const first = await readAt(path, header.offset, Math.min(16, tagAt - header.offset));
  const peek = createDecipheriv("aes-256-gcm", aesKey, header.iv).update(first);
  if (!looksLikeZlib(peek)) {
    throw new Error(
      header.format === "crypt15"
        ? "the key doesn't fit this backup (check the 64-digit key of the end-to-end encrypted backup)"
        : "the key file doesn't fit this backup",
    );
  }

  const decipher = createDecipheriv("aes-256-gcm", aesKey, header.iv);
  decipher.setAuthTag(tag);
  // Ciphertext ends right before the tag; createReadStream's end is inclusive.
  const source = createReadStream(path, { start: header.offset, end: tagAt - 1 });
  try {
    await pipeline(source, decipher, createInflate(), sqliteCheck(), createWriteStream(out));
  } catch (error) {
    await rm(out, { force: true });
    const message = (error as Error).message;
    if (/authenticate/i.test(message)) {
      throw new Error(
        checked
          ? "the backup doesn't match its key (wrong key?)"
          : "the backup is damaged or the key is wrong (its authentication failed)",
      );
    }
    throw new Error(`can't decrypt the backup (damaged, or the wrong key): ${message}`);
  }
  return header;
}

/** Fails early when the decrypted data isn't an SQLite database. */
function sqliteCheck(): Transform {
  let seen = Buffer.alloc(0);
  let ok = false;
  return new Transform({
    transform(chunk: Buffer, _e, done) {
      if (!ok) {
        seen = Buffer.concat([seen, chunk]);
        if (seen.length >= 16) {
          if (seen.subarray(0, 16).toString("latin1") !== "SQLite format 3\u0000") {
            done(new Error("the decrypted backup is not an SQLite database"));
            return;
          }
          ok = true;
        }
      }
      done(null, chunk);
    },
    flush(done) {
      done(ok ? null : new Error("the decrypted backup is not an SQLite database"));
    },
  });
}
