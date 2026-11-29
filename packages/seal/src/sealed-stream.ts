// Encrypted files as plain ones for <video>, <audio>, <img> and downloads, decrypted in the
// browser by the service worker (see server/web/sw.js): the page points the element at a
// `/sealed-stream/` address, the service worker fetches only the encrypted bytes it needs and
// answers with plain ones. The key never leaves the device.
//
// The contract (for the apps):
//
//   GET /sealed-stream/<name>?src=<path>&type=<media type>[&download=1]
//
//   - `src`: a same-origin path that serves the age file and honours Range requests (every
//     Allod file route does), like `/api/files/3/file?path=Holiday/abcd….age`.
//   - `<name>`: the plain name (URL-encoded), shown by the browser and used for downloads.
//   - `type`: the plain media type (from the names line); default application/octet-stream.
//   - `download=1`: as an attachment, with the name.
//   - Range requests (`bytes=a-b`, `a-`, `-n`) are answered with 206 and the plain size, so
//     videos seek; without Range, 200 with the whole file (streamed chunk by chunk).
//   - 423 when the device holds no key (locked); 403 when the file isn't for this key; 502
//     when the encrypted file can't be read; 416 for a range outside the file.
//
// File keys are kept in the service worker's memory, per `src`, while the device is unlocked.

import { SealError } from "./errors.ts";
import { CHUNK, HEAD_GUESS, SealedReader } from "./files.ts";

export const SEALED_STREAM_PREFIX = "/sealed-stream/";

/** Types shown in the page: pictures (not SVG), video and sound, and nothing that runs. */
const SHOWN = /^(image\/(?!svg)[\w.+-]+|video\/[\w.+-]+|audio\/[\w.+-]+)$/;

/** The address of an encrypted file for the service worker to decrypt. */
export function sealedStreamUrl(
  src: string,
  name: string,
  type = "application/octet-stream",
  options: { download?: boolean } = {},
): string {
  const q = new URLSearchParams({ src, type });
  if (options.download) q.set("download", "1");
  return `${SEALED_STREAM_PREFIX}${encodeURIComponent(name || "file")}?${q}`;
}

interface Opened {
  reader: SealedReader;
  etag: string;
}

export interface SealedStreamOptions {
  /** The device's identity, or undefined while locked. */
  identity: () => Promise<string | undefined>;
  fetch?: typeof fetch;
}

const text = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });

/** Answers `/sealed-stream/` requests; keep one per service worker. */
export class SealedStream {
  private readonly options: SealedStreamOptions;
  private readonly open = new Map<string, Promise<Opened>>();
  private identitySeen: string | undefined;

  constructor(options: SealedStreamOptions) {
    this.options = options;
  }

  /** Whether a request is for this handler. */
  static handles(url: URL): boolean {
    return url.pathname.startsWith(SEALED_STREAM_PREFIX);
  }

  /** Forgets every file key (call on lock). */
  forget(): void {
    this.open.clear();
  }

