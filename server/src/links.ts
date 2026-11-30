// Imports from a link: the server downloads the file itself, into an upload like one the browser
// sent, so the import page goes on as if it had been dropped. For download links that need no
// signing in (a shared file on Google Drive or Dropbox, a Nextcloud share, a backup on a web
// server). Only public addresses: never this machine or its network, also not through a
// redirect or a name that resolves there.

import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { createWriteStream } from "node:fs";
import { open, rename, stat, truncate } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";

export class LinkError extends Error {}

/** Addresses of this machine, the local network, link-local (cloud metadata) and the like. */
const local = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const)
  local.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  // Unspecified, loopback and the old IPv4-compatible form (::127.0.0.1).
  ["::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  local.addSubnet(net, prefix, "ipv6");

/** Whether an IP address is out on the internet. */
export function publicAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return publicAddress(mapped[1] as string);
  // NAT64 (64:ff9b::/96): an IPv4 address in its last 32 bits, which must be public itself.
  const nat64 = /^64:ff9b::(?:([\da-f]{1,4}):([\da-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i.exec(address);
  if (nat64) {
    if (nat64[3]) return publicAddress(nat64[3]);
    const hi = Number.parseInt(nat64[1] as string, 16);
    const lo = Number.parseInt(nat64[2] as string, 16);
    return publicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (/^64:ff9b:/i.test(address)) return false;
  const family = isIP(address);
  if (family === 4) return !local.check(address, "ipv4");
  if (family === 6) return !local.check(address, "ipv6");
  return false;
}

/** Resolves names as usual, but refuses ones that lead to the local network. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, options, (error, address, family) => {
    if (error) return callback(error, address, family);
    const all: LookupAddress[] = Array.isArray(address)
      ? address
      : [{ address, family: family ?? 4 }];
    if (all.some((a) => !publicAddress(a.address)))
      return callback(
        new LinkError(`${hostname} is on the server's own network; Allod doesn't fetch from there`),
        address,
        family,
      );
    callback(null, address, family);
  });
};

/**
 * The address that downloads the file, for sharing pages that only show it: Google Drive's
 * "anyone with the link" files and Dropbox's shared files.
 */
export function directLink(given: string): URL {
  let url: URL;
  try {
    url = new URL(given.trim());
  } catch {
    throw new LinkError("that isn't a link (it starts with https://)");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new LinkError("only http:// and https:// links");
  if (url.username || url.password) throw new LinkError("a link with a password in it isn't taken");
  const host = url.hostname.toLowerCase();
  if (host === "drive.google.com" || host === "docs.google.com") {
    const id =
      /\/file\/d\/([\w-]+)/.exec(url.pathname)?.[1] ??
      (/^\/(open|uc)$/.test(url.pathname) ? url.searchParams.get("id") : null);
    if (id) {
      // confirm=t: past the "can't scan this for viruses" page that big files get.
      return new URL(
        `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`,
      );
    }
  }
  if (host === "www.dropbox.com" || host === "dropbox.com") {
    url.searchParams.delete("raw");
    url.searchParams.set("dl", "1");
  }
  return url;
}

export interface Opened {
  res: IncomingMessage;
  /** Where the file came from in the end (after redirects). */
  url: URL;
  /** From Content-Disposition, or the address. */
  name: string;
  /** Bytes still to come in this answer, if said. */
  length: number | undefined;
  /** The whole file's size, if said. */
  size: number | undefined;
  /** A 206: the rest from where it was asked to go on. */
  partial: boolean;
  /** It can go on after a dropped connection. */
  ranges: boolean;
  /** ETag or Last-Modified: going on only if the file is still the same. */
  validator: string | undefined;
}

const SIGN_IN = /(^|\.)(accounts\.google\.com|login\.microsoftonline\.com|login\.live\.com)$/;

/**
 * Asks for a link, following redirects (each to a public address), up to the answer with the
 * file. `from`: go on from this byte (if `validator` still holds).
 */
export async function openLink(
  start: URL,
  options: { localOk?: boolean; signal?: AbortSignal; from?: number; validator?: string } = {},
): Promise<Opened> {
  let url = start;
  for (let hop = 0; hop < 10; hop++) {
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new LinkError(`the link went on to an address Allod doesn't fetch (${url.protocol})`);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (!options.localOk && isIP(host) && !publicAddress(host))
      throw new LinkError(`${host} is on the server's own network; Allod doesn't fetch from there`);
    if (SIGN_IN.test(url.hostname))
      throw new LinkError(
        "this link needs signing in, so the server can't fetch it. Share the file with anyone who has the link, or download it and drop it here",
      );
    const headers: Record<string, string> = { "user-agent": "Allod", accept: "*/*" };
    if (options.from) {
      headers.range = `bytes=${options.from}-`;
      if (options.validator) headers["if-range"] = options.validator;
    }
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
        url,
        {
          headers,
          ...(options.localOk ? {} : { lookup: publicLookup }),
          ...(options.signal ? { signal: options.signal } : {}),
          timeout: 60_000,
        },
        resolve,
      );
      // Not a LinkError: a server that stalls is tried again, like a dropped connection.
      req.on("timeout", () => req.destroy(new Error("the server of the link stopped answering")));
      req.on("error", reject);
      req.end();
    });
    const status = res.statusCode ?? 0;
    const location = res.headers.location;
    if (status >= 300 && status < 400) {
      res.resume();
      if (!location) throw new LinkError(`the link answered ${status} without saying where to`);
      url = new URL(location, url);
      continue;
    }
    if (status >= 400) {
      res.resume();
      if (status === 401 || status === 403)
        throw new LinkError(
          `the link needs signing in or has run out (${status}); the server can only fetch links that work without signing in`,
        );
      if (status === 404 || status === 410)
        throw new LinkError(`there's nothing at this link (any more) (${status})`);
      if (status === 416) throw new LinkError("the file at the link changed; fetch it again");
      throw new LinkError(`the link answered ${status}`);
    }
    const type = String(res.headers["content-type"] ?? "").toLowerCase();
    if (type.startsWith("text/html") || type.startsWith("application/xhtml")) {
      res.resume();
      throw new LinkError(
        "this link opens a web page, not a file. It may need signing in (Google Takeout's links do), or the page has a download button: use the address that button downloads from",
      );
    }
    const length = Number(res.headers["content-length"]);
    const partial = status === 206;
    const total = /\/(\d+)\s*$/.exec(String(res.headers["content-range"] ?? ""))?.[1];
    const size = partial ? (total ? Number(total) : undefined) : length >= 0 ? length : undefined;
    const etag = res.headers.etag;
    return {
      res,
      url,
      name: dispositionName(res.headers["content-disposition"]) ?? nameIn(url),
      length: Number.isSafeInteger(length) && length >= 0 ? length : undefined,
      size: size !== undefined && Number.isSafeInteger(size) ? size : undefined,
      partial,
      ranges: partial || res.headers["accept-ranges"] === "bytes",
      validator:
        etag && !etag.startsWith("W/") ? etag : (res.headers["last-modified"] ?? undefined),
    };
  }
  throw new LinkError("the link sends the server round in circles (too many redirects)");
}

/** The file name a server gives (`filename*=UTF-8''…` before `filename="…"`). */
export function dispositionName(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (star) {
    try {
      const name = decodeURIComponent((star[2] as string).trim().replace(/^"|"$/g, ""));
      if (name) return name;
    } catch {}
  }
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header);
  const name = plain?.[1]?.replace(/\\(.)/g, "$1") ?? plain?.[2]?.trim();
  return name || undefined;
}

function nameIn(url: URL): string {
  const last = url.pathname.split("/").filter(Boolean).at(-1) ?? "";
  try {
    return decodeURIComponent(last) || "download";
  } catch {
    return last || "download";
  }
}

/** A name safe as one file name, as the browser's uploads are made safe. */
export function safeName(name: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what goes
  const safe = basename(name.replace(/[\\/\x00-\x1f\x7f]/g, "_"))
    .trim()
    .slice(0, 200);
  return safe && safe !== "." && safe !== ".." ? safe : "download";
}

/**
 * The extension an archive needs to be told (from its first bytes), for a name a link gave
 * without one ("download", "export.php"); else undefined.
 */
export async function missingExtension(path: string): Promise<string | undefined> {
  if (/\.[a-z0-9]{1,5}$/i.test(path) && !/\.(bin|php|aspx?|cgi|jsp|download)$/i.test(path))
    return undefined;
  const file = await open(path, "r");
  try {
    const head = Buffer.alloc(512);
    const { bytesRead } = await file.read(head, 0, 512, 0);
    if (bytesRead >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] ?? 99) <= 8)
      return ".zip";
    if (bytesRead >= 2 && head[0] === 0x1f && head[1] === 0x8b) return ".tgz";
    if (bytesRead >= 262 && head.subarray(257, 262).toString("latin1") === "ustar") return ".tar";
    return undefined;
  } finally {
    await file.close();
  }
}

