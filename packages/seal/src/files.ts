// Encrypted files: standard age files for the place's recipients (they open with the `age`
// command), whole or as streams; and parts of them (a video seeking): the header gives the file
// key, then only the 64 KiB chunks asked for are read and decrypted.
//
// age's payload (https://age-encryption.org/v1): after the header, a 16-byte nonce; the payload
// key is HKDF-SHA-256(ikm = file key, salt = nonce, info = "payload"); the plaintext is cut into
// 64 KiB chunks, each sealed with ChaCha20-Poly1305 (16-byte tag) under the nonce
// "11-byte big-endian chunk counter ‖ 1 if it is the last chunk, else 0". Only the last chunk
// may be shorter; it is empty only if the whole file is.

import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { Decrypter, Encrypter } from "age-encryption";
import { SealError } from "./errors.ts";

export const CHUNK = 64 * 1024;
export const TAG = 16;
const SEALED_CHUNK = CHUNK + TAG;
const NONCE = 16;
const MAGIC = "age-encryption.org/v1\n";

function encrypter(recipients: readonly string[]): Encrypter {
  if (!recipients.length) throw new SealError("recipients", "There is nobody to encrypt for.");
  const e = new Encrypter();
  for (const r of recipients) {
    try {
      e.addRecipient(r);
    } catch {
      throw new SealError("recipients", `“${r.slice(0, 20)}…” isn't a public key.`);
    }
  }
  return e;
}

function decrypter(identity: string): Decrypter {
  const d = new Decrypter();
  try {
    d.addIdentity(identity.trim());
  } catch {
    throw new SealError("identity", "This isn't an Allod key (AGE-SECRET-KEY-PQ-1…).");
  }
  return d;
}

/** age's errors, said plainly. */
function plainError(error: unknown): SealError {
  if (error instanceof SealError) return error;
  const message = (error as Error).message ?? "";
  if (/no identity matched/.test(message))
    return new SealError("identity", "This file isn't encrypted for your key.");
  return new SealError("damaged", "This encrypted file is damaged or cut off.");
}

/** Bytes as an age file for the recipients. */
export async function encryptBytes(
  recipients: readonly string[],
  plain: Uint8Array | string,
): Promise<Uint8Array> {
  return encrypter(recipients).encrypt(plain);
}

/** An age file's content, with the identity. */
export async function decryptBytes(identity: string, sealed: Uint8Array): Promise<Uint8Array> {
  try {
    return await decrypter(identity).decrypt(sealed);
  } catch (error) {
    throw plainError(error);
  }
}

/** A stream as an age file for the recipients, chunk by chunk (nothing kept whole in memory). */
export async function encryptStream(
  recipients: readonly string[],
  plain: ReadableStream<Uint8Array>,
): Promise<ReadableStream<Uint8Array>> {
  return encrypter(recipients).encrypt(plain);
}

/**
 * An age file as a stream of its content. The header is read before this resolves (a wrong key
 * fails here); a damaged chunk fails the stream when it is reached.
 */
export async function decryptStream(
  identity: string,
  sealed: ReadableStream<Uint8Array>,
): Promise<ReadableStream<Uint8Array>> {
  try {
    return await decrypter(identity).decrypt(sealed);
  } catch (error) {
    throw plainError(error);
  }
}

// ---------- parts of a file ----------

/** Where an age file's header ends and its payload begins. */
export interface SealedHead {
  /** The textual header with its MAC line: what `fileKeyOf` needs. */
  header: Uint8Array;
  /** The payload's 16-byte nonce. */
  nonce: Uint8Array;
  /** Where the first chunk begins (header + nonce). */
  payloadStart: number;
}

/** How many bytes to read first to find the header (one hybrid recipient takes about 1.6 KB). */
export const HEAD_GUESS = 8 * 1024;

/**
 * The header of an age file from its first bytes; undefined if more bytes are needed (read
 * twice as many). Throws if the bytes aren't an age file.
 */