  async respond(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const src = url.searchParams.get("src") ?? "";
    // Only this origin's files: a page can't make the worker fetch elsewhere ("/\\host" is
    // another host to a browser, so the address is resolved, not only looked at).
    let target: URL;
    try {
      target = new URL(src, url.origin);
    } catch {
      return text(400, "src: a path on this server");
    }
    if (
      !src.startsWith("/") ||
      target.origin !== url.origin ||
      target.pathname.startsWith(SEALED_STREAM_PREFIX)
    )
      return text(400, "src: a path on this server");
    const identity = await this.options.identity();
    if (identity !== this.identitySeen) {
      this.forget();
      this.identitySeen = identity;
    }
    if (!identity) return text(423, "Locked: unlock to see encrypted files.");
    const fetcher = this.options.fetch ?? fetch;
    let opened: Opened;
    try {
      opened = await this.reader(fetcher, src, identity);
    } catch (error) {
      this.open.delete(src);
      if (error instanceof SealError && error.code === "identity")
        return text(403, "This file isn't encrypted for your key.");
      return text(502, (error as Error).message || "The encrypted file can't be read.");
    }
    const { reader } = opened;
    const size = reader.size;
    const name = decodeURIComponent(url.pathname.slice(SEALED_STREAM_PREFIX.length)) || "file";
    // Shown in the page only as a picture, video or sound: anything else (HTML, SVG, a script)
    // would run as a page of this site, where the device's key is. It is a download instead.
    const asked = url.searchParams.get("type") ?? "";
    const inline = SHOWN.test(asked) && url.searchParams.get("download") !== "1";
    const headers: Record<string, string> = {
      "content-type": inline ? asked : "application/octet-stream",
      "accept-ranges": "bytes",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
    };
    if (!inline)
      headers["content-disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
    const range = parseRange(request.headers.get("range"), size);
    if (range === "bad")
      return text(416, "Outside the file.", { "content-range": `bytes */${size}` });
    if (request.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { ...headers, "content-length": `${size}` },
      });
    }
    if (range) {
      const [start, end] = range;
      try {
        const bytes = await reader.read(start, end);
        return new Response(bytes as Uint8Array<ArrayBuffer>, {
          status: 206,
          headers: {
            ...headers,
            "content-length": `${bytes.length}`,
            "content-range": `bytes ${start}-${end - 1}/${size}`,
          },
        });
      } catch (error) {
        this.open.delete(src);
        return text(502, (error as Error).message);
      }
    }
    // The whole file, a few chunks at a time.
    let at = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (at >= size) {
          controller.close();
          return;
        }
        const next = Math.min(size, at + 16 * CHUNK);
        controller.enqueue(await reader.read(at, next));
        at = next;
      },
    });
    return new Response(body, {
      status: 200,
      headers: { ...headers, "content-length": `${size}` },
    });
  }

  private reader(fetcher: typeof fetch, src: string, identity: string): Promise<Opened> {
    let p = this.open.get(src);
    if (!p) {
      p = (async () => {
        let cipherSize = -1;
        let etag = "";
        const readRange = async (start: number, end: number) => {
          const res = await fetcher(src, {
            credentials: "same-origin",
            headers: { range: `bytes=${start}-${Math.max(start, end - 1)}` },
            cache: "no-store",
          });
          if (res.status !== 206 && res.status !== 200)
            throw new Error(`The encrypted file can't be read (${res.status}).`);
          const tag = res.headers.get("etag") ?? "";
          if (etag && tag && tag !== etag) throw new Error("The file changed; open it again.");
          etag ||= tag;
          const all = new Uint8Array(await res.arrayBuffer());
          if (res.status === 200) {
            cipherSize = all.length;
            return all.subarray(start, end);
          }
          const total = /\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
          if (total) cipherSize = Number(total[1]);
          return all;
        };
        // The first read learns the size from Content-Range, and holds the header.
        const first = await readRange(0, HEAD_GUESS);
        if (cipherSize < 0) throw new Error("The server didn't say how big the file is.");
        const reader = await SealedReader.open(
          { identity },
          (start, end) =>
            end <= first.length ? Promise.resolve(first.slice(start, end)) : readRange(start, end),
          cipherSize,
        );
        return { reader, etag };
      })();
      this.open.set(src, p);
      // A few hundred files at most stay open.
      if (this.open.size > 300) {
        const oldest = this.open.keys().next().value;
        if (oldest !== undefined) this.open.delete(oldest);
      }
    }
    return p;
  }
}

/** A Range header against a size: [start, end) or undefined (whole) or "bad". */
export function parseRange(
  header: string | null,
  size: number,
): [number, number] | undefined | "bad" {
  if (!header) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return undefined;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return "bad";
    start = Math.max(0, size - n);
    end = size;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size : Math.min(size, Number(m[2]) + 1);
  }
  if (start >= size || start >= end) return "bad";
  return [start, end];
}
