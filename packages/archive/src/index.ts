// One way to read an export, whether it is a folder, a .zip or a .tgz, without unpacking it.
// Used for Google Takeout parts, WhatsApp chat exports and other archives.

import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { PassThrough, Readable } from "node:stream";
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
 * Called for every file in a part, in the part's order. `open` gives the bytes; the stream must
 * be read to the end before the visit returns. Entries that are not opened are skipped cheaply.
 */
export type Visit = (entry: ArchiveEntry, open: () => Readable) => Promise<void>;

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
          const fail = (e: unknown) => {
            zip.close();
            reject(e);
          };
          zip.on("error", fail);
          zip.on("end", () => {
            zip.close();
            resolve();
          });
          zip.on("entry", (entry: yauzl.Entry) => {
            if (entry.fileName.endsWith("/")) return zip.readEntry();
            const archiveEntry: ArchiveEntry = {
              path: entry.fileName,
              size: entry.uncompressedSize,
              mtime: entry.getLastModDate(),
            };
            let pending: Promise<Readable> | undefined;
            const open = (): Readable => {
              // yauzl opens streams asynchronously; hand out a stream that fills when it's ready.
              const out = new PassThrough();
              pending = new Promise((res, rej) => {
                zip.openReadStream(entry, (e, stream) => {
                  if (e || !stream) {
                    out.destroy(e ?? new Error("cannot read entry"));
                    return rej(e);
                  }
                  stream.on("error", (err) => out.destroy(err));
                  stream.pipe(out);
                  res(stream);
                });
              });
              return out;
            };
            visit(archiveEntry, open)
              .then(async () => {
                if (pending) await pending;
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
      const file = createReadStream(path);
      const failed = new Promise<never>((_, reject) => {
        file.on("error", reject);
        if (gzip) {
          const gunzip = createGunzip();
          gunzip.on("error", reject);
          file.pipe(gunzip).pipe(tar);
        } else {
          file.pipe(tar);
        }
      });
      failed.catch(() => {});
      const entries = (async () => {
        for await (const stream of tar) {
          const header = stream.header;
          if (header.type !== "file") {
            stream.resume();
            continue;
          }
          const entry: ArchiveEntry = {
            path: header.name.replace(/^\.\//, ""),
            size: header.size ?? 0,
          };
          if (header.mtime) entry.mtime = header.mtime;
          let opened = false;
          await visit(entry, () => {
            opened = true;
            return Readable.from(stream);
          });
          if (!opened) stream.resume();
        }
      })();
      await Promise.race([entries, failed]);
    },
  };
}
