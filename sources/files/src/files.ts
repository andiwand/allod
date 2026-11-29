// The files source: plain photos and videos, as they come — loose files, folders, .zip, .tgz.
// Everything goes through the library's normal intake (dates, copies, tags). Folders become
// albums unless they are the kind of folder every camera or phone makes (DCIM, 2024-05, …).
// Files that belong together (a Live Photo's picture and video, RAW and JPEG) share a name in
// the same folder and are imported as one item. See "files" in spec/sources.md.

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { Readable } from "node:stream";
import { type ArchivePart, openPart } from "@allod/archive";
import {
  folderAlbum,
  type IngestStatus,
  type ItemMember,
  isMediaName,
  isRawName,
  isVideoName,
  JUNK,
  type PhotoLibrary,
  type Role,
  type StagedFile,
} from "@allod/photos-server";

export const SOURCE_TYPE = "files";

export interface FilesOptions {
  /** For loose files: the folder each came from (a dropped folder), as "Trips/Italy". */
  folders?: Record<string, string>;
  /** Folders become albums (default true). */
  albums?: boolean;
  sourceId?: string;
  onProgress?: (done: number, total: number, name: string) => void;
}

export interface FilesSummary {
  /** Photos and videos found. */
  files: number;
  added: number;
  duplicates: number;
  /** Deleted once, so not brought back. */
  deleted: number;
  replaced: number;
  worse: number;
  /** Files that are no photo or video. */
  ignored: number;
  albums: number;
  /** Files that could not be read (the others were imported). */
  errors: { path: string; message: string }[];
}

/** An archive's own name, without what a download adds ("-20240501T101010Z-001"). */
function archiveName(name: string): string {
  return name
    .replace(/\.(zip|tgz|tar\.gz|tar)$/i, "")
    .replace(/-\d{8}T\d{6}Z-\d+$/i, "")
    .trim();
}

/** The album for a file at `folder`: the name of its nearest folder that isn't a generic one. */
export function albumOf(folder: string): string | undefined {
  return folderAlbum(folder)?.split("/").at(-1)?.trim().replaceAll("/", "_");
}

interface Entry {
  /** Folder of the file, "/" between parts ("" for none). */
  folder: string;
  name: string;
  /** Where the file really is, when that isn't `folder`: files pair only within one place. */
  place?: string;
}

/** Where files come from: an archive or folder, or the loose files given directly. */
interface Part {
  name: string;
  /** Folder above the part's own entries (an archive's name), for albums. */
  base: string;
  forEach(
    visit: (entry: Entry, open: () => Readable, mtime?: Date) => Promise<void>,
  ): Promise<void>;
}

function fromArchive(part: ArchivePart, isArchive: boolean): Part {
  return {
    name: part.name,
    base: isArchive ? archiveName(part.name) : basename(part.path),
    forEach: (visit) =>
      part.forEach(async (entry, open) => {
        const slash = entry.path.lastIndexOf("/");
        await visit(
          {
            folder: slash < 0 ? "" : entry.path.slice(0, slash),
            name: entry.path.slice(slash + 1),
          },
          open,
          entry.mtime,
        );
      }),
  };
}

function looseFiles(paths: string[], folders: Record<string, string>): Part {
  return {
    name: "files",
    base: "",
    async forEach(visit) {
      for (const path of paths) {
        const info = await stat(path);
        const folder = folders[path];
        await visit(
          folder === undefined
            ? { folder: "", name: basename(path), place: dirname(path) }
            : { folder, name: basename(path) },
          () => createReadStream(path),
          info.mtime,
        );
      }
    },
  };
}

const keyOf = (e: Entry) =>
  `${e.place ?? e.folder}\u0000${e.name.replace(/\.[^.]*$/, "").toLowerCase()}`;
const ROLE_ORDER: Record<Role, number> = { original: 0, raw: 1, edited: 2, "live-video": 3 };