export interface Pull {
  /** The file it goes into. */
  path: string;
  url: URL;
  /** Bytes already there (going on after a restart or a retry). */
  received: number;
  /** Whole size, if known (0: not). */
  size: number;
  /** The first answer, when it was opened already (to tell the user right away what's wrong). */
  opened?: Opened;
  /** At most this many bytes (quota, disk). */
  limit: number;
  localOk?: boolean;
  signal: AbortSignal;
  onProgress: (received: number, size: number) => void;
}

/** Tries after a dropped connection, if the server can go on from where it was. */
const ATTEMPTS = 6;

/**
 * Downloads a link into a file, going on after dropped connections where the server lets it.
 * Resolves with the bytes received, which is the size of the file.
 */
export async function pull(p: Pull): Promise<number> {
  let received = p.received;
  let size = p.size;
  let validator = p.opened?.validator;
  let opened = p.opened;
  let failures = 0;
  for (;;) {
    try {
      if (!opened) {
        // On from what is really on disk: a broken write may have left less (or, after a
        // restart, more) than was counted.
        if (received > 0) received = (await stat(p.path).catch(() => ({ size: 0 }))).size;
        opened = await openLink(p.url, {
          ...(p.localOk ? { localOk: true } : {}),
          signal: p.signal,
          ...(received > 0 ? { from: received, ...(validator ? { validator } : {}) } : {}),
        });
        // The whole file again (no ranges, or it changed): from the start.
        if (received > 0 && !opened.partial) {
          received = 0;
          await truncate(p.path, 0).catch(() => {});
        }
      }
      const answer = opened;
      opened = undefined;
      validator = answer.validator ?? validator;
      if (answer.size !== undefined) size = answer.size;
      if (size > p.limit)
        throw new LinkError(`the file is bigger than the space left (${size} bytes)`);
      let last = 0;
      const count = async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          received += chunk.length;
          if (received > p.limit) throw new LinkError("the file is bigger than the space left");
          if (size && received > size) throw new LinkError("the link sent more than it said");
          // About once a second, for the speed the import page shows.
          if (Date.now() - last >= 1000) {
            last = Date.now();
            p.onProgress(received, size);
          }
          yield chunk;
        }
      };
      await pipeline(
        answer.res,
        count,
        createWriteStream(p.path, { flags: received > 0 && answer.partial ? "a" : "w" }),
        { signal: p.signal },
      );
      p.onProgress(received, size);
      if (size && received < size) throw new Error("the connection dropped");
      if (received === 0) throw new LinkError("the link gave an empty file");
      return received;
    } catch (error) {
      if (p.signal.aborted || error instanceof LinkError) throw error;
      // A dropped connection: on from where it was if the server can; else from the start.
      if (++failures >= ATTEMPTS)
        throw new LinkError(`the connection kept dropping (${(error as Error).message})`);
      p.onProgress(received, size);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** failures));
    }
  }
}

/** Gives a finished download the extension it needs to be told; returns the new path. */
export async function withExtension(path: string): Promise<string> {
  const ext = await missingExtension(path);
  if (!ext) return path;
  const target = join(dirname(path), `${basename(path)}${ext}`);
  await rename(path, target);
  return target;
}
