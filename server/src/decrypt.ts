// Decrypting on the server, for a session that chose it (see "Decrypting in the browser or on
// the server" in spec/encryption.md): encrypted files are opened on the fly with the identity the
// session gave, streamed with ranges, and turned into thumbnails in memory. Nothing plain is
// written to disk; thumbnails are kept in memory only, a little while.

import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { SealedReader } from "@allod/seal";
import sharp from "sharp";
import type { Context } from "./context.ts";
import { HttpError, type Request } from "./http.ts";
import type { User } from "./state.ts";

/** The identity the session gave the server, or 423 (the app gives it again, or asks). */
export function serverKey(ctx: Context, user: User, session: string | undefined): string {
  const identity = ctx.keys.sessionIdentity(user, session);
  if (!identity) throw new HttpError(423, "the server doesn't hold your key now; unlock again");
  return identity;
}

/** Opens an encrypted file on disk for random access. */
export async function openSealed(path: string, identity: string): Promise<SealedReader> {
  const info = await stat(path).catch(() => {
    throw new HttpError(404, "no such file");
  });
  const handle = await open(path, "r");
  const readRange = async (start: number, end: number) => {
    const buf = new Uint8Array(end - start);
    let at = 0;
    while (at < buf.length) {
      const { bytesRead } = await handle.read(buf, at, buf.length - at, start + at);
      if (!bytesRead) break;
      at += bytesRead;
    }
    return buf.subarray(0, at);
  };
  try {
    const reader = await SealedReader.open({ identity }, readRange, info.size);
    // The handle closes with the reader's last use (by the caller's `finally`).
    (reader as SealedReader & { close?: () => Promise<void> }).close = () => handle.close();
    return reader;
  } catch {
    await handle.close();
    throw new HttpError(403, "this file isn't encrypted for your key, or it is damaged");
  }
}

const closeOf = (r: SealedReader) =>
  (r as SealedReader & { close?: () => Promise<void> }).close?.() ?? Promise.resolve();

/** Types a browser shows without running anything; other files are downloads. */
const INLINE = /^(image\/(?!svg)[\w.+-]+|video\/[\w.+-]+|audio\/[\w.+-]+)$/;

/** Sends an encrypted file decrypted: Range requests are answered from the chunks they need. */
export async function sendDecrypted(
  req: Request,
  path: string,
  identity: string,
  options: { name: string; type: string; download?: boolean },
): Promise<void> {
  const reader = await openSealed(path, identity);
  try {
    const size = reader.size;
    const type = options.type || "application/octet-stream";
    const inline = INLINE.test(type) && !options.download;
    const headers: Record<string, string | number> = {
      "content-type": inline ? type : "application/octet-stream",
      "cache-control": "private, no-store",
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(options.name)}`,
    };
    let start = 0;
    let end = size;
    let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.raw.headers.range ?? ""));
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        end = range[2] ? Math.min(Number(range[2]) + 1, size) : size;
      } else {
        start = Math.max(0, size - Number(range[2]));
      }
      if (start >= size || start >= end) {
        req.res.writeHead(416, { "content-range": `bytes */${size}` });
        req.res.end();
        return;
      }
      status = 206;
      headers["content-range"] = `bytes ${start}-${end - 1}/${size}`;
    }
    headers["content-length"] = end - start;
    req.res.writeHead(status, headers);
    if (req.method === "HEAD") {
      req.res.end();
      return;
    }
    const STEP = 1024 * 1024;
    for (let at = start; at < end; at += STEP) {
      const part = await reader.read(at, Math.min(at + STEP, end));
      if (!req.res.write(part))
        await new Promise<void>((done) => req.res.once("drain", () => done()));
      if (req.res.destroyed) break;
    }
    req.res.end();
  } finally {
    await closeOf(reader);
  }
}

/** An encrypted file's plain bytes as a stream (for a zip), read a megabyte at a time. */
export async function decryptedStream(path: string, identity: string): Promise<Readable> {
  const reader = await openSealed(path, identity);
  return Readable.from(
    (async function* () {
      try {
        for (let at = 0; at < reader.size; at += 1 << 20)
          yield Buffer.from(await reader.read(at, Math.min(at + (1 << 20), reader.size)));
      } finally {
        await closeOf(reader);
      }
    })(),
  );
}

/** An encrypted file's plain bytes, in memory (up to `limit`). */
export async function decryptToMemory(
  path: string,
  identity: string,
  limit = 256 * 1024 * 1024,
): Promise<Uint8Array> {
  const reader = await openSealed(path, identity);
  try {
    if (reader.size > limit) throw new HttpError(413, "this file is too big to open here");
    return await reader.read(0, reader.size);
  } finally {
    await closeOf(reader);
  }
}

// ---------- thumbnails, in memory ----------

const MAX_CACHE = 64 * 1024 * 1024;
const thumbs = new Map<string, Uint8Array>();
let cached = 0;

/** Two at a time: each holds a whole decrypted picture in memory while it is made. */
let running = 0;
const waiting: (() => void)[] = [];
async function oneOfTwo<T>(task: () => Promise<T>): Promise<T> {
  if (running >= 2) await new Promise<void>((go) => waiting.push(go));
  running++;
  try {
    return await task();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

/** A WebP thumbnail of an encrypted picture, made in memory and kept there a while. */
export async function decryptedThumb(
  path: string,
  identity: string,
  size: "s" | "l",
): Promise<Uint8Array | undefined> {
  const info = await stat(path).catch(() => undefined);
  if (!info) return undefined;
  // Only the key that made it gets it back: another user of a shared place has their own.
  const who = createHash("sha256").update(identity).digest("hex").slice(0, 16);
  const key = `${who}\0${path}\0${info.size}\0${info.mtimeMs}\0${size}`;
  const hit = thumbs.get(key);
  if (hit) {
    thumbs.delete(key);
    thumbs.set(key, hit);
    return hit;
  }
  const edge = size === "s" ? 512 : 2048;
  const made = await oneOfTwo(async () =>
    sharp(await decryptToMemory(path, identity, 128 * 1024 * 1024), { failOn: "none" })
      .rotate()
      .resize(edge, edge, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: size === "s" ? 72 : 82 })
      .toBuffer()
      .then(
        (b) => new Uint8Array(b),
        () => undefined,
      ),
  );
  if (!made) return undefined;
  thumbs.set(key, made);
  cached += made.length;
  for (const [k, v] of thumbs) {
    if (cached <= MAX_CACHE) break;
    thumbs.delete(k);
    cached -= v.length;
  }
  return made;
}

/** Forgets the thumbnails made (on lock, sign-out). */
export function forgetDecrypted(): void {
  thumbs.clear();
  cached = 0;
}

export function sendBytes(req: Request, bytes: Uint8Array, type: string): void {
  req.res.writeHead(200, {
    "content-type": type,
    "cache-control": "private, no-store",
    "content-length": bytes.length,
  });
  req.res.end(bytes);
}
