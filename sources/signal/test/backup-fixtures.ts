// A Signal on-device backup the way Signal writes one (see src/backup.ts): a SignalBackups
// folder with a snapshot (metadata, main) and the encrypted attachments in files/.

import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { backupKey, messageBackupKeys, recoveryKey } from "../src/index.ts";

/** Libsignal's test recovery key (an Account Entropy Pool), shown in groups of four as Signal does. */
export const RECOVERY_KEY =
  "dtjs 858a sj6t v0jz sqrs mj0u bp33 5pis j98e 9ssn ss8m yoc0 8drh tckt yawv x45l";

// ---------- protobuf, as far as needed ----------

function varint(n: number | bigint): Buffer {
  let v = BigInt(n);
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return Buffer.from(out);
}

type Value = number | bigint | string | Buffer | Value[] | undefined;

/** A message from [field number, value] pairs: numbers as varints, the rest length-delimited. */
export function msg(...entries: [number, Value][]): Buffer {
  const parts: Buffer[] = [];
  for (const [n, v] of entries) {
    if (v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) {
      if (typeof one === "number" || typeof one === "bigint") {
        parts.push(varint((n << 3) | 0), varint(one));
      } else {
        const bytes = typeof one === "string" ? Buffer.from(one) : (one as Buffer);
        parts.push(varint((n << 3) | 2), varint(bytes.length), bytes);
      }
    }
  }
  return Buffer.concat(parts);
}

const delimited = (frames: Buffer[]) => Buffer.concat(frames.flatMap((f) => [varint(f.length), f]));

// ---------- the backup ----------

export interface Attachment {
  plain: Buffer;
  contentType: string;
  fileName?: string;
  /** A wrong hash in the backup: the file is not what was sent. */
  badHash?: boolean;
  /** Not in the backup (never downloaded). */
  missing?: boolean;
}

/** A FilePointer for an attachment; its file is written into files/. */
export async function pointer(files: string, a: Attachment): Promise<Buffer> {
  const localKey = randomBytes(64);
  const hash = createHash("sha256").update(a.plain).digest();
  if (!a.missing) {
    // Padded, as Signal pads attachments, then IV ‖ AES-256-CBC ‖ HMAC.
    const padded = Buffer.concat([a.plain, Buffer.alloc(37)]);
    const iv = randomBytes(16);
    const c = createCipheriv("aes-256-cbc", localKey.subarray(0, 32), iv);
    const body = Buffer.concat([iv, c.update(padded), c.final()]);
    const mac = createHmac("sha256", localKey.subarray(32)).update(body).digest();
    const name = createHash("sha256")
      .update(Buffer.concat([hash, localKey]))
      .digest("hex");
    await mkdir(join(files, name.slice(0, 2)), { recursive: true });
    await writeFile(join(files, name.slice(0, 2), name), Buffer.concat([body, mac]));
  }
  const locator = msg(
    [3, a.plain.length],
    [9, a.missing ? undefined : localKey],
    [10, a.badHash ? randomBytes(32) : hash],
  );
  return msg([4, a.contentType], [7, a.fileName], [13, locator]);
}

/** Writes SignalBackups/ with one snapshot of these frames, encrypted with RECOVERY_KEY. */
export async function writeBackup(
  dir: string,
  frames: Buffer[],
  options: { magic?: boolean; version?: number } = {},
) {
  const snapshot = join(dir, "signal-backup-2026-11-30-21-50-30");
  await mkdir(snapshot, { recursive: true });
  const key = backupKey(recoveryKey(RECOVERY_KEY));
  const backupId = randomBytes(16);
  // Metadata{version 1, backupId{iv, AES-256-CTR(metadata key, iv ‖ 0) of the id}}.
  const { hkdfSync } = await import("node:crypto");
  const metadataKey = Buffer.from(
    hkdfSync("sha256", key, Buffer.alloc(0), "20241011_SIGNAL_LOCAL_BACKUP_METADATA_KEY", 32),
  );
  const iv = randomBytes(12);
  const ctr = createCipheriv("aes-256-ctr", metadataKey, Buffer.concat([iv, Buffer.alloc(4)]));
  const encryptedId = Buffer.concat([ctr.update(backupId), ctr.final()]);
  await writeFile(join(snapshot, "metadata"), msg([1, 1], [2, msg([1, iv], [2, encryptedId])]));

  const keys = messageBackupKeys(key, backupId);
  const info = msg([1, options.version ?? 1], [2, Date.UTC(2026, 10, 30)], [4, "8.37.3"]);
  const plain = gzipSync(delimited([info, ...frames]));
  const civ = randomBytes(16);
  const c = createCipheriv("aes-256-cbc", keys.aes, civ);
  const body = Buffer.concat([civ, c.update(plain), c.final()]);
  const mac = createHmac("sha256", keys.hmac).update(body).digest();
  const prefix = options.magic
    ? Buffer.concat([Buffer.from("SBACKUP\x01", "latin1"), varint(3), Buffer.from("abc")])
    : Buffer.alloc(0);
  await writeFile(join(snapshot, "main"), Buffer.concat([prefix, body, mac]));
  await writeFile(join(snapshot, "files"), Buffer.alloc(0));
  await mkdir(join(dir, "files"), { recursive: true });
  return join(dir, "files");
}

// Frames: Frame{account 1, recipient 2, chat 3, chatItem 4}.
export const account = (given: string, family: string) => msg([1, msg([4, given], [5, family])]);
export const contact = (id: number, aci: Buffer, fields: [number, Value][]) =>
  msg([2, msg([1, id], [2, msg([1, aci], ...fields)])]);
export const group = (id: number, title: string) =>
  msg([2, msg([1, id], [3, msg([1, randomBytes(32)], [5, msg([2, msg([1, title])])])])]);
export const self = (id: number) => msg([2, msg([1, id], [5, Buffer.alloc(0)])]);
export const chat = (id: number, recipientId: number) => msg([3, msg([1, id], [2, recipientId])]);
export const item = (fields: [number, Value][]) => msg([4, msg(...fields)]);

/** A Reaction{emoji, authorId, sentTimestamp, sortOrder}. */
export const reaction = ([emoji, author, sent, order]: [string, number, number, number]) =>
  msg([1, emoji], [2, author], [3, sent], [4, order]);

/** A StandardMessage ChatItem's fields. */
export function standard(
  chatId: number,
  authorId: number,
  sent: number,
  outgoing: boolean,
  m: {
    text?: string;
    attachments?: Buffer[];
    /** The quoted message: when it was sent, and its author. */
    quote?: [number, number];
    longText?: Buffer;
    voice?: boolean;
    /** Reactions: [emoji, author, sent, sortOrder]. */
    reactions?: [string, number, number, number][];
  },
): [number, Value][] {
  return [
    [1, chatId],
    [2, authorId],
    [3, sent],
    [outgoing ? 9 : 8, Buffer.alloc(0)],
    [
      11,
      msg(
        [1, m.quote ? msg([1, m.quote[0]], [2, m.quote[1]]) : undefined],
        [2, m.text ? msg([1, m.text]) : undefined],
        [3, m.attachments?.map((p) => msg([1, p], [2, m.voice ? 1 : undefined]))],
        [5, m.longText],
        [6, m.reactions?.map(reaction)],
      ),
    ],
  ];
}