export function readHead(bytes: Uint8Array): SealedHead | undefined {
  const magic = new TextDecoder().decode(bytes.subarray(0, MAGIC.length));
  if (magic.length < MAGIC.length ? !MAGIC.startsWith(magic) : magic !== MAGIC)
    throw new SealError("damaged", "This isn't an encrypted file (age).");
  // The MAC line "--- …\n" ends the header; stanza lines never start with "---".
  for (let i = MAGIC.length - 1; i + 4 < bytes.length; i++) {
    if (
      bytes[i] === 0x0a &&
      bytes[i + 1] === 0x2d &&
      bytes[i + 2] === 0x2d &&
      bytes[i + 3] === 0x2d &&
      bytes[i + 4] === 0x20
    ) {
      const end = bytes.indexOf(0x0a, i + 5);
      if (end < 0) return undefined;
      const headerLength = end + 1;
      if (bytes.length < headerLength + NONCE) return undefined;
      return {
        header: bytes.slice(0, headerLength),
        nonce: bytes.slice(headerLength, headerLength + NONCE),
        payloadStart: headerLength + NONCE,
      };
    }
  }
  if (bytes.length > 1024 * 1024) throw new SealError("damaged", "This encrypted file is damaged.");
  return undefined;
}

/** The file key in a header, with the identity (one ML-KEM and X25519 step). */
export async function fileKeyOf(identity: string, header: Uint8Array): Promise<Uint8Array> {
  try {
    return await decrypter(identity).decryptHeader(header);
  } catch (error) {
    throw plainError(error);
  }
}

/** The key that seals the chunks: HKDF-SHA-256(file key, nonce, "payload"). */
export function payloadKeyOf(fileKey: Uint8Array, nonce: Uint8Array): Uint8Array {
  return hkdf(sha256, fileKey, nonce, new TextEncoder().encode("payload"), 32);
}

/** The plain size of an age file of `cipherSize` bytes whose payload starts at `payloadStart`. */
export function plainSizeOf(cipherSize: number, payloadStart: number): number {
  const payload = cipherSize - payloadStart;
  if (payload < TAG) throw new SealError("damaged", "This encrypted file is cut off.");
  if (payload === TAG) return 0;
  const full = Math.floor(payload / SEALED_CHUNK);
  const rest = payload % SEALED_CHUNK;
  if (rest > 0 && rest <= TAG) throw new SealError("damaged", "This encrypted file is cut off.");
  return payload - full * TAG - (rest > 0 ? TAG : 0);
}

/** The size of an age file's payload (nonce excluded) for a plain size. */
export function payloadSizeOf(plainSize: number): number {
  const chunks = Math.max(1, Math.ceil(plainSize / CHUNK));
  return plainSize + chunks * TAG;
}

export interface CipherRange {
  /** The bytes of the age file to read: [start, end). */
  start: number;
  end: number;
  /** The plain range they give, clamped to the file: [plainStart, plainEnd). */
  plainStart: number;
  plainEnd: number;
}

/**
 * Which bytes of the age file to read for the plain range [start, end) (end is clamped to the
 * plain size). An empty range needs nothing (start === end).
 */
export function cipherRangeOf(
  payloadStart: number,
  cipherSize: number,
  start: number,
  end: number,
): CipherRange {
  const size = plainSizeOf(cipherSize, payloadStart);
  const plainEnd = Math.min(end, size);
  const plainStart = Math.min(Math.max(0, start), plainEnd);
  if (plainStart === plainEnd)
    return { start: payloadStart, end: payloadStart, plainStart, plainEnd };
  const first = Math.floor(plainStart / CHUNK);
  const last = Math.floor((plainEnd - 1) / CHUNK);
  return {
    start: payloadStart + first * SEALED_CHUNK,
    end: Math.min(payloadStart + (last + 1) * SEALED_CHUNK, cipherSize),
    plainStart,
    plainEnd,
  };
}

