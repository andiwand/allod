// A small HTTP toolkit: a router with path parameters, JSON in and out, files with byte ranges.

import { type FileHandle, open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname } from "node:path";

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Request {
  raw: IncomingMessage;
  res: ServerResponse;
  method: string;
  path: string;
  query: URLSearchParams;
  params: Record<string, string>;
  /** Came in on the port for the internet (share links only): nobody is signed in there. */
  outside?: boolean;
}

export type Handler = (req: Request) => Promise<unknown> | unknown;

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

export class Router {
  private readonly routes: Route[] = [];

  on(method: string, path: string, handler: Handler): this {
    const keys: string[] = [];
    const pattern = new RegExp(
      `^${path.replace(/:([a-zA-Z]+)/g, (_m, key: string) => {
        keys.push(key);
        return "([^/]+)";
      })}$`,
    );
    this.routes.push({ method, pattern, keys, handler });
    return this;
  }

  get(path: string, handler: Handler): this {
    return this.on("GET", path, handler);
  }
  post(path: string, handler: Handler): this {
    return this.on("POST", path, handler);
  }
  put(path: string, handler: Handler): this {
    return this.on("PUT", path, handler);
  }
  patch(path: string, handler: Handler): this {
    return this.on("PATCH", path, handler);
  }
  delete(path: string, handler: Handler): this {
    return this.on("DELETE", path, handler);
  }

  /** Finds the route for a request; undefined if no path matches, 405 if only the method doesn't. */
  match(
    method: string,
    path: string,
  ): { handler: Handler; params: Record<string, string> } | undefined {
    let pathMatched = false;
    for (const route of this.routes) {
      const m = route.pattern.exec(path);
      if (!m) continue;
      pathMatched = true;
      if (route.method !== method && !(method === "HEAD" && route.method === "GET")) continue;
      const params: Record<string, string> = {};
      try {
        route.keys.forEach((key, i) => {
          params[key] = decodeURIComponent(m[i + 1] ?? "");
        });
      } catch {
        throw new HttpError(400, "malformed path");
      }
      return { handler: route.handler, params };
    }
    if (pathMatched) throw new HttpError(405, "method not allowed");
    return undefined;
  }
}

/** Reads a JSON object from the request body. */
export async function readJson<T>(req: Request, limit = 1024 * 1024): Promise<T> {
  const type = req.raw.headers["content-type"] ?? "";
  if (!type.startsWith("application/json")) throw new HttpError(415, "send JSON");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.raw) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "request too large");
    chunks.push(chunk as Buffer);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "send a JSON object");
  }
  return body as T;
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".3gp": "video/3gpp",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".oga": "audio/ogg",
  ".wav": "audio/wav",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

export function contentType(path: string): string {
  return TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/** Types a browser shows without running anything; other user files are downloads. */
const INLINE = /^(image\/(?!svg)[\w.+-]+|video\/[\w.+-]+|audio\/[\w.+-]+)(;.*)?$/;

/**
 * Sends a file, with Range support (videos and audio seek with it). An `untrusted` file (user
 * data, like a chat's attachments) never runs as a page of this site.
 */
export async function sendFile(
  req: Request,
  path: string,
  options: { cache?: string; download?: string; type?: string; untrusted?: boolean } = {},
): Promise<void> {
  // Size and bytes from one open file: a file replaced meanwhile (written next to it, then
  // renamed over it) would otherwise send the new one's bytes cut to the old one's length.
  let file: FileHandle;
  try {
    file = await open(path, "r");
  } catch {
    throw new HttpError(404, "not found");
  }
  let streaming = false;
  try {
    await sendOpen(req, path, file, options, () => (streaming = true));
  } finally {
    if (!streaming) await file.close().catch(() => {});
  }
}

async function sendOpen(
  req: Request,
  path: string,
  file: FileHandle,
  options: { cache?: string; download?: string; type?: string; untrusted?: boolean },
  streams: () => void,
): Promise<void> {
  const info = await file.stat();
  if (!info.isFile()) throw new HttpError(404, "not found");
  const size = info.size;
  const etag = `"${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`;
  const type = options.type ?? contentType(path);
  const headers: Record<string, string | number> = {
    "content-type": type,
    "accept-ranges": "bytes",
    "cache-control": options.cache ?? "private, max-age=3600",
    etag,
    "x-content-type-options": "nosniff",
  };
  let download = options.download;
  if (options.untrusted) {
    headers["content-security-policy"] = "sandbox; default-src 'none'";
    if (!INLINE.test(type)) download ??= basename(path);
  }
  if (download) {
    // RFC 5987: encodeURIComponent leaves ' ( ) * as they are, which a header value can't have.
    const name = encodeURIComponent(download).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    headers["content-disposition"] = `attachment; filename*=UTF-8''${name}`;
  }
  if (req.raw.headers["if-none-match"] === etag) {
    req.res.writeHead(304, headers);
    req.res.end();
    return;
  }
  // One range only; several ranges, or a malformed one, get the whole file.
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.raw.headers.range ?? "");
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (range && (range[1] !== "" || range[2] !== "")) {
    if (range[1] === "") {
      start = Math.max(0, size - Number(range[2]));
    } else {
      start = Number(range[1]);
      if (range[2] !== "") end = Math.min(Number(range[2]), size - 1);
    }
    if (start > end || start >= size) {
      req.res.writeHead(416, { "content-range": `bytes */${size}` });
      req.res.end();
      return;
    }
    status = 206;
    headers["content-range"] = `bytes ${start}-${end}/${size}`;
  }
  headers["content-length"] = end - start + 1;
  req.res.writeHead(status, headers);
  if (req.method === "HEAD" || size === 0) {
    req.res.end();
    return;
  }
  streams();
  await new Promise<void>((resolve, reject) => {
    // It closes the file when done or destroyed.
    const stream = file.createReadStream({ start, end });
    stream.on("error", reject);
    req.res.on("close", () => {
      stream.destroy();
      resolve();
    });
    stream.on("end", resolve);
    stream.pipe(req.res);
  });
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    try {
      cookies[key] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {}
  }
  return cookies;
}

export function intParam(value: string | null | undefined, name: string): number {
  if (!/^\d{1,15}$/.test(value ?? "")) throw new HttpError(400, `${name}: not a number`);
  return Number(value);
}

/** A page size from the query: `fallback` if missing, at most `max`. */
export function limitParam(value: string | null, fallback: number, max: number): number {
  return value === null ? fallback : Math.min(Math.max(intParam(value, "limit"), 1), max);
}
