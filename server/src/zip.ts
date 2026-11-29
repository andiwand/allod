// Downloads of several things at once, as one zip streamed while it is made (stored, not
// compressed: photos and videos don't get smaller, and it starts at once; ZIP64 for big ones).
// The app asks for a download first (POST, with what to put in), then the browser fetches it by
// a short-lived address, as a plain link: no list of paths in a URL, no page to keep open.

import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import yazl from "yazl";
import { HttpError, type Request, type Router } from "./http.ts";
import type { User } from "./state.ts";

export interface ZipEntry {
  /** Its path in the zip ("Trip/IMG_1.jpg"). */
  name: string;
  modified?: Date;
  /** A file on disk, or a stream of its bytes (decrypted on the fly). */
  file?: string;
  stream?: () => Promise<Readable>;
  /** An empty folder. */
  dir?: boolean;
}

interface Pending {
  user: number;
  name: string;
  entries: () => AsyncIterable<ZipEntry>;
  until: number;
}

const pending = new Map<string, Pending>();

/** Keeps what goes into a zip for a few minutes; answers the address to fetch it at. */
export function offerZip(
  user: User,
  name: string,
  entries: () => AsyncIterable<ZipEntry>,
): { url: string } {
  const now = Date.now();
  for (const [k, v] of pending) if (v.until < now) pending.delete(k);
  const token = randomBytes(18).toString("base64url");
  pending.set(token, { user: user.id, name, entries, until: now + 5 * 60_000 });
  return { url: `/api/zip/${token}` };
}

/** A zip's name for the browser: the folder's or album's name, or "Allod". */
export const zipName = (name: string) =>
  `${(name || "Allod").replace(/[\\/:*?"<>|\0]/g, "_").slice(0, 120)}.zip`;

/** Makes names in a zip unique ("a.jpg", "a (2).jpg"), as the browser would. */
export function uniqueNames(): (name: string) => string {
  const used = new Set<string>();
  return (name) => {
    const clean = name
      .split("/")
      .map((p) => p.replace(/[\\:*?"<>|\0]/g, "_").replace(/^\.\.?$/, "_"))
      .filter(Boolean)
      .join("/");
    let candidate = clean || "file";
    const dot = candidate.lastIndexOf(".");
    const stem = dot > candidate.lastIndexOf("/") + 1 ? candidate.slice(0, dot) : candidate;
    const ext = stem === candidate ? "" : candidate.slice(dot);
    for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${stem} (${n})${ext}`;
    used.add(candidate.toLowerCase());
    return candidate;
  };
}

export function zipRoutes(router: Router, userOf: (req: Request) => User): void {
  router.get("/api/zip/:token", async (req) => {
    const user = userOf(req);
    const token = req.params.token ?? "";
    const offer = pending.get(token);
    if (!offer || offer.user !== user.id || offer.until < Date.now())
      throw new HttpError(404, "this download is gone; start it again");
    pending.delete(token);
    await sendZip(req, offer.name, offer.entries);
  });
}

/** Streams a zip of `entries` (each file opened only when its turn comes). */
export async function sendZip(
  req: Request,
  name: string,
  entries: () => AsyncIterable<ZipEntry>,
): Promise<void> {
  const zip = new yazl.ZipFile();
  req.res.writeHead(200, {
    "content-type": "application/zip",
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
  zip.outputStream.pipe(req.res);
  const done = new Promise<void>((resolve, reject) => {
    zip.outputStream.on("end", () => resolve());
    zip.outputStream.on("error", reject);
  });
  try {
    for await (const entry of entries()) {
      if (req.res.destroyed) break;
      const options = { compress: false, ...(entry.modified ? { mtime: entry.modified } : {}) };
      // Each file is opened only when its turn comes (thousands of photos, few open files).
      if (entry.dir) zip.addEmptyDirectory(entry.name, options);
      else if (entry.file) {
        const file = entry.file;
        zip.addReadStreamLazy(entry.name, options, (cb) => cb(null, createReadStream(file)));
      } else if (entry.stream) {
        const open = entry.stream;
        zip.addReadStreamLazy(entry.name, options, (cb) => {
          open().then(
            (stream) => cb(null, stream),
            (error) => cb(error, undefined as never),
          );
        });
      }
    }
  } finally {
    zip.end();
  }
  await done.catch(() => {});
}