function chunkNonce(index: number, last: boolean): Uint8Array {
  const nonce = new Uint8Array(12);
  let n = index;
  for (let i = 10; i >= 0 && n > 0; i--) {
    nonce[i] = n % 256;
    n = Math.floor(n / 256);
  }
  nonce[11] = last ? 1 : 0;
  return nonce;
}

/**
 * The plain bytes [start, end) from the bytes read for `cipherRangeOf(…)` (they begin at its
 * `start`), with the payload key. Throws SealError("damaged") if a chunk was changed.
 */
export function decryptRange(
  payloadKey: Uint8Array,
  payloadStart: number,
  cipherSize: number,
  bytes: Uint8Array,
  start: number,
  end: number,
): Uint8Array {
  const range = cipherRangeOf(payloadStart, cipherSize, start, end);
  if (range.plainStart === range.plainEnd) return new Uint8Array(0);
  if (bytes.length < range.end - range.start)
    throw new SealError("damaged", "Fewer bytes came than were asked for.");
  const size = plainSizeOf(cipherSize, payloadStart);
  const chunks = Math.max(1, Math.ceil(size / CHUNK));
  const first = Math.floor(range.plainStart / CHUNK);
  const last = Math.floor((range.plainEnd - 1) / CHUNK);
  const out = new Uint8Array(range.plainEnd - range.plainStart);
  let written = 0;
  for (let c = first; c <= last; c++) {
    const at = (c - first) * SEALED_CHUNK;
    const sealed = bytes.subarray(at, Math.min(at + SEALED_CHUNK, range.end - range.start));
    let plain: Uint8Array;
    try {
      plain = chacha20poly1305(payloadKey, chunkNonce(c, c === chunks - 1)).decrypt(sealed);
    } catch {
      throw new SealError("damaged", "This encrypted file is damaged.");
    }
    const from = c === first ? range.plainStart - c * CHUNK : 0;
    const to = c === last ? range.plainEnd - c * CHUNK : plain.length;
    out.set(plain.subarray(from, to), written);
    written += to - from;
  }
  return out;
}

/** Reads the bytes [start, end) of an age file (from a server: an HTTP range request). */
export type ReadRange = (start: number, end: number) => Promise<Uint8Array>;

/**
 * Random access into an age file: the header is read and opened once, then each `read` fetches
 * and decrypts only the chunks it needs.
 */
export class SealedReader {
  /** The plain size. */
  readonly size: number;
  /** The file key, to keep (in memory) and open the file again without the identity. */
  readonly fileKey: Uint8Array;
  private readonly key: Uint8Array;
  private readonly payloadStart: number;
  private readonly cipherSize: number;
  private readonly readRange: ReadRange;

  private constructor(
    readRange: ReadRange,
    cipherSize: number,
    head: SealedHead,
    fileKey: Uint8Array,
  ) {
    this.readRange = readRange;
    this.cipherSize = cipherSize;
    this.payloadStart = head.payloadStart;
    this.fileKey = fileKey;
    this.key = payloadKeyOf(fileKey, head.nonce);
    this.size = plainSizeOf(cipherSize, head.payloadStart);
  }

  /** The header of an age file of `cipherSize` bytes, read in as few requests as it takes. */
  static async head(readRange: ReadRange, cipherSize: number): Promise<SealedHead> {
    let n = Math.min(HEAD_GUESS, cipherSize);
    for (;;) {
      const head = readHead(await readRange(0, n));
      if (head) return head;
      if (n >= cipherSize) throw new SealError("damaged", "This encrypted file is cut off.");
      n = Math.min(n * 2, cipherSize);
    }
  }

  /** Opens an age file with the identity, or with its file key if known. */
  static async open(
    key: { identity: string } | { fileKey: Uint8Array },
    readRange: ReadRange,
    cipherSize: number,
  ): Promise<SealedReader> {
    const head = await SealedReader.head(readRange, cipherSize);
    const fileKey = "fileKey" in key ? key.fileKey : await fileKeyOf(key.identity, head.header);
    return new SealedReader(readRange, cipherSize, head, fileKey);
  }