export async function importFiles(
  library: PhotoLibrary,
  inputs: string[],
  options: FilesOptions = {},
): Promise<FilesSummary> {
  const sourceId = options.sourceId ?? SOURCE_TYPE;
  const useAlbums = options.albums !== false;
  const parts: Part[] = [];
  const loose: string[] = [];
  let strays = 0;
  for (const path of inputs) {
    const info = await stat(path);
    if (!info.isDirectory() && isMediaName(path)) loose.push(path);
    else {
      const part = await openPart(path).catch(() => undefined);
      if (part) parts.push(fromArchive(part, !info.isDirectory()));
      // Anything else (a stray text file) is no photo; it is counted, not an error.
      else strays++;
    }
  }
  if (loose.length > 0) parts.unshift(looseFiles(loose, options.folders ?? {}));

  const summary: FilesSummary = {
    files: 0,
    added: 0,
    duplicates: 0,
    deleted: 0,
    replaced: 0,
    worse: 0,
    ignored: strays,
    albums: 0,
    errors: [],
  };
  const albums = new Set<string>();

  // 1. What is there, and which files belong together (without reading any of them).
  const groups: Map<string, Entry[]>[] = [];
  for (const part of parts) {
    const byKey = new Map<string, Entry[]>();
    await part.forEach(async (entry) => {
      const path = entry.folder ? `${entry.folder}/${entry.name}` : entry.name;
      if (JUNK.test(path)) return;
      if (!isMediaName(entry.name)) {
        summary.ignored++;
        return;
      }
      summary.files++;
      const key = keyOf(entry);
      byKey.set(key, [...(byKey.get(key) ?? []), entry]);
    });
    groups.push(byKey);
  }

  // 2. Read them, and hand each item to the library once all its files are staged.
  let done = 0;
  const count = (status: IngestStatus) => {
    if (status === "added") summary.added++;
    else if (status === "duplicate") summary.duplicates++;
    else if (status === "deleted") summary.deleted++;
    else if (status === "replaced") summary.replaced++;
    else if (status === "worse") summary.worse++;
  };
  for (const [i, part] of parts.entries()) {
    const byKey = groups[i] as Map<string, Entry[]>;
    const staged = new Map<string, { entry: Entry; file?: StagedFile }[]>();
    try {
      await part.forEach(async (entry, open, mtime) => {
        const key = keyOf(entry);
        const members = byKey.get(key);
        if (!members?.some((m) => m.name === entry.name)) return;
        const got = staged.get(key) ?? [];
        staged.set(key, got);
        done++;
        options.onProgress?.(done, summary.files, entry.name);
        try {
          got.push({ entry, file: await library.stage(open(), mtime) });
        } catch (error) {
          // A file that can't be read (a damaged entry) is reported; the rest goes on.
          const where = entry.folder ? `${entry.folder}/${entry.name}` : entry.name;
          summary.errors.push({ path: `${part.name}:${where}`, message: (error as Error).message });
          got.push({ entry });
        }
        if (got.length < members.length) return;
        staged.delete(key);
        const files = got.filter((g): g is { entry: Entry; file: StagedFile } => !!g.file);
        if (files.length === 0) return;
        const hasImage = files.some((g) => !isVideoName(g.entry.name) && !isRawName(g.entry.name));
        const roleOf = (name: string): Role =>
          isVideoName(name) && hasImage
            ? "live-video"
            : isRawName(name) && hasImage
              ? "raw"
              : "original";
        const folder = [part.base, entry.folder].filter(Boolean).join("/");
        const album = useAlbums ? albumOf(folder) : undefined;
        if (album) albums.add(album);
        const ordered = files.sort(
          (a, b) => ROLE_ORDER[roleOf(a.entry.name)] - ROLE_ORDER[roleOf(b.entry.name)],
        );
        const results = await library.ingest(
          {
            members: ordered.map(
              (g): ItemMember => ({
                role: roleOf(g.entry.name),
                file: g.file,
                hints: {
                  originalName: g.entry.name,
                  folders: folder.split("/").filter(Boolean),
                  ...(album ? { albums: [{ path: album }] } : {}),
                },
              }),
            ),
          },
          sourceId,
        );
        for (const r of results) count(r.status);
      });
    } finally {
      // An item whose files didn't all arrive (a broken archive) is not left in the cache.
      for (const list of staged.values())
        for (const s of list) if (s.file) await library.discard(s.file);
    }
  }
  summary.albums = albums.size;
  options.onProgress?.(done, summary.files, "");
  return summary;
}
