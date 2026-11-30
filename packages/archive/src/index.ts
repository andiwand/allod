// One way to read an export, whether it is a folder, a .zip or a .tgz, without unpacking it.
// Used for Google Takeout parts, WhatsApp chat exports and other archives.

import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { PassThrough, pipeline, type Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { extract } from "tar-stream";
import yauzl from "yauzl";

export interface ArchiveEntry {
  /** Path inside the part, with "/" between folders. */
  path: string;
  size: number;
  mtime?: Date;
}

/**
 * Called for every file in a part, in the part's order. `open` gives the bytes; read them before
 * the visit returns. Entries that are not opened are skipped cheaply, and in archives what is
 * left unread is skipped too. A broken entry fails its stream; a broken archive fails `forEach`.
 */
export type Visit = (entry: ArchiveEntry, open: () => Readable) => Promise<void>;

/**
 * A file of Google Drive in a Takeout (`Takeout/Drive/…`): Drive's files are the user's own,
 * whatever they are; imports of other things (photos, calendars, mail) leave them to Files.
 */
export const inTakeoutDrive = (path: string): boolean => /(^|\/)takeout\/drive\//i.test(path);

/** A folder or archive to read entry by entry. */
export interface ArchivePart {
  /** File or folder name of the part, for messages and progress. */
  name: string;
  path: string;
  forEach(visit: Visit): Promise<void>;
}

export async function openPart(path: string): Promise<ArchivePart> {
  const info = await stat(path);
  if (info.isDirectory()) return folderPart(path);
  const lower = path.toLowerCase();
  if (lower.endsWith(".zip")) return zipPart(path);
  if (lower.endsWith(".tgz") || lower.endsWith(".tar.gz")) return tarPart(path, true);
  if (lower.endsWith(".tar")) return tarPart(path, false);
  throw new Error(`${path}: not a folder, .zip, .tgz or .tar`);
}

/**
 * A tar entry's name as a path inside the part ("./a/b" → "a/b"), or undefined for one that
 * would leave it ("../x", "/etc/x"). yauzl refuses such names in zips itself.
 */
export function entryPath(name: string): string | undefined {
  if (name.startsWith("/") || /^[a-z]:/i.test(name)) return undefined;
  const parts = name.split(/[/\\]/).filter((p) => p !== "" && p !== ".");
  return parts.length && !parts.includes("..") ? parts.join("/") : undefined;
}

function toPosix(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

function folderPart(root: string): ArchivePart {
  async function* walk(dir: string): AsyncGenerator<string> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) yield* walk(path);
      else if (entry.isFile()) yield path;
    }
  }
  return {
    name: basename(root),
    path: root,
    async forEach(visit) {
      for await (const file of walk(root)) {
        const info = await stat(file);
        await visit(
          { path: toPosix(relative(root, file)), size: info.size, mtime: info.mtime },
          () => createReadStream(file),
        );
      }
    },
  };
}

function zipPart(path: string): ArchivePart {
  return {
    name: basename(path),
    path,
    forEach(visit) {
      return new Promise((resolve, reject) => {
        yauzl.open(path, { lazyEntries: true, autoClose: false }, (error, zip) => {
          if (error || !zip) return reject(error ?? new Error(`cannot open ${path}`));
          let closed = false;
          const close = () => {
            if (!closed) zip.close();
            closed = true;
          };
          const fail = (e: unknown) => {
            close();
            reject(e);
          };
          zip.on("error", fail);
          zip.on("end", () => {
            close();
            resolve();
          });
          zip.on("entry", (entry: yauzl.Entry) => {
            if (entry.fileName.endsWith("/")) return zip.readEntry();
            const archiveEntry: ArchiveEntry = {
              path: entry.fileName,
              size: entry.uncompressedSize,
              mtime: entry.getLastModDate(),
            };
            let pending: Promise<void> | undefined;
            let out: PassThrough | undefined;
            const open = (): Readable => {
              // yauzl opens streams asynchronously; hand out a stream that fills when it's ready.
              // A broken entry fails only its own stream, not the walk.
              out = new PassThrough();
              pending = new Promise((done) => {
                zip.openReadStream(entry, (e, stream) => {
                  if (e || !stream) out?.destroy(e ?? new Error("cannot read entry"));
                  else if (out) pipeline(stream, out, () => {});
                  done();
                });
              });
              return out;
            };
            visit(archiveEntry, open)
              .then(async () => {
                await pending;
                // Whatever the visitor left unread is dropped (and its file reads with it).
                out?.destroy();
                zip.readEntry();
              })
              .catch(fail);
          });
          zip.readEntry();
        });
      });
    },
  };
}

function tarPart(path: string, gzip: boolean): ArchivePart {
  return {
    name: basename(path),
    path,
    async forEach(visit) {
      const tar = extract();
      // A broken file or gzip stream ends the walk with its error; a walk that ends early (the
      // visitor failed) closes the file.
      const done = (error: Error | null) => error && tar.destroy(error);
      if (gzip) pipeline(createReadStream(path), createGunzip(), tar, done);
      else pipeline(createReadStream(path), tar, done);
      for await (const stream of tar) {
        const header = stream.header;
        const path = header.type === "file" ? entryPath(header.name) : undefined;
        if (!path) {
          stream.resume();
          continue;
        }
        const entry: ArchiveEntry = { path, size: header.size ?? 0 };
        if (header.mtime) entry.mtime = header.mtime;
        // The visitor gets its own stream: closing it early must not end the whole archive (a
        // tar-stream entry that is destroyed destroys the extractor).
        let out: PassThrough | undefined;
        await visit(entry, () => {
          const o = new PassThrough();
          stream.on("data", (chunk: unknown) => {
            if (!o.destroyed && !o.write(chunk)) stream.pause();
          });
          o.on("drain", () => stream.resume());
          stream.on("end", () => o.end());
          stream.on("error", (e: Error) => o.destroy(e));
          out = o;
          return o;
        });
        // Whatever the visitor left unread is skipped.
        out?.destroy();
        stream.resume();
      }
    },
  };
}