  /** The plain bytes [start, end); end is clamped to the size. */
  async read(start: number, end: number): Promise<Uint8Array> {
    const range = cipherRangeOf(this.payloadStart, this.cipherSize, start, end);
    if (range.start === range.end) return new Uint8Array(0);
    const bytes = await this.readRange(range.start, range.end);
    return decryptRange(this.key, this.payloadStart, this.cipherSize, bytes, start, end);
  }
}

/** Reads the plain bytes [start, end) of what is being encrypted (a File's slice). */
export type ReadPlain = (start: number, end: number) => Promise<Uint8Array>;

/**
 * An age file made piece by piece: the header is made once (with a fresh file key), then any
 * byte range of the encrypted file is made from the plain bytes it covers. So a big file is
 * encrypted while it uploads, in pieces, and a piece sent again (a retry) comes out the same.
 * The result is a standard age file, as `encryptBytes` makes.
 */
export class SealingFile {
  /** The size of the encrypted file. */
  readonly size: number;
  readonly plainSize: number;
  private readonly head: Uint8Array;
  private readonly key: Uint8Array;
  private readonly readPlain: ReadPlain;

  private constructor(head: Uint8Array, key: Uint8Array, plainSize: number, readPlain: ReadPlain) {
    this.head = head;
    this.key = key;
    this.plainSize = plainSize;
    this.readPlain = readPlain;
    this.size = head.length + payloadSizeOf(plainSize);
  }

  static async start(
    recipients: readonly string[],
    plainSize: number,
    readPlain: ReadPlain,
  ): Promise<SealingFile> {
    // age makes the header (stanzas for the recipients, the MAC) for an empty file; a recipient
    // of our own that adds no stanza sees the file key, which the rest needs.
    let fileKey: Uint8Array | undefined;
    const e = encrypter(recipients);
    e.addRecipient({
      wrapFileKey(key: Uint8Array) {
        fileKey = key.slice();
        return [];
      },
    });
    const empty = await e.encrypt(new Uint8Array(0));
    const head = readHead(empty);
    if (!head || !fileKey) throw new SealError("damaged", "The encrypted file couldn't be begun.");
    const key = payloadKeyOf(fileKey, head.nonce);
    fileKey.fill(0);
    return new SealingFile(empty.slice(0, head.payloadStart), key, plainSize, readPlain);
  }

  /** The encrypted bytes [start, end). */
  async slice(start: number, end: number): Promise<Uint8Array> {
    const from = Math.max(0, start);
    const to = Math.min(end, this.size);
    if (to <= from) return new Uint8Array(0);
    const out = new Uint8Array(to - from);
    let at = from;
    if (at < this.head.length) {
      const part = this.head.subarray(at, Math.min(to, this.head.length));
      out.set(part, 0);
      at += part.length;
    }
    if (at < to) {
      const chunks = Math.max(1, Math.ceil(this.plainSize / CHUNK));
      const first = Math.floor((at - this.head.length) / SEALED_CHUNK);
      const last = Math.floor((to - 1 - this.head.length) / SEALED_CHUNK);
      const plain = await this.readPlain(
        first * CHUNK,
        Math.min((last + 1) * CHUNK, this.plainSize),
      );
      for (let c = first; c <= last; c++) {
        const p = plain.subarray(
          (c - first) * CHUNK,
          Math.min((c - first + 1) * CHUNK, plain.length),
        );
        const sealed = chacha20poly1305(this.key, chunkNonce(c, c === chunks - 1)).encrypt(p);
        const chunkStart = this.head.length + c * SEALED_CHUNK;
        const a = Math.max(at, chunkStart) - chunkStart;
        const b = Math.min(to, chunkStart + sealed.length) - chunkStart;
        out.set(sealed.subarray(a, b), chunkStart + a - from);
        at = chunkStart + b;
      }
    }
    return out;
  }
}
