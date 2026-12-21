// A Photos library on disk: intake, naming, sidecars, albums. See spec/photos.md.

import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import {
  appendFile,
  chown,
  copyFile,
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve as resolvePath,
  sep,
} from "node:path";
import type { Readable } from "node:stream";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DateTime } from "luxon";
import { parse as parseToml, stringify } from "smol-toml";
import { type LibraryConfig, loadOrCreateConfig, saveConfig } from "./config.ts";
import { isoWithOffset, nameOverFileDate, type ResolvedTime, resolveCaptureTime } from "./dates.ts";
import { ENCRYPTED_DIR, EncryptedPhotos, encryptsEverything, mediaTypeOf } from "./encrypted.ts";
import { folderAlbum, JUNK } from "./folders.ts";
import {
  type DuplicateQuestion,
  type GalleryItem,
  type ItemQuery,
  PhotoIndex,
} from "./index-db.ts";
import { type FileFacts, isMediaName, isRawName, isVideoName, MetadataReader } from "./metadata.ts";
import { classifyOrigin } from "./origin.ts";
import { WriteQueue } from "./queue.ts";
import {
  better,
  type Copy,
  dhash,
  hamming,
  isMono,
  onItsSide,
  onlyResized,
  SAME_PICTURE,
  SIDE_TURNS,
  sameShape,
} from "./similar.ts";
import { metaTags, SURE } from "./tags.ts";
import { normalizedExtension, renderTemplate, safeSegment, stem, usesTaken } from "./template.ts";
import type {
  AlbumRef,
  DateConfidence,
  DateSource,
  IngestResult,
  ItemGroup,
  ItemMember,
  Origin,
  PhotoRecord,
  Role,
  SourceTime,
  StagedFile,
} from "./types.ts";
import { formatXmp, parseXmp } from "./xmp.ts";

export const LIBRARY_DIR = "library";
export const RECEIVED_DIR = "received";
export const ALBUMS_DIR = "albums";
export const CACHE_DIR = ".allod";
export const UNDATED_DIR = "undated";
export const ALBUM_FILE = ".album.toml";
/** Fingerprints of deleted content, one JSON object per line. Part of the data, not a cache. */
export const DELETED_FILE = "deleted.jsonl";
/** Paths of files in a folder read in place start with this: "folder/Trips/Italy/IMG_1.jpg". */
export const FOLDER_TOP = "folder";
/** The source of files read from a folder in place, in their provenance. */
const FOLDER_SOURCE = "folder";
/**
 * Files another app keeps (a chat's pictures in the Messages archive), shown where they are:
 * "linked/<source>/whatsapp/Anna/media/IMG-…jpg". Their sidecars are in linked/<source>/ in the
 * library, mirroring them; nothing is written where they are.
 */
export const LINKED_TOP = "linked";

/** A file another app keeps, as that app describes it: where, when, and the tags it gets. */
export interface LinkedFile {
  /** Path below the source's root ("whatsapp/Anna/media/IMG-20240501-WA0003.jpg"). */
  rel: string;
  /** When it was sent: the picture is no newer. */
  time?: SourceTime;
  /** Tags it always has ("whatsapp"). */
  tags: string[];
  /** Said about it at the source (the chat, who sent it). */
  description?: string;
}

/** Sidecars of a folder read in place, mirroring it, so that nothing is written into it. */
export const SIDECAR_DIR = "sidecars";
/** Names the user gives albums in the app, by album path. Part of the data. */
export const ALBUM_NAMES_FILE = "albums.toml";

export interface DeletedEntry {
  sha256: string;
  /** The hash of the better copy that took this one's place. */
  supersededBy?: string;
  originalName?: string;
  path: string;
  deletedAt: string;
  by?: string;
  /** It was encrypted (its plain copy removed): no name or path is kept. */
  encrypted?: true;
}

const ROLE_SUFFIX: Record<Role, string> = {
  original: "",
  "live-video": "",
  raw: "",
  edited: "_edited",
};

export interface LibraryWarning {
  message: string;
  path?: string;
}

export interface OpenOptions {
  /** Called for problems that don't stop the intake, such as a file system without hard links. */
  onWarning?: (warning: LibraryWarning) => void;
  /**
   * Makes a thumbnail as bytes (WebP), for photos encrypted as they come in (their thumbnails
   * are encrypted too). Without it they get none until the browser makes them.
   */
  thumbnails?: (file: string, size: "s" | "l", name: string) => Promise<Uint8Array | undefined>;
  /** Where linked files are, by source ("messages-7" → its archive's folder). */
  linked?: Record<string, string>;
}

/** Where a group's files go: a folder relative to the root and a base name without extension. */
interface Base {
  dir: string;
  name: string;
}

/** The methods that change the library: each runs alone (see WriteQueue). */
const WRITES = [
  "removeAlbumFolder",
  "nameAlbum",
  "delete",
  "setDate",
  "stack",
  "unstack",
  "setCover",
  "supersede",
  "answerDuplicate",
  "answerTag",
  "setHiddenTags",
  "rotate",
  "pruneLinked",
  "setModelTags",
  "setHash",
  "scanCopies",
  "ingest",
  "encryptExisting",
  "rebuildIndex",
] as const;

export class PhotoLibrary {
  readonly root: string;
  readonly config: LibraryConfig;
  /** The folder read in place, absolute; undefined for a library Allod lays out itself. */
  readonly folder: string | undefined;
  private readonly index: PhotoIndex;
  private readonly metadata: MetadataReader;
  private readonly onWarning: (warning: LibraryWarning) => void;
  /** Encrypted photos (see encrypted.ts and spec/encryption.md). */
  readonly encrypted: EncryptedPhotos;
  thumbnails: OpenOptions["thumbnails"];

  private constructor(
    root: string,
    config: LibraryConfig,
    index: PhotoIndex,
    metadata: MetadataReader,
    onWarning: (warning: LibraryWarning) => void,
  ) {
    this.root = root;
    this.config = config;
    this.folder = config.inPlace ? resolvePath(root, config.inPlace.folder) : undefined;
    this.index = index;
    this.metadata = metadata;
    this.onWarning = onWarning;
    this.encrypted = new EncryptedPhotos(root);
    // Every change goes through the write queue (scanFolder takes it a group of files at a
    // time, so the app's edits get their turn during a long read).
    const self = this as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const name of WRITES) {
      const fn = self[name] as (...args: unknown[]) => Promise<unknown>;
      self[name] = (...args) => this.writes.run(() => fn.apply(this, args));
    }
  }

  /** Changes one at a time; see queue.ts. */
  private readonly writes = new WriteQueue();

  /** Opens (and if needed creates) the library at `root`. */
  static async open(root: string, options: OpenOptions = {}): Promise<PhotoLibrary> {
    await mkdir(join(root, CACHE_DIR, "tmp"), { recursive: true });
    const config = await loadOrCreateConfig(root);
    const index = PhotoIndex.open(join(root, CACHE_DIR, "index.sqlite"));
    const library = new PhotoLibrary(
      root,
      config,
      index,
      new MetadataReader(),
      options.onWarning ?? (() => {}),
    );
    library.thumbnails = options.thumbnails;
    library.setLinkedSources(options.linked ?? {});
    const rebuilt = index.isEmpty();
    if (rebuilt) await library.rebuildIndex({ copies: false });
    await library.loadDeleted();
    await library.loadAlbumNames();
    // The search for copies reads photos from disk: it runs behind, the library opens at once.
    if (rebuilt)
      library
        .scanCopies()
        .catch((error: Error) =>
          library.onWarning({ message: `looking for copies failed: ${error.message}`, path: root }),
        );
    return library;
  }

  // ---------- album names; a folder read in place ----------

  private albumNames: Record<string, string> = {};

  private async loadAlbumNames(): Promise<void> {
    try {
      const raw = parseToml(await readFile(join(this.root, ALBUM_NAMES_FILE), "utf8"));
      const names = raw.names;
      if (names && typeof names === "object" && !Array.isArray(names)) {
        for (const [path, name] of Object.entries(names)) {
          if (typeof name === "string") this.albumNames[path] = name;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.onWarning({ message: `${ALBUM_NAMES_FILE}: ${(error as Error).message}` });
    }
  }

  /** Gives an album a name in the app; its folder keeps its own. An empty name removes it. */
  /**
   * Removes an album's folder once nothing of it is left (its photos were encrypted into an
   * encrypted album): its name shouldn't stay on disk. Its name given in the app goes too.
   */
  async removeAlbumFolder(path: string): Promise<void> {
    if (this.folder || path.split("/").some((p) => !p || p === "." || p === "..")) return;
    const dir = join(this.root, ALBUMS_DIR, ...path.split("/"));
    const left = (await listDir(dir)).filter((n) => n !== ALBUM_FILE && !n.startsWith("."));
    if (left.length) return;
    await rm(dir, { recursive: true, force: true });
    if (this.albumNames[path] !== undefined) await this.nameAlbum(path, "");
  }

  async nameAlbum(path: string, name: string): Promise<void> {
    const trimmed = name.trim();
    if (trimmed && trimmed !== path.split("/").at(-1)) this.albumNames[path] = trimmed;
    else delete this.albumNames[path];
    const file = join(this.root, ALBUM_NAMES_FILE);
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(
      tmp,
      `# Names given to albums in the app, by folder. Folders are never renamed.\n\n${stringify({ names: this.albumNames })}\n`,
    );
    await rename(tmp, file);
  }

  /**
   * True if Allod may delete or replace this file: its own, or in a folder read in place where
   * allowed. Imports are Allod's; a file the user had in the imports folder before (read from
   * the folder, not imported) is not, and nor is one without a readable record.
   */
  writable(path: string, record: PhotoRecord | undefined): boolean {
    const posix = toPosix(path);
    if (inLinked(posix)) return false;
    if (!inFolder(posix)) return true;
    const inPlace = this.config.inPlace;
    if (!inPlace) return false;
    if (inPlace.write) return true;
    return (
      posix.startsWith(`${FOLDER_TOP}/${inPlace.imports}/`) &&
      record !== undefined &&
      record.provenance[0]?.source !== FOLDER_SOURCE
    );
  }

  /** Makes a folder for imports; in a folder read in place, each new one owned like it. */
  private async makeDir(dir: string): Promise<void> {
    if (!inFolder(toPosix(dir))) {
      await mkdir(join(this.root, dir), { recursive: true });
      return;
    }
    const parts = toPosix(dir).split("/").slice(1);
    for (let i = 1; i <= parts.length; i++) {
      const abs = this.resolve([FOLDER_TOP, ...parts.slice(0, i)].join("/"));
      try {
        await mkdir(abs);
        await this.adopt(abs);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }

  /**
   * Run as root, Allod gives what it writes into a folder read in place the folder's owner and
   * group, so the folder stays the user's. Otherwise files belong to whoever runs Allod.
   */
  private async adopt(abs: string): Promise<void> {
    if (!this.folder || process.getuid?.() !== 0 || !isInside(this.folder, abs)) return;
    const owner = await stat(this.folder);
    await chown(abs, owner.uid, owner.gid).catch(() => {});
  }

  /**
   * Reads the folder in place: new and changed files get a sidecar (in sidecars/, never next to
   * them), files gone from it leave the gallery. Sidecars of files that are gone stay, so a file
   * that comes back, or was moved, keeps everything known about it. Nothing in the folder is
   * renamed, moved or written.
   */
  async scanFolder(
    onProgress?: (done: number, total: number, name: string) => void,
  ): Promise<ScanSummary> {
    const folder = this.folder;
    if (!folder) throw new Error("this library reads no folder in place");
    const info = await stat(folder).catch(() => undefined);
    if (!info?.isDirectory()) throw new Error(`${folder} is not there; is the drive mounted?`);

    // 1. What is there, and which files belong together (same name in the same folder).
    // The library's own folders, when it lies inside the folder read: Allod's, not the user's.
    const own = isInside(folder, this.root)
      ? [SIDECAR_DIR, LIBRARY_DIR, RECEIVED_DIR, ALBUMS_DIR].map(
          (d) => `${toPosix(join(relative(folder, this.root), d))}/`,
        )
      : [];
    const files: { rel: string; mtimeMs: number }[] = [];
    for await (const abs of walk(folder)) {
      const rel = toPosix(relative(folder, abs));
      if (JUNK.test(rel) || !isMediaName(rel) || own.some((o) => rel.startsWith(o))) continue;
      const st = await stat(abs).catch(() => undefined);
      if (st) files.push({ rel, mtimeMs: st.mtimeMs });
    }
    const known = this.index.withPrefix(`${FOLDER_TOP}/`);
    if (files.length === 0 && known.length > 0) {
      throw new Error(`${folder} holds no photos now; is the drive mounted? Nothing was changed.`);
    }
    const groups = new Map<string, typeof files>();
    for (const f of files) {
      const key = `${dirname(f.rel)}\u0000${stem(basename(f.rel)).toLowerCase()}`;
      groups.set(key, [...(groups.get(key) ?? []), f]);
    }

    // 2. Each new or changed file gets its record; unchanged ones are only checked.
    const summary: ScanSummary = {
      files: files.length,
      added: 0,
      changed: 0,
      moved: 0,
      gone: 0,
      hidden: 0,
      copies: 0,
    };
    const at = isoWithOffset(DateTime.now());
    const seen = new Set<string>();
    let done = 0;
    // The slow part of a file, reading it whole for its hash and what it says about itself, is
    // done a few groups ahead, outside the write queue: one file at a time, a disk only ever
    // has one read to do and the scan waits on each in turn. What follows from it (the index,
    // the sidecars) is still done one group at a time, in the folder's order, as before.
    const prepare = async (f: { rel: string; mtimeMs: number }): Promise<Prepared> => {
      const relPath = `${FOLDER_TOP}/${f.rel}`;
      const abs = this.resolve(relPath);
      const sidecar = await stat(this.sidecarPath(relPath)).catch(() => undefined);
      if (sidecar && sidecar.mtimeMs >= f.mtimeMs && this.index.item(relPath)) {
        return { relPath, abs, sidecar, unchanged: true };
      }
      const sha256 = await hashFile(abs).catch(() => undefined);
      if (!sha256) return { relPath, abs, sidecar };
      // What it says about itself only if it may be needed: not for content known already.
      const known = sidecar
        ? (await this.readSidecar(relPath).catch(() => undefined))?.sha256 === sha256
        : false;
      // A failure here is left for later: asked again where it is needed, it stops the scan
      // there, as before, and not for a file that turns out not to need it (a copy, a hidden one).
      const facts =
        known || this.deleted.has(sha256)
          ? undefined
          : await this.metadata.read(abs, basename(f.rel)).catch(() => undefined);
      return { relPath, abs, sidecar, sha256, facts };
    };
    const lists = [...groups.values()];
    const ahead: (Promise<Map<string, Prepared>> | undefined)[] = [];
    const start = (i: number) => {
      const list = lists[i];
      if (!list) return;
      const work = Promise.all(list.map(async (f) => [f.rel, await prepare(f)] as const)).then(
        (pairs) => new Map(pairs),
      );
      // Waited for in turn below; until then, a failure isn't an unhandled one.
      work.catch(() => {});
      ahead[i] = work;
    };
    for (let i = 0; i < SCAN_AHEAD; i++) start(i);
    for (let n = 0; n < lists.length; n++) {
      const list = lists[n] as typeof files;
      const prepared = (await ahead[n]) as Map<string, Prepared>;
      ahead[n] = undefined;
      start(n + SCAN_AHEAD);
      await this.writes.run(async () => {
        const hasImage = list.some((f) => !isVideoName(f.rel) && !isRawName(f.rel));
        const roleOf = (name: string): Role =>
          isVideoName(name) && hasImage
            ? "live-video"
            : isRawName(name) && hasImage
              ? "raw"
              : "original";
        // The picture first: the other files of its pair take its time.
        const first = (f: { rel: string }) => (roleOf(f.rel) === "original" ? 0 : 1);
        const group = [...list].sort((a, b) => first(a) - first(b));
        let groupTime: ResolvedTime | undefined;
        for (const f of group) {
          let p = prepared.get(f.rel) as Prepared;
          seen.add(p.relPath);
          onProgress?.(++done, files.length, basename(f.rel));
          if (p.unchanged) {
            if (this.index.item(p.relPath)) continue;
            // Left the index since it was looked at (a copy folded away): looked at again.
            p = await prepare({ ...f, mtimeMs: Number.POSITIVE_INFINITY });
          }
          const { relPath, abs, sidecar, sha256 } = p;
          if (!sha256) continue;
          if (this.deleted.has(sha256)) {
            summary.hidden++;
            continue;
          }
          // The same content at another path: a second copy (shown once), or moved there.
          const indexed = await this.ownPath(sha256);
          const other = indexed !== undefined && indexed !== relPath ? indexed : undefined;
          if (other && (await stat(this.resolve(other)).catch(() => undefined))) {
            // Its old content, if it had other content before, is no longer here.
            this.index.remove(relPath);
            summary.copies++;
            continue;
          }
          const before = sidecar
            ? await this.readSidecar(relPath).catch(() => undefined)
            : undefined;
          let carried: PhotoRecord | undefined;
          if (other) {
            // Moved: the old path leaves the index, its details come along (unless this path has
            // its own sidecar of the same content, which then wins).
            if (before?.sha256 !== sha256) {
              carried = await this.readSidecar(other).catch(() => undefined);
              await rm(this.sidecarPath(other), { force: true });
              summary.moved++;
            }
            this.index.remove(other);
          }
          if (before?.sha256 === sha256) {
            // Only its date changed (a copy, a sync), or it came back: the sidecar is right.
            this.index.put(sha256, relPath);
            this.index.putItem(relPath, before);
            continue;
          }
          // Edited in place: what was asked about the old content no longer holds.
          if (before) this.index.dropQuestions(relPath);
          const name = basename(f.rel);
          const dir = dirname(f.rel) === "." ? "" : dirname(f.rel);
          const role = roleOf(name);
          const member: ItemMember = {
            role,
            file: { path: abs, sha256, size: 0 },
            hints: { originalName: name, folders: dir ? dir.split("/") : [] },
          };
          const facts = p.facts ?? (await this.metadata.read(abs, name));
          let time = this.resolveTime(member, facts);
          if (groupTime && rank(groupTime.confidence) > rank(time.confidence)) time = groupTime;
          if (role === "original") groupTime = time;
          const origin = classifyOrigin(
            facts.device
              ? { originalName: name, folders: member.hints.folders ?? [], device: facts.device }
              : { originalName: name, folders: member.hints.folders ?? [] },
          );
          const record = buildRecord(member, facts, time, origin, FOLDER_SOURCE, at, []);
          // The album is the folder itself, by its own path: names in the app map onto it.
          const album = folderAlbum(dir);
          record.albums = album ? [album] : [];
          if (group.length > 1) record.pair = stem(name);
          if (carried)
            carryOver(carried, record, other && inFolder(other) ? albumOf(other) : undefined);
          else if (before) carryOver(before, record, album);
          await this.writeSidecar(relPath, record);
          this.index.put(sha256, relPath);
          if (carried) continue;
          if (before) summary.changed++;
          else summary.added++;
        }
      });
    }

    // 3. Files no longer there leave the gallery (their sidecars stay).
    await this.writes.run(async () => {
      for (const path of known) {
        // A moved file's old path has left already: it was counted as moved.
        if (seen.has(path) || !this.index.item(path)) continue;
        this.index.remove(path);
        summary.gone++;
      }
    });
    await this.scanCopies();
    return summary;
  }

  // ---------- files another app keeps (a chat's pictures) ----------

  private linkedRoots = new Map<string, string>();

  /** Where linked files are, by source; a source no longer given is left out of the gallery. */
  setLinkedSources(roots: Record<string, string>): void {
    this.linkedRoots = new Map(
      Object.entries(roots).filter(([id]) => /^[a-z0-9][a-z0-9-]*$/.test(id)),
    );
  }

  /** Files of sources no longer given leave the gallery (their sidecars stay). */
  async pruneLinked(): Promise<number> {
    let gone = 0;
    for (const path of this.index.withPrefix(`${LINKED_TOP}/`)) {
      if (this.linkedRoots.has(path.split("/")[1] ?? "")) continue;
      this.index.remove(path);
      gone++;
    }
    return gone;
  }

  /**
   * Shows the files a source keeps where they are: new and changed ones get a sidecar (in
   * linked/<source>/), files no longer listed leave the gallery. A picture the library has
   * already (the same bytes) is shown once, from the library; one deleted here stays out.
   */
  async scanLinked(
    source: string,
    files: LinkedFile[],
    onProgress?: (done: number, total: number, name: string) => void,
  ): Promise<ScanSummary> {
    const base = this.linkedRoots.get(source);
    if (!base) throw new Error(`no linked source ${source}`);
    const prefix = `${LINKED_TOP}/${source}/`;
    const known = this.index.withPrefix(prefix);
    const summary: ScanSummary = {
      files: files.length,
      added: 0,
      changed: 0,
      moved: 0,
      gone: 0,
      hidden: 0,
      copies: 0,
    };
    const at = isoWithOffset(DateTime.now());
    const seen = new Set<string>();
    let done = 0;
    for (const f of files) {
      const relPath = `${prefix}${toPosix(f.rel)}`;
      if (!isMediaName(relPath)) continue;
      seen.add(relPath);
      onProgress?.(++done, files.length, basename(f.rel));
      let abs: string;
      try {
        abs = this.resolve(relPath);
      } catch {
        continue;
      }
      const info = await stat(abs).catch(() => undefined);
      if (!info?.isFile()) continue;
      const sidecar = await stat(this.sidecarPath(relPath)).catch(() => undefined);
      if (sidecar && sidecar.mtimeMs >= info.mtimeMs && this.index.item(relPath)) continue;
      const sha256 = await hashFile(abs).catch(() => undefined);
      if (!sha256) continue;
      if (this.deleted.has(sha256)) {
        summary.hidden++;
        continue;
      }
      // The same picture is there already (from the camera, or another chat): shown once.
      const other = this.index.get(sha256);
      if (other && other !== relPath && (await stat(this.resolve(other)).catch(() => undefined))) {
        // Its sidecar from before goes too, or a rebuild would show it twice.
        await this.writes.run(async () => {
          this.index.remove(relPath);
          await rm(this.sidecarPath(relPath), { force: true });
        });
        summary.copies++;
        continue;
      }
      await this.writes.run(async () => {
        const before = sidecar ? await this.readSidecar(relPath).catch(() => undefined) : undefined;
        if (before?.sha256 === sha256) {
          this.index.put(sha256, relPath);
          this.index.putItem(relPath, before);
          return;
        }
        const name = basename(f.rel);
        const member: ItemMember = {
          role: "original",
          file: { path: abs, sha256, size: info.size },
          hints: {
            originalName: name,
            ...(f.time ? { time: f.time } : {}),
            ...(f.description ? { description: f.description } : {}),
          },
        };
        const facts = await this.metadata.read(abs, name);
        const record = buildRecord(
          member,
          facts,
          this.resolveTime(member, facts),
          "messenger",
          source,
          at,
          [],
        );
        record.tags = [...new Set([...record.tags, ...f.tags])];
        if (before) {
          this.index.dropQuestions(relPath);
          carryOver(before, record, undefined);
        }
        await this.writeSidecar(relPath, record);
        this.index.put(sha256, relPath);
        if (before) summary.changed++;
        else summary.added++;
      });
    }
    await this.writes.run(async () => {
      for (const path of known) {
        if (seen.has(path) || !this.index.item(path)) continue;
        this.index.remove(path);
        summary.gone++;
      }
    });
    return summary;
  }

  /**
   * The library's own file with this content. A chat's copy (linked) isn't one: the library keeps
   * its own, and the chat's copy leaves the gallery (and its sidecar goes), so that the picture
   * stays when the chat goes.
   */
  private async ownPath(sha256: string): Promise<string | undefined> {
    const path = this.index.get(sha256);
    if (path === undefined || !inLinked(path)) return path;
    this.index.remove(path);
    await rm(this.sidecarPath(path), { force: true });
    return undefined;
  }

  /**
   * Turns photos clockwise by 90, 180 or 270 degrees (with their pair). Kept in the sidecar; the
   * file stays as it is. Answers each photo's rotation now.
   */
  async rotate(paths: string[], by: number): Promise<Record<string, number>> {
    if (![90, 180, 270, -90].includes(by)) throw new Error("by: 90, 180, 270 or -90");
    const out: Record<string, number> = {};
    const done = new Set<string>();
    for (const path of paths) {
      const item = this.index.item(path);
      if (!item || item.kind !== "photo" || done.has(item.path)) continue;
      for (const member of [item, ...this.index.pairOf(item)]) {
        if (done.has(member.path) || member.kind !== "photo") continue;
        done.add(member.path);
        const record = await this.readSidecar(member.path);
        const turned = ((((record.rotation ?? 0) + by) % 360) + 360) % 360;
        if (turned) record.rotation = turned;
        else delete record.rotation;
        await this.writeSidecar(member.path, record);
        out[member.path] = turned;
      }
    }
    return out;
  }

  /** Tags whose photos stay out of the timeline (still found by their tag, albums, search). */
  get hiddenTags(): string[] {
    return this.config.timeline.hideTags;
  }

  async setHiddenTags(tags: string[]): Promise<void> {
    this.config.timeline.hideTags = [...new Set(tags)];
    await saveConfig(this.root, this.config);
  }

  private deleted = new Set<string>();

  private async loadDeleted(): Promise<void> {
    try {
      const text = await readFile(join(this.root, DELETED_FILE), "utf8");
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          this.deleted.add((JSON.parse(line) as DeletedEntry).sha256);
        } catch {}
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  /** True if this content was deleted; imports leave it out. */
  isDeleted(sha256: string): boolean {
    return this.deleted.has(sha256);
  }

  /** True if an import would leave this content out: the library has it, or let it go. */
  has(sha256: string): boolean {
    const path = this.index.get(sha256);
    // What only a linked source has, an import takes in as the library's own.
    return this.deleted.has(sha256) || (path !== undefined && !inLinked(path));
  }

  /**
   * Deletes a file for good: the file, its sidecar and its album links go; its fingerprint
   * stays in deleted.jsonl so that no later import brings it back. With `withPair`, the other
   * files of its pair (Live Photo video, RAW, edit) go too. Returns the deleted paths.
   */
  async delete(
    path: string,
    options: { withPair?: boolean; by?: string; supersededBy?: string; encrypted?: boolean } = {},
  ): Promise<string[]> {
    const item = this.index.item(path);
    if (!item) throw new Error("no such file");
    const targets = [item, ...(options.withPair ? this.index.pairOf(item) : [])];
    const done: string[] = [];
    for (const target of targets) {
      // Its stack goes on without it (with a new cover, if it was the cover).
      if (target.stack) await this.unstack(target.path);
      const abs = this.resolve(target.path);
      let record: PhotoRecord | undefined;
      try {
        record = await this.readSidecar(target.path);
      } catch {}
      // Album links: files in its album folders with the same inode, or copies of it (on file
      // systems without hard links).
      const info = await stat(abs).catch(() => undefined);
      if (info && !inFolder(target.path) && !inLinked(target.path)) {
        for (const album of record?.albums ?? []) {
          const dir = join(this.root, ALBUMS_DIR, ...album.split("/"));
          for (const name of await listDir(dir)) {
            const other = await stat(join(dir, name)).catch(() => undefined);
            if (!other?.isFile() || other.size !== info.size) continue;
            const same = other.ino === info.ino && other.dev === info.dev;
            if (same || (await hashFile(join(dir, name))) === target.sha256) {
              await unlink(join(dir, name));
            }
          }
        }
      }
      const entry: DeletedEntry = {
        sha256: target.sha256,
        path: options.encrypted ? ENCRYPTED_DIR : target.path,
        deletedAt: isoWithOffset(DateTime.now()),
      };
      if (options.encrypted) entry.encrypted = true;
      else if (record?.originalName) entry.originalName = record.originalName;
      if (options.by) entry.by = options.by;
      if (options.supersededBy) entry.supersededBy = options.supersededBy;
      await appendFile(join(this.root, DELETED_FILE), `${JSON.stringify(entry)}\n`);
      this.deleted.add(target.sha256);
      // In a folder read in place, a file Allod may not change stays; it is only left out. So
      // does one it may change on a disk that takes no writing after all (a read-only mount):
      // left out as with write = false, not a failure that leaves it half deleted.
      if (this.writable(target.path, record)) {
        await rm(abs, { force: true }).catch((error: NodeJS.ErrnoException) => {
          if (!inFolder(target.path) || !UNWRITABLE.has(error.code ?? "")) throw error;
        });
      }
      await rm(this.sidecarPath(target.path), { force: true });
      this.index.remove(target.path);
      done.push(target.path);
    }
    return done;
  }

  // ---------- the same picture twice; tags; what the user decides ----------

  /** Photos taken this close in time are compared as possible copies of each other. */
  private static readonly COPY_WINDOW_MS = 2000;

  private async copyOf(item: GalleryItem, record?: PhotoRecord): Promise<Copy> {
    const info = await stat(this.resolve(item.path)).catch(() => undefined);
    const r = record ?? (await this.readSidecar(item.path).catch(() => undefined));
    const copy: Copy = { path: item.path, bytes: info?.size ?? 0 };
    if (item.width) copy.width = item.width;
    if (item.height) copy.height = item.height;
    if (r?.device) copy.device = r.device;
    return copy;
  }

  /**
   * The larger copy, where the two are the same picture at different sizes (a resized or
   * "storage saver" copy); undefined otherwise, and when the larger one is a chat's (the library
   * keeps its own: the user is asked).
   */
  private async larger(a: Copy, b: Copy, turn = 0): Promise<"a" | "b" | undefined> {
    const file = (c: Copy) => ({ ...c, file: this.resolve(c.path) });
    if (!(await onlyResized(file(a), file(b), turn))) return undefined;
    const [keep, drop] =
      (a.width ?? 0) * (a.height ?? 0) > (b.width ?? 0) * (b.height ?? 0) ? [a, b] : [b, a];
    if (inLinked(keep.path) && !inLinked(drop.path)) return undefined;
    return keep === a ? "a" : "b";
  }

  /** Two single photos that look like the same picture, unless the user said they aren't. */
  private looksSame(
    a: GalleryItem,
    b: GalleryItem,
    notSame: string[],
    limit = SAME_PICTURE,
  ): boolean {
    return this.comparable(a, b, notSame) && hamming(a.phash as string, b.phash as string) <= limit;
  }

  /** Two single photos with hashes that may be copies, unless the user said they aren't. */
  private comparable(a: GalleryItem, b: GalleryItem, notSame: string[]): boolean {
    if (a.path === b.path || a.pair || b.pair || !a.phash || !b.phash) return false;
    // All zeros: an unreadable file, or a picture with no detail (all one colour).
    if (/^0+$/.test(a.phash) || /^0+$/.test(b.phash)) return false;
    if (notSame.includes(b.sha256)) return false;
    // Already kept together as versions.
    return !(a.stack && a.stack === b.stack);
  }

  /**
   * Two single photos that may be one picture, one of them on its side (shapes swapped). Reads no
   * file; `turnOf` then looks.
   */
  private mayBeTurned(a: GalleryItem, b: GalleryItem, notSame: string[]): boolean {
    return this.comparable(a, b, notSame) && onItsSide(a, b);
  }

  /** The turn (degrees clockwise) that makes `b` look like `a`; 0 if none does. */
  private async turnOf(a: GalleryItem, b: GalleryItem): Promise<number> {
    for (const turn of SIDE_TURNS) {
      const hash = await dhash(this.resolve(b.path), turn);
      if (hash && hamming(a.phash as string, hash) <= SAME_PICTURE) return turn;
    }
    return 0;
  }

  /**
   * Which of two copies, one on its side, to keep without asking: the larger, when they are the
   * same picture only resized and the larger has the camera's details (its turn is the camera's
   * own). Undefined: the user is asked.
   */
  private async turnedKeeper(a: Copy, b: Copy, turn: number): Promise<"a" | "b" | undefined> {
    const larger = await this.larger(a, b, turn);
    if (!larger) return undefined;
    return (larger === "a" ? a : b).device ? larger : undefined;
  }

  /**
   * How two photos that look alike relate: copies of the same picture ("same"), a black and
   * white version and its colour one (`colour` names the colour one), or neither.
   */
  private async relation(
    a: GalleryItem,
    b: GalleryItem,
    recordA?: PhotoRecord,
  ): Promise<{ same: true } | { colour: GalleryItem } | undefined> {
    const close = hamming(a.phash as string, b.phash as string);
    if (close > TONED_PICTURE) return undefined;
    // A filter changes the tones as well: looser, but only when exactly one has no colour.
    const [ma, mb] = [await this.monoOf(a, recordA), await this.monoOf(b)];
    if (ma !== undefined && mb !== undefined && ma !== mb) return { colour: ma ? b : a };
    return close <= SAME_PICTURE ? { same: true } : undefined;
  }

  /** Black and white? From the sidecar, or (files from before it knew) from the file. */
  private async monoOf(item: GalleryItem, record?: PhotoRecord): Promise<boolean | undefined> {
    const r = record ?? (await this.readSidecar(item.path).catch(() => undefined));
    if (r?.mono) return true;
    return isMono(this.resolve(item.path));
  }

  // ---------- dates the user gives ----------

  /**
   * Gives photos the capture time the user knows (`local`: "2016-07-12" or "2016-07-12T14:30",
   * in `zone` or the library's time zone). Their pairs get it too. In a library Allod lays out,
   * the files then move to where that date puts them (album links stay: they are hard links);
   * in a folder read in place they stay where they are. Returns the new paths.
   */
  async setDate(paths: string[], local: string, zone?: string): Promise<string[]> {
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(local);
    const taken = DateTime.fromISO(dateOnly ? `${local}T12:00` : local, {
      zone: zone ?? this.config.layout.defaultTimezone,
    });
    if (!taken.isValid || taken.year < 1826 || taken > DateTime.now().plus({ days: 1 }))
      throw new Error("not a date a photo can have");
    const moved: string[] = [];
    const done = new Set<string>();
    for (const path of paths) {
      const item = this.index.item(path);
      if (!item || done.has(item.path)) continue;
      const group = [item, ...this.index.pairOf(item)];
      for (const member of group) done.add(member.path);
      moved.push(...(await this.redate(group, taken)));
    }
    return moved;
  }

  /**
   * One group (a photo and its pair): the new time in the sidecars, then the new place. The
   * user's date, unless Allod found a better one itself.
   */
  private async redate(
    group: GalleryItem[],
    taken: DateTime,
    how: { source: DateSource; confidence: DateConfidence } = {
      source: "user",
      confidence: "user",
    },
  ): Promise<string[]> {
    const records = await Promise.all(group.map((m) => this.readSidecar(m.path)));
    for (const record of records) {
      record.taken = isoWithOffset(taken);
      record.dateConfidence = how.confidence;
      record.dateSource = how.source;
    }
    const primary = group[0] as GalleryItem;
    const first = records[0] as PhotoRecord;
    // Where the date puts it: the same top folder (library/ or received/<origin>/), by the template.
    const inLayout = !inFolder(primary.path) && /^(library|received)\//.test(primary.path);
    let base: Base | undefined;
    if (inLayout) {
      const top = primary.path.startsWith(`${RECEIVED_DIR}/`)
        ? join(RECEIVED_DIR, first.origin)
        : LIBRARY_DIR;
      const values: Parameters<typeof renderTemplate>[1] = {
        taken,
        original: stem(first.originalName),
        sha256: first.sha256,
        source: first.provenance[0]?.source ?? "allod",
        kind: isVideoName(primary.path) ? "video" : "photo",
      };
      if (first.device) values.device = first.device;
      const wanted = this.reserveBase(top, renderTemplate(this.config.layout.library, values));
      if (toPosix(dirname(primary.path)) !== toPosix(wanted.dir)) base = wanted;
    }
    const paths: string[] = [];
    for (const [i, member] of group.entries()) {
      const record = records[i] as PhotoRecord;
      let path = member.path;
      if (base) {
        const ext = normalizedExtension(member.path);
        const suffix = ROLE_SUFFIX[record.role];
        for (let n = 1; ; n++) {
          const name = `${base.name}${suffix}${n > 1 ? `_${n}` : ""}${ext ? `.${ext}` : ""}`;
          const target = toPosix(join(base.dir, name));
          await this.makeDir(base.dir);
          if (await moveNew(this.resolve(member.path), this.resolve(target))) {
            await rm(this.sidecarPath(member.path), { force: true });
            this.index.remove(member.path);
            path = target;
            break;
          }
        }
        if (group.length > 1) record.pair = base.name;
      }
      // Allod's own files carry the capture time as their date too; a user's folder is left alone.
      if (inLayout)
        await utimes(this.resolve(path), taken.toJSDate(), taken.toJSDate()).catch(() => {});
      await this.writeSidecar(path, record);
      this.index.put(record.sha256, path);
      paths.push(path);
    }
    return paths;
  }

  // ---------- stacks: versions of one picture, kept together ----------

  /** The versions in an item's stack (the cover first); empty if it is in none. */
  stackOf(item: GalleryItem): GalleryItem[] {
    return item.stack ? this.index.stack(item.stack) : [];
  }

  /**
   * Keeps files together as versions of one picture: the gallery shows `cover`, the others are
   * a click away. Stacks they are in already join this one.
   */
  async stack(paths: string[], coverPath: string): Promise<void> {
    const cover = this.index.item(coverPath);
    if (!cover) throw new Error("no such file");
    const members = new Map<string, GalleryItem>();
    for (const path of [coverPath, ...paths]) {
      const item = this.index.item(path);
      if (!item) throw new Error("no such file");
      members.set(item.path, item);
      for (const other of this.stackOf(item)) members.set(other.path, other);
    }
    if (members.size < 2) return;
    for (const member of members.values()) {
      if (member.stack !== cover.sha256) await this.setStack(member.path, cover.sha256);
    }
    // Questions about two of its versions are answered.
    for (const q of this.index.questions()) {
      if (members.has(q.a) && members.has(q.b)) this.index.dropQuestion(q.key);
    }
  }

  /** Takes a file out of its stack; the rest stays together, with a new cover if needed. */
  async unstack(path: string): Promise<void> {
    const item = this.index.item(path);
    if (!item?.stack) return;
    const rest = this.stackOf(item).filter((i) => i.path !== path);
    await this.setStack(path, undefined);
    if (rest.length < 2) {
      for (const other of rest) await this.setStack(other.path, undefined);
      return;
    }
    // It was the cover (or the cover is gone): the next version takes its place.
    if (!rest.some((i) => i.sha256 === item.stack)) {
      const cover = rest[0] as GalleryItem;
      for (const other of rest) await this.setStack(other.path, cover.sha256);
    }
  }

  /** Shows another version of a stack in the gallery. */
  async setCover(path: string): Promise<void> {
    const item = this.index.item(path);
    if (!item?.stack) throw new Error("not in a stack");
    await this.stack(
      this.stackOf(item).map((i) => i.path),
      path,
    );
  }

  private async setStack(path: string, id: string | undefined): Promise<void> {
    const record = await this.readSidecar(path);
    if (id) record.stack = id;
    else delete record.stack;
    await this.writeSidecar(path, record);
  }

  /**
   * After a new single photo is placed: is it a copy of one already here? A clearly better copy
   * takes the other's place, a clearly worse one gives way; when unsure, the user is asked.
   */
  private async compareCopies(
    path: string,
    record: PhotoRecord,
  ): Promise<IngestResult | undefined> {
    const item = this.index.item(path);
    if (!item?.phash || !item.taken) return undefined;
    const others = this.index
      .near(item.sortMs, PhotoLibrary.COPY_WINDOW_MS)
      .filter((o) => this.looksSame(item, o, record.notSame ?? [], TONED_PICTURE))
      .sort(
        (x, y) =>
          hamming(item.phash as string, x.phash as string) -
          hamming(item.phash as string, y.phash as string),
      );
    const other = others[0];
    if (!other) return this.compareTurned(item, path, record);
    const mine = await this.copyOf(item, record);
    const theirs = await this.copyOf(other);
    if (!sameShape(mine, theirs)) return undefined;
    const relation = await this.relation(item, other, record);
    if (!relation) return undefined;
    // A black and white version and its colour one are versions, not a worse copy: a stack.
    if ("colour" in relation) {
      await this.stack([item.path, other.path], relation.colour.path);
      return result("added", path, await this.readSidecar(path));
    }
    const clear = better(mine, theirs);
    const choice = clear !== "unsure" ? clear : ((await this.larger(mine, theirs)) ?? "unsure");
    if (choice === "a") {
      await this.supersede(other.path, path);
      return { ...result("added", path, await this.readSidecar(path)), status: "replaced" };
    }
    if (choice === "b") {
      await this.supersede(path, other.path);
      return {
        ...result("duplicate", other.path, await this.readSidecar(other.path)),
        status: "worse",
      };
    }
    // The same picture with its details rewritten (Google Photos does): the one here stays,
    // unless that is a chat's copy (the library keeps its own).
    if (await samePicture(this.resolve(path), this.resolve(other.path))) {
      if (inLinked(other.path)) {
        await this.supersede(other.path, path);
        return result("added", path, await this.readSidecar(path));
      }
      await this.supersede(path, other.path);
      return result("duplicate", other.path, await this.readSidecar(other.path));
    }
    this.index.putQuestion({
      key: questionKey(other.sha256, item.sha256),
      a: other.path,
      b: path,
      suggest: "unsure",
    });
    return undefined;
  }

  /**
   * After a new single photo is placed, when no copy looks like it: is one here on its side? The
   * larger copy stays when that is clear (see `turnedKeeper`); else the user is asked.
   */
  private async compareTurned(
    item: GalleryItem,
    path: string,
    record: PhotoRecord,
  ): Promise<IngestResult | undefined> {
    for (const other of this.index.near(item.sortMs, PhotoLibrary.COPY_WINDOW_MS)) {
      if (!this.mayBeTurned(item, other, record.notSame ?? [])) continue;
      const turn = await this.turnOf(item, other);
      if (!turn) continue;
      const mine = await this.copyOf(item, record);
      const theirs = await this.copyOf(other);
      const keeper = await this.turnedKeeper(mine, theirs, turn);
      if (keeper === "a") {
        await this.supersede(other.path, path);
        return { ...result("added", path, await this.readSidecar(path)), status: "replaced" };
      }
      if (keeper === "b") {
        await this.supersede(path, other.path);
        return {
          ...result("duplicate", other.path, await this.readSidecar(other.path)),
          status: "worse",
        };
      }
      this.index.putQuestion({
        key: questionKey(other.sha256, item.sha256),
        a: other.path,
        b: path,
        suggest: better(theirs, mine),
      });
      return undefined;
    }
    return undefined;
  }

  /**
   * One copy takes another's place: the keeper gets everything the other knew (albums, people,
   * descriptions, where it came from, a better date), the other goes, with its fingerprint kept
   * as superseded so that it doesn't come back.
   */
  async supersede(loserPath: string, keeperPath: string, by?: string): Promise<void> {
    const loser = await this.readSidecar(loserPath);
    const keeper = await this.readSidecar(keeperPath);
    for (const album of loser.albums) {
      if (keeper.albums.includes(album)) continue;
      keeper.albums.push(album);
      await this.linkIntoAlbum({ path: album }, keeperPath, keeper.sha256, "allod");
    }
    keeper.provenance.push(
      ...loser.provenance.filter(
        (p) => !keeper.provenance.some((k) => k.source === p.source && k.id === p.id),
      ),
    );
    keeper.subjects = [...new Set([...keeper.subjects, ...loser.subjects])];
    keeper.tags = [...new Set([...keeper.tags, ...loser.tags])];
    if (loser.tagsRejected?.length)
      keeper.tagsRejected = [...new Set([...(keeper.tagsRejected ?? []), ...loser.tagsRejected])];
    if (keeper.title === undefined && loser.title !== undefined) keeper.title = loser.title;
    if (keeper.description === undefined && loser.description !== undefined) {
      keeper.description = loser.description;
    }
    if (keeper.gps === undefined && loser.gps !== undefined) keeper.gps = loser.gps;
    if (keeper.rating === undefined && loser.rating !== undefined) keeper.rating = loser.rating;
    if (loser.archived) keeper.archived = true;
    if (loser.hidden) keeper.hidden = true;
    if (loser.notSame?.length)
      keeper.notSame = [...new Set([...(keeper.notSame ?? []), ...loser.notSame])];
    if (rank(loser.dateConfidence) > rank(keeper.dateConfidence) && loser.taken) {
      keeper.taken = loser.taken;
      keeper.dateConfidence = loser.dateConfidence;
      if (loser.dateSource) keeper.dateSource = loser.dateSource;
    }
    await this.writeSidecar(keeperPath, keeper);
    // The keeper takes the other's place in its stack (on top, if the other was).
    const inStack = this.index.item(loserPath);
    if (inStack?.stack && inStack.path !== keeperPath) {
      const cover = (this.stackOf(inStack)[0] as GalleryItem).path;
      await this.stack([loserPath, keeperPath], cover === loserPath ? keeperPath : cover);
    }
    await this.delete(loserPath, { supersededBy: keeper.sha256, ...(by ? { by } : {}) });
  }

  /**
   * Questions for the user: possible copies, and tags a model wasn't sure of (the photos asked
   * about `tag`, if given, else about any), with how many photos each tag asks about.
   */
  questions(tag?: string): {
    duplicates: DuplicateQuestion[];
    tags: GalleryItem[];
    tagCounts: { tag: string; count: number }[];
  } {
    return {
      duplicates: this.index.questions(),
      tags: this.index.tagQuestions(200, tag),
      tagCounts: this.index.tagQuestionCounts(),
    };
  }

  /**
   * Answers all copy questions at once: "stack" keeps both of every pair as versions (nothing
   * is deleted; the better one, where Allod has a view, on top), "suggested" keeps the better
   * one where Allod has a view and leaves the others asked. Returns how many were answered.
   */
  async answerAllDuplicates(how: "stack" | "suggested", by?: string): Promise<number> {
    let done = 0;
    for (const q of this.index.questions()) {
      // An earlier answer may have dealt with it (a stack, a deleted copy).
      if (!this.index.item(q.a) || !this.index.item(q.b)) {
        this.index.dropQuestion(q.key);
        continue;
      }
      if (how === "suggested" && q.suggest === "unsure") continue;
      if (how === "stack") await this.answerDuplicate(q.key, "stack", by);
      else await this.answerDuplicate(q.key, q.suggest as "a" | "b", by);
      done++;
    }
    return done;
  }

  /**
   * The user's answer to "the same picture?": keep a, keep b, keep both as versions of one
   * picture (a stack; the better one, if Allod has a view, on top), or both are different pictures.
   */
  async answerDuplicate(
    key: string,
    answer: "a" | "b" | "stack" | "both",
    by?: string,
  ): Promise<void> {
    const q = this.index.questions().find((x) => x.key === key);
    if (!q) throw new Error("no such question");
    if (answer === "stack") await this.stack([q.a, q.b], q.suggest === "b" ? q.b : q.a);
    else if (answer === "a") await this.supersede(q.b, q.a, by);
    else if (answer === "b") await this.supersede(q.a, q.b, by);
    else {
      const a = await this.readSidecar(q.a);
      const b = await this.readSidecar(q.b);
      a.notSame = [...new Set([...(a.notSame ?? []), b.sha256])];
      b.notSame = [...new Set([...(b.notSame ?? []), a.sha256])];
      await this.writeSidecar(q.a, a);
      await this.writeSidecar(q.b, b);
      // Only this question: the two may still look like a third file.
      this.index.dropQuestion(q.key);
    }
  }

  /** Answers about one tag for many photos at once. */
  async answerTags(tag: string, answers: { path: string; fits: boolean }[]): Promise<void> {
    for (const a of answers) {
      if (this.index.item(a.path)) await this.answerTag(a.path, tag, a.fits);
    }
  }

  /** The user's answer to "does this tag fit?": written into the sidecar, never asked again. */
  async answerTag(path: string, tag: string, fits: boolean): Promise<void> {
    const record = await this.readSidecar(path);
    record.tags = record.tags.filter((t) => t !== tag);
    record.tagsRejected = (record.tagsRejected ?? []).filter((t) => t !== tag);
    if (fits) record.tags.push(tag);
    else record.tagsRejected.push(tag);
    if (record.tagsRejected.length === 0) delete record.tagsRejected;
    await this.writeSidecar(path, record);
  }

  /**
   * Adds the tags a file's camera, origin and kind give, and a model's sure ones (for files from
   * before tags existed, or scored before a threshold changed). True if something was added.
   */
  private withMetaTags(path: string, record: PhotoRecord): boolean {
    const rejected = new Set(record.tagsRejected ?? []);
    const add = metaTags({
      ...(record.device ? { device: record.device } : {}),
      origin: record.origin,
      kind: isVideoName(path) ? "video" : "photo",
    }).filter((t) => !record.tags.includes(t) && !rejected.has(t));
    // A model's sure tags too, by today's threshold.
    for (const [tag, score] of Object.entries(record.tagScores ?? {})) {
      if (score >= SURE && !record.tags.includes(tag) && !rejected.has(tag) && !add.includes(tag))
        add.push(tag);
    }
    record.tags.push(...add);
    return add.length > 0;
  }

  /** A model's scores for a photo: sure ones become tags, unsure ones questions. */
  async setModelTags(path: string, scores: Record<string, number>): Promise<void> {
    const record = await this.readSidecar(path);
    this.withMetaTags(path, record);
    const rejected = new Set(record.tagsRejected ?? []);
    record.tagScores = { ...(record.tagScores ?? {}), ...scores };
    for (const [tag, score] of Object.entries(scores)) {
      if (score >= SURE && !rejected.has(tag) && !record.tags.includes(tag)) record.tags.push(tag);
    }
    await this.writeSidecar(path, record);
  }

  /** Gives a photo its fingerprint (for files from before fingerprints existed). */
  async setHash(path: string, phash: string): Promise<void> {
    const record = await this.readSidecar(path);
    record.phash = phash;
    await this.writeSidecar(path, record);
  }

  /** Photos a model hasn't looked at yet (no scores, no fingerprint, no vector of `model`). */
  /** How many photos are still to look at. */
  unscoredCount(model?: string): number {
    return this.index.unscoredCount(model);
  }

  unscored(limit = 500, model?: string): GalleryItem[] {
    return this.index.unscored(limit, model);
  }

  /** Keeps a picture's vector for search by text (an empty one: unreadable, don't try again). */
  setVector(sha256: string, model: string, vector: Float32Array): void {
    this.index.putVector(sha256, model, vector);
  }

  /**
   * Photos that match a phrase (`query`, its vector from the same model), best first: what is
   * above the floor and close to the best match.
   */
  search(query: Float32Array, model: string, limit = 300): { item: GalleryItem; score: number }[] {
    const hits = this.index.nearest(query, model, limit * 2).filter((h) => h.score >= SEARCH_FLOOR);
    const best = hits[0]?.score ?? 0;
    const kept = hits.filter((h) => h.score >= best - SEARCH_SPREAD);
    const scoreOf = new Map(kept.map((h) => [h.sha256, h.score]));
    return this.index
      .shownFor(kept.map((h) => h.sha256))
      .map((item) => ({ item, score: scoreOf.get(item.sha256) ?? 0 }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /** How far search by text can see: photos with a vector of `model`, of all photos. */
  searchable(model: string): { vectors: number; photos: number } {
    return this.index.vectorCount(model);
  }

  /**
   * Finds possible copies in the whole library and asks about them (after a rebuild, or for a
   * library that grew before this existed). Nothing is replaced without the user here.
   */
  async scanCopies(): Promise<number> {
    const items = this.index.hashed();
    let asked = 0;
    for (let i = 0; i < items.length; i++) {
      const a = items[i] as GalleryItem;
      // A copy folded into another earlier in this search is gone.
      if (!this.index.item(a.path)) continue;
      // Its sidecar only when a photo looks like it: most have none close by.
      let record: PhotoRecord | undefined | null = null;
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j] as GalleryItem;
        if (b.sortMs - a.sortMs > PhotoLibrary.COPY_WINDOW_MS) break;
        const alike = this.looksSame(a, b, [], TONED_PICTURE);
        if (!alike && !this.mayBeTurned(a, b, [])) continue;
        if (!this.index.item(b.path)) continue;
        if (record === null) record = await this.readSidecar(a.path).catch(() => undefined);
        if (!record || record.notSame?.includes(b.sha256)) continue;
        const ca = await this.copyOf(a, record);
        const cb = await this.copyOf(b);
        // One on its side: the larger stays when that is clear, else the user is asked.
        if (!alike) {
          const turn = await this.turnOf(a, b);
          if (!turn) continue;
          const keeper = await this.turnedKeeper(ca, cb, turn);
          if (keeper) {
            const [keep, drop] = keeper === "a" ? [a, b] : [b, a];
            await this.supersede(drop.path, keep.path);
            this.index.dropQuestion(questionKey(a.sha256, b.sha256));
            if (drop === a) break;
            continue;
          }
          this.index.putQuestion({
            key: questionKey(a.sha256, b.sha256),
            a: a.path,
            b: b.path,
            suggest: better(ca, cb),
          });
          asked++;
          continue;
        }
        if (!sameShape(ca, cb)) continue;
        const relation = await this.relation(a, b, record);
        if (!relation) continue;
        if ("colour" in relation) {
          await this.stack([a.path, b.path], relation.colour.path);
          continue;
        }
        // The same picture with its details rewritten: the one here first stays, no question.
        if (await samePicture(this.resolve(a.path), this.resolve(b.path))) {
          const [keep, drop] = (await this.keeperFirst(a, b)) ? [a, b] : [b, a];
          await this.supersede(drop.path, keep.path);
          this.index.dropQuestion(questionKey(a.sha256, b.sha256));
          if (drop === a) break;
          continue;
        }
        // Only the size differs: the larger one stays, no question.
        const larger = await this.larger(ca, cb);
        if (larger) {
          const [keep, drop] = larger === "a" ? [a, b] : [b, a];
          await this.supersede(drop.path, keep.path);
          this.index.dropQuestion(questionKey(a.sha256, b.sha256));
          if (drop === a) break;
          continue;
        }
        this.index.putQuestion({
          key: questionKey(a.sha256, b.sha256),
          a: a.path,
          b: b.path,
          suggest: better(ca, cb),
        });
        asked++;
      }
    }
    return asked;
  }

  /**
   * True if `a` is the copy to keep over `b`: the library's own over a chat's (the chat's is only
   * hidden), else the one that came into the library first.
   */
  private async keeperFirst(a: GalleryItem, b: GalleryItem): Promise<boolean> {
    if (inLinked(a.path) !== inLinked(b.path)) return inLinked(b.path);
    const at = async (i: GalleryItem) =>
      (await this.readSidecar(i.path).catch(() => undefined))?.provenance[0]?.at ?? "";
    const [ta, tb] = [await at(a), await at(b)];
    return ta === tb ? a.path <= b.path : ta < tb;
  }

  /** How many files the library holds, by area (library, undated, received). */
  stats(): { files: number; areas: Record<string, number> } {
    return { files: this.index.count(), areas: this.index.countByArea() };
  }

  async close(): Promise<void> {
    // What is under way (a search for copies after opening) finishes first.
    await this.writes.run(async () => {}).catch(() => {});
    this.index.close();
    await this.metadata.close();
  }

  /** A folder where a source keeps its progress. It is a cache: losing it costs only time. */
  async sourceStateDir(sourceId: string): Promise<string> {
    const dir = join(this.root, CACHE_DIR, "sources", safeSegment(sourceId));
    await mkdir(dir, { recursive: true });
    return dir;
  }

  /** Writes a stream to the library's temporary folder, hashing it on the way. */
  async stage(stream: Readable, mtime?: Date): Promise<StagedFile> {
    const path = join(this.root, CACHE_DIR, "tmp", randomUUID());
    const hash = createHash("sha256");
    let size = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        size += chunk.length;
        done(null, chunk);
      },
    });
    try {
      await pipeline(stream, counter, createWriteStream(path));
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    if (mtime) await utimes(path, mtime, mtime);
    return { path, sha256: hash.digest("hex"), size };
  }

  async discard(file: StagedFile): Promise<void> {
    await rm(file.path, { force: true });
  }

  /**
   * Takes a group of staged files into the library, by the intake steps of spec/sources.md. The
   * staged files are used up, also when it fails.
   */
  async ingest(group: ItemGroup, sourceId: string): Promise<IngestResult[]> {
    try {
      return await this.ingestGroup(group.members, sourceId);
    } finally {
      for (const member of group.members) await this.discard(member.file);
    }
  }

  private async ingestGroup(members: ItemMember[], sourceId: string): Promise<IngestResult[]> {
    const at = isoWithOffset(DateTime.now());
    const results: IngestResult[] = [];

    // 0. Content the user deleted stays out, whichever backup it comes from.
    const kept: ItemMember[] = [];
    for (const member of members) {
      if (!this.deleted.has(member.file.sha256)) kept.push(member);
      else
        results.push({
          status: "deleted",
          origin: "unknown",
          dateConfidence: "none",
          role: member.role,
        });
    }
    const [primary, ...rest] = kept;
    if (!primary) return results;
    const albums = mergeAlbums(kept.map((m) => m.hints.albums ?? []));
    // A library that encrypts what comes in: new photos are encrypted here (copies of plain
    // photos it has merge into those, as before).
    if (encryptsEverything(this.config.raw) && (await everyNew(kept, (sha) => this.ownPath(sha))))
      return [...results, ...(await this.ingestEncrypted(kept, sourceId, at, albums))];
    // Pairs know each other by their shared base name.
    const paired = kept.length > 1;

    // 1. The primary member decides the name, the origin and the destination of the group.
    let base: Base;
    let origin: Origin;
    let groupTime: ResolvedTime | undefined;
    const existingPath = await this.ownPath(primary.file.sha256);
    if (existingPath !== undefined) {
      const record = await this.mergeDuplicate(existingPath, primary, sourceId, at, albums);
      base = baseOf(existingPath, record.role);
      origin = record.origin;
      groupTime = timeOf(record);
      if (paired) await this.setPair(existingPath, base.name);
      results.push(result("duplicate", existingPath, record));
    } else {
      const facts = await this.metadata.read(primary.file.path, primary.hints.originalName);
      groupTime = this.resolveTime(primary, facts);
      origin = classifyOrigin(
        facts.device
          ? {
              originalName: primary.hints.originalName,
              folders: primary.hints.folders ?? [],
              device: facts.device,
            }
          : { originalName: primary.hints.originalName, folders: primary.hints.folders ?? [] },
      );
      const destination = this.config.origins[origin];
      if (destination === "skip") {
        for (const member of kept) {
          results.push({
            status: "skipped",
            origin,
            dateConfidence: groupTime.confidence,
            role: member.role,
          });
        }
        return results;
      }
      const top = this.folder
        ? FOLDER_TOP
        : destination === "library"
          ? LIBRARY_DIR
          : join(RECEIVED_DIR, origin);
      base = this.reserveBase(top, this.relativeBase(primary, groupTime, facts, sourceId));
      const record = buildRecord(primary, facts, groupTime, origin, sourceId, at, albums);
      const path = await this.place(primary, base, record, albums, sourceId, true, paired);
      const copy = paired ? undefined : await this.compareCopies(path, record);
      results.push(copy ?? result("added", path, record));
    }

    // 2. The other members take the primary's base name.
    for (const member of rest) {
      const existing = await this.ownPath(member.file.sha256);
      if (existing !== undefined) {
        const record = await this.mergeDuplicate(existing, member, sourceId, at, albums);
        // Only a file already under this base joins the pair; one elsewhere keeps its own.
        if (isUnder(existing, base)) await this.setPair(existing, base.name);
        results.push(result("duplicate", existing, record));
        continue;
      }
      const facts = await this.metadata.read(member.file.path, member.hints.originalName);
      let time = this.resolveTime(member, facts);
      if (groupTime && rank(groupTime.confidence) > rank(time.confidence)) time = groupTime;
      const record = buildRecord(member, facts, time, origin, sourceId, at, albums);
      const path = await this.place(member, base, record, albums, sourceId, false, paired);
      results.push(result("added", path, record));
    }
    return results;
  }

  /**
   * A group encrypted as it comes in: each member written as an encrypted photo for the
   * library's recipients, with its record and thumbnails; nothing of it stays plain.
   */
  private async ingestEncrypted(
    members: ItemMember[],
    sourceId: string,
    at: string,
    albums: AlbumRef[],
  ): Promise<IngestResult[]> {
    const results: IngestResult[] = [];
    const pair = members.length > 1 ? `pair-${randomUUID().slice(0, 8)}` : undefined;
    let groupTime: ResolvedTime | undefined;
    let origin: Origin = "unknown";
    for (const [i, member] of members.entries()) {
      const name = member.hints.originalName;
      const facts = await this.metadata.read(member.file.path, name);
      let time = this.resolveTime(member, facts);
      if (i === 0) {
        groupTime = time;
        origin = classifyOrigin(
          facts.device
            ? { originalName: name, folders: member.hints.folders ?? [], device: facts.device }
            : { originalName: name, folders: member.hints.folders ?? [] },
        );
        if (this.config.origins[origin] === "skip") {
          return members.map((m) => ({
            status: "skipped",
            origin,
            dateConfidence: time.confidence,
            role: m.role,
          }));
        }
      } else if (groupTime && rank(groupTime.confidence) > rank(time.confidence)) time = groupTime;
      const record = buildRecord(member, facts, time, origin, sourceId, at, albums);
      if (pair) record.pair = pair;
      const area =
        this.config.origins[origin] === "received"
          ? "received"
          : record.taken
            ? "library"
            : "undated";
      const thumbs = {
        s: await this.thumbnails?.(member.file.path, "s", name).catch(() => undefined),
        l: await this.thumbnails?.(member.file.path, "l", name).catch(() => undefined),
      };
      const id = await this.encrypted.seal(
        member.file.path,
        {
          kind: isVideoName(name) ? "video" : "photo",
          area,
          name,
          type: mediaTypeOf(name),
          size: member.file.size,
          record,
        },
        { ...(thumbs.s ? { s: thumbs.s } : {}), ...(thumbs.l ? { l: thumbs.l } : {}) },
      );
      results.push(result("added", `${ENCRYPTED_DIR}/${id}`, record));
    }
    return results;
  }

  private resolveTime(member: ItemMember, facts: FileFacts): ResolvedTime {
    return resolveCaptureTime(
      member.hints.time
        ? {
            file: facts.times,
            originalName: member.hints.originalName,
            sourceTime: member.hints.time,
            defaultZone: this.config.layout.defaultTimezone,
          }
        : {
            file: facts.times,
            originalName: member.hints.originalName,
            defaultZone: this.config.layout.defaultTimezone,
          },
    );
  }

  /** The path below library/ (or received/<origin>/) by the template, without extension. */
  private relativeBase(
    member: ItemMember,
    time: ResolvedTime,
    facts: FileFacts,
    sourceId: string,
  ): string {
    // A folder read in place gets imports in its subfolder, by year, under their own names.
    const imports = this.config.inPlace?.imports;
    if (imports) {
      const year = time.taken ? time.taken.toFormat("yyyy") : "Undated";
      return `${imports}/${year}/${safeSegment(stem(member.hints.originalName))}`;
    }
    const template = this.config.layout.library;
    if (!time.taken && usesTaken(template)) {
      return `${UNDATED_DIR}/${safeSegment(stem(member.hints.originalName))}`;
    }
    const values: Parameters<typeof renderTemplate>[1] = {
      original: stem(member.hints.originalName),
      sha256: member.file.sha256,
      source: sourceId,
      kind: facts.kind,
    };
    if (time.taken) values.taken = time.taken;
    if (facts.device) values.device = facts.device;
    return renderTemplate(template, values);
  }

  /**
   * Finds a base name no other group uses: the first one keeps it, later ones get _2, _3, … A
   * base counts as used when any file has it, whatever its extension, since pairs share it.
   */
  private reserveBase(top: string, relativeBase: string): Base {
    const full = join(top, relativeBase);
    const dir = dirname(full);
    const name = basename(full);
    const prefix = `${toPosix(dir)}/`;
    const entries = this.index.withPrefix(`${prefix}${name}`).map((p) => p.slice(prefix.length));
    let candidate = name;
    for (let n = 2; entries.some((e) => usesBase(e, candidate)); n++) candidate = `${name}_${n}`;
    return { dir, name: candidate };
  }

  /**
   * Moves a staged file into place, writes its sidecar, indexes it and links it into albums. A
   * file already on disk is never overwritten: the primary takes the next base (_2, …), the other
   * members the next name. Returns the path.
   */
  private async place(
    member: ItemMember,
    base: Base,
    record: PhotoRecord,
    albums: AlbumRef[],
    sourceId: string,
    primary: boolean,
    paired: boolean,
  ): Promise<string> {
    const ext = normalizedExtension(member.hints.originalName);
    const suffix = ROLE_SUFFIX[member.role];
    const fileName = (n: string) => (ext ? `${n}.${ext}` : n);
    const first = base.name;
    await this.makeDir(base.dir);
    let name = `${first}${suffix}`;
    for (let n = 2; ; n++) {
      if (await moveNew(member.file.path, this.resolve(join(base.dir, fileName(name))))) break;
      if (primary) base.name = `${first}_${n}`;
      name = primary ? `${base.name}${suffix}` : `${first}${suffix}_${n}`;
    }
    const relPath = join(base.dir, fileName(name));
    const absPath = this.resolve(relPath);
    await this.adopt(absPath);
    try {
      if (record.taken) {
        const when = new Date(record.taken);
        await utimes(absPath, when, when);
      }
      if (paired) record.pair = base.name;
      await this.writeSidecar(relPath, record);
      this.index.put(member.file.sha256, toPosix(relPath));
    } catch (error) {
      // Without its sidecar the file is not part of the library; the source still has it.
      await rm(absPath, { force: true });
      await rm(this.sidecarPath(relPath), { force: true });
      this.index.remove(toPosix(relPath));
      throw error;
    }
    for (const album of albums) {
      await this.linkIntoAlbum(album, relPath, member.file.sha256, sourceId);
    }
    return toPosix(relPath);
  }

  private async mergeDuplicate(
    relPath: string,
    member: ItemMember,
    sourceId: string,
    at: string,
    albums: AlbumRef[],
  ): Promise<PhotoRecord> {
    const record = await this.readSidecar(relPath);
    const hints = member.hints;
    let changed = false;
    const id = hints.sourceItemId;
    if (!record.provenance.some((p) => p.source === sourceId && p.id === id)) {
      record.provenance.push(id ? { source: sourceId, id, at } : { source: sourceId, at });
      changed = true;
    }
    for (const album of albums) {
      const path = albumPath(album);
      if (!record.albums.includes(path)) {
        record.albums.push(path);
        changed = true;
      }
    }
    const fill = <K extends "title" | "description" | "gps">(key: K, value: PhotoRecord[K]) => {
      if (record[key] === undefined && value !== undefined) {
        record[key] = value;
        changed = true;
      }
    };
    fill("title", hints.title);
    fill("description", hints.description);
    fill("gps", hints.gps);
    if (hints.favorite && record.rating === undefined) {
      record.rating = 5;
      changed = true;
    }
    for (const person of hints.people ?? []) {
      if (!record.subjects.includes(person)) {
        record.subjects.push(person);
        changed = true;
      }
    }
    if (hints.archived && !record.archived) {
      record.archived = true;
      changed = true;
    }
    if (changed) await this.writeSidecar(relPath, record);
    for (const album of albums) await this.linkIntoAlbum(album, relPath, record.sha256, sourceId);
    return record;
  }

  private async setPair(relPath: string, pair: string): Promise<void> {
    const record = await this.readSidecar(relPath);
    if (record.pair === pair) return;
    record.pair = pair;
    await this.writeSidecar(relPath, record);
  }

  /** Where a file's sidecar is: next to it, or (in a folder read in place) in sidecars/. */
  private sidecarPath(relPath: string): string {
    const posix = toPosix(relPath);
    if (inLinked(posix)) return join(this.root, ...`${posix}.xmp`.split("/"));
    if (inFolder(posix)) {
      return join(
        this.root,
        SIDECAR_DIR,
        ...`${posix.slice(FOLDER_TOP.length + 1)}.xmp`.split("/"),
      );
    }
    return join(this.root, `${relPath}.xmp`);
  }

  private async readSidecar(relPath: string): Promise<PhotoRecord> {
    return parseXmp(await readFile(this.sidecarPath(relPath), "utf8"));
  }

  private async writeSidecar(relPath: string, record: PhotoRecord): Promise<void> {
    const path = this.sidecarPath(relPath);
    if (inFolder(toPosix(relPath)) || inLinked(toPosix(relPath)))
      await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${randomUUID()}.tmp`;
    await writeFile(tmp, formatXmp(record));
    await rename(tmp, path);
    this.index.putItem(toPosix(relPath), record);
  }

  /**
   * Encrypts a plain photo of the library (with its pair) for the library's recipients: its
   * record goes along (albums renamed by `albums`, e.g. to an encrypted album's "#<id>"), and the
   * plain file, sidecar, album links, thumbnails and search vector go, so nothing plain of it is
   * left. Answers the new ids. The server has the photo plain already; it learns nothing new.
   */
  async encryptExisting(
    path: string,
    options: { albums?: Record<string, string>; by?: string } = {},
  ): Promise<string[]> {
    const item = this.index.item(path);
    if (!item) throw new Error("no such photo");
    const targets = [item, ...this.index.pairOf(item)];
    const pair = targets.length > 1 ? `pair-${randomUUID().slice(0, 8)}` : undefined;
    const ids: string[] = [];
    for (const target of targets) {
      const record = await this.readSidecar(target.path);
      if (!this.writable(target.path, record))
        throw new Error(
          "this folder may not be changed by Allod, so its photos can't be encrypted",
        );
      record.albums = record.albums.map((a) => options.albums?.[a] ?? a);
      if (pair) record.pair = pair;
      else delete record.pair;
      delete record.stack;
      const abs = this.resolve(target.path);
      const name = record.originalName || basename(target.path);
      const cached = (size: "s" | "l") =>
        join(
          this.root,
          CACHE_DIR,
          "thumbs",
          size,
          target.sha256.slice(0, 2),
          `${target.sha256}.webp`,
        );
      const thumb = async (size: "s" | "l") =>
        (await readFile(cached(size)).then(
          (b) => new Uint8Array(b),
          () => undefined,
        )) ?? (await this.thumbnails?.(abs, size, name).catch(() => undefined));
      const [s, l] = [await thumb("s"), await thumb("l")];
      // The file itself stays until the encrypted copy is whole: sealed from a second link.
      const staged = join(this.root, CACHE_DIR, "tmp", randomUUID());
      await link(abs, staged).catch(() => copyFile(abs, staged));
      const id = await this.encrypted.seal(
        staged,
        {
          kind: target.kind,
          area: target.area,
          name,
          type: mediaTypeOf(name),
          size: (await stat(abs)).size,
          record,
        },
        { ...(s ? { s } : {}), ...(l ? { l } : {}) },
      );
      ids.push(id);
      await this.delete(target.path, {
        ...(options.by ? { by: options.by } : {}),
        encrypted: true,
      });
      for (const size of ["s", "l"] as const) await rm(cached(size), { force: true });
      this.index.removeVectors(target.sha256);
    }
    return ids;
  }

  /** Gallery items, newest first. See PhotoIndex.items. */
  items(query: ItemQuery = {}): GalleryItem[] {
    // The timeline (and undated) leave out hidden tags; a tag's or an album's view shows all.
    const timeline =
      (query.area === "library" || query.area === "undated") &&
      query.album === undefined &&
      query.tag === undefined;
    return this.index.items(
      timeline && !query.hideTags ? { ...query, hideTags: this.hiddenTags } : query,
    );
  }

  item(path: string): GalleryItem | undefined {
    return this.index.item(path);
  }

  pairOf(item: GalleryItem): GalleryItem[] {
    return this.index.pairOf(item);
  }

  summary(): Omit<ReturnType<PhotoIndex["summary"]>, "albums"> & {
    albums: (ReturnType<PhotoIndex["summary"]>["albums"][number] & { title?: string })[];
    inPlace?: { folder: string; imports: string; write: boolean };
    hiddenTags: string[];
  } {
    const summary = this.index.summary(this.hiddenTags);
    const inPlace =
      this.config.inPlace && this.folder
        ? { ...this.config.inPlace, folder: this.folder }
        : undefined;
    return {
      ...summary,
      albums: summary.albums.map((a) => {
        const title = this.albumNames[a.name];
        return title ? { ...a, title } : a;
      }),
      ...(inPlace ? { inPlace } : {}),
      hiddenTags: this.hiddenTags,
    };
  }

  /** The full record of a file, from its sidecar. */
  async record(path: string): Promise<PhotoRecord> {
    return this.readSidecar(path);
  }

  /** The absolute path of a file in the library, refusing anything outside it. */
  resolve(path: string): string {
    const posix = toPosix(path);
    if (inLinked(posix)) {
      const [, source = "", ...rest] = posix.split("/");
      const base = this.linkedRoots.get(source);
      if (!base || !rest.length) throw new Error("no such file");
      const abs = join(base, ...rest);
      if (!isInside(base, abs) || path.includes("\0")) throw new Error("path outside the library");
      return abs;
    }
    const inside = this.folder && (posix === FOLDER_TOP || posix.startsWith(`${FOLDER_TOP}/`));
    const base = inside ? (this.folder as string) : this.root;
    const abs = inside ? join(base, posix.slice(FOLDER_TOP.length + 1)) : join(this.root, path);
    if (!isInside(base, abs) || path.includes("\0")) throw new Error("path outside the library");
    return abs;
  }

  /** False once a file system refused a hard link: albums then hold copies. */
  private hardLinks = true;

  /**
   * Puts a hard link to the library file into the album folder, under the file's name or, if a
   * different file has it, with _2, _3, … See "Albums" in spec/photos.md.
   */
  private async linkIntoAlbum(
    album: AlbumRef,
    relPath: string,
    sha256: string,
    sourceId: string,
  ): Promise<void> {
    // A folder read in place gets no album folders: its albums live in the sidecars.
    if (inFolder(toPosix(relPath)) || inLinked(toPosix(relPath))) return;
    const dir = join(this.root, ALBUMS_DIR, ...albumPath(album).split("/"));
    await mkdir(dir, { recursive: true });
    await this.writeAlbumFile(dir, album, sourceId);

    const source = join(this.root, relPath);
    const name = basename(relPath);
    const ext = normalizedExtension(name);
    for (let n = 1; ; n++) {
      const target = join(dir, n === 1 ? name : `${stem(name)}_${n}${ext ? `.${ext}` : ""}`);
      try {
        if (this.hardLinks) await link(source, target);
        else await copyFile(source, target, constants.COPYFILE_EXCL);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          const [a, b] = await Promise.all([stat(source), stat(target)]);
          if (a.ino === b.ino && a.dev === b.dev) return;
          if (a.size === b.size && (await hashFile(target)) === sha256) {
            // A copy (a sync tool broke the link): turn it back into a link.
            if (this.hardLinks) await replaceWithLink(source, target);
            return;
          }
          continue;
        }
        if (this.hardLinks && (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP")) {
          this.hardLinks = false;
          this.onWarning({
            message: "this file system has no hard links; albums hold copies instead",
            path: dir,
          });
          n--;
          continue;
        }
        throw error;
      }
    }
  }

  private async writeAlbumFile(dir: string, album: AlbumRef, sourceId: string): Promise<void> {
    const data: Record<string, unknown> = {};
    const folderName = albumPath(album).split("/").at(-1);
    if (album.title && album.title !== folderName) data.title = album.title;
    if (album.description) data.description = album.description;
    if (album.sourceId) data.sources = { [sourceId]: album.sourceId };
    await writeFile(join(dir, ALBUM_FILE), `${stringify(data)}\n`, { flag: "wx" }).catch(
      (error) => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      },
    );
  }

  /**
   * A photo dated by its file whose name says otherwise (see nameOverFileDate): the time in the
   * name, else undefined. For photos dated before Allod knew to check.
   */
  private nameDate(record: PhotoRecord): DateTime | undefined {
    if (record.dateSource !== "exif" && record.dateSource !== "quicktime") return undefined;
    if (!record.taken || record.role !== "original") return undefined;
    const taken = DateTime.fromISO(record.taken, { setZone: true });
    if (!taken.isValid) return undefined;
    return nameOverFileDate(taken, record.originalName, this.config.layout.defaultTimezone);
  }

  /**
   * Builds the index again from the sidecars in library/ and received/, then (unless asked not
   * to) looks for copies among the photos.
   */
  async rebuildIndex(options: { copies?: boolean } = {}): Promise<number> {
    let count = 0;
    // Photos whose date their name shows wrong: dated again once the index is whole.
    const misdated: string[] = [];
    await this.index.refill(async () => {
      const tops: [string, string][] = [
        [join(this.root, LIBRARY_DIR), join(this.root, LIBRARY_DIR)],
        [join(this.root, RECEIVED_DIR), join(this.root, RECEIVED_DIR)],
      ];
      // A folder read in place: its sidecars are in sidecars/, its files in the folder.
      if (this.folder) tops.push([join(this.root, SIDECAR_DIR), this.folder]);
      // Files another app keeps: sidecars in linked/<source>/, files where that app has them.
      for (const [source, base] of this.linkedRoots)
        tops.push([join(this.root, LINKED_TOP, source), base]);
      for (const [top, files] of tops) {
        const linked = [...this.linkedRoots].find(([, base]) => base === files)?.[0];
        // Read a few at a time: on spinning disks each read waits for the disk, not the CPU.
        const read = async (sidecar: string) => {
          const file = join(files, relative(top, sidecar)).slice(0, -".xmp".length);
          const [text, info] = await Promise.all([
            readFile(sidecar, "utf8").catch(() => undefined),
            stat(file).catch(() => undefined),
          ]);
          return { sidecar, file, text, isFile: !!info?.isFile() };
        };
        const take = async (got: Awaited<ReturnType<typeof read>>) => {
          const { sidecar, file, text, isFile } = got;
          let record: PhotoRecord;
          try {
            if (text === undefined) throw new Error("unreadable");
            record = parseXmp(text);
          } catch {
            this.onWarning({ message: "not an Allod sidecar, skipped", path: sidecar });
            return;
          }
          if (!isFile) {
            // In a folder read in place that is normal: the file was moved or is offline.
            if (files !== this.folder && !linked)
              this.onWarning({ message: "sidecar without its file, skipped", path: sidecar });
            return;
          }
          const relPath = linked
            ? `${LINKED_TOP}/${linked}/${toPosix(relative(files, file))}`
            : files === this.folder
              ? `${FOLDER_TOP}/${toPosix(relative(this.folder, file))}`
              : toPosix(relative(this.root, file));
          // A chat's copy of a picture the library has (read first): shown once, from there.
          if (linked && this.index.get(record.sha256) !== undefined) return;
          if (this.withMetaTags(relPath, record)) await this.writeSidecar(relPath, record);
          this.index.put(record.sha256, relPath);
          this.index.putItem(relPath, record);
          if (this.nameDate(record)) misdated.push(relPath);
          count++;
        };
        let batch: string[] = [];
        const flush = async () => {
          // Read together, taken in the order they were found.
          for (const got of await Promise.all(batch.map(read))) await take(got);
          batch = [];
        };
        for await (const sidecar of walk(top)) {
          if (!sidecar.endsWith(".xmp")) continue;
          batch.push(sidecar);
          if (batch.length >= 32) await flush();
        }
        await flush();
      }
    });
    await this.redateByName(misdated);
    if (options.copies !== false) await this.scanCopies();
    return count;
  }

  /** Gives photos (and their pairs) the time in their names; they move where it puts them. */
  private async redateByName(paths: string[]): Promise<void> {
    const done = new Set<string>();
    for (const path of paths) {
      const item = this.index.item(path);
      if (!item || done.has(item.path)) continue;
      const group = [item, ...this.index.pairOf(item)];
      for (const member of group) done.add(member.path);
      const taken = this.nameDate(await this.readSidecar(item.path));
      if (!taken) continue;
      try {
        await this.redate(group, taken, { source: "filename", confidence: "medium" });
      } catch (error) {
        this.onWarning({ message: `not dated again: ${(error as Error).message}`, path });
      }
    }
  }
}

/**
 * Search by text: below the floor a picture doesn't match; above the best match minus the
 * spread, it does. For CLIP ViT-B/32, what is in a picture scores 0.24 and up; a phrase about
 * something that isn't there stays below 0.235, whatever the picture.
 */
const SEARCH_FLOOR = 0.24;
const SEARCH_SPREAD = 0.06;

/** A black and white version may be this far from its colour one (filters change the tones). */
const TONED_PICTURE = 12;

export interface ScanSummary {
  /** Photos and videos in the folder. */
  files: number;
  added: number;
  /** Files whose content changed (edited in place). */
  changed: number;
  moved: number;
  /** Files no longer in the folder. */
  gone: number;
  /** Files the user deleted (hid) before. */
  hidden: number;
  /** Second copies of a file already there; shown once. */
  copies: number;
}

/** True if `abs` is `base` or below it. */
function isInside(base: string, abs: string): boolean {
  const rel = relative(base, abs);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** True for a file another app keeps, shown where it is. */
function inLinked(path: string): boolean {
  return path.startsWith(`${LINKED_TOP}/`);
}

/** True for a path in a folder read in place. */
function inFolder(path: string): boolean {
  return path === FOLDER_TOP || path.startsWith(`${FOLDER_TOP}/`);
}

/** The album a file in a folder read in place has by its folder. */
function albumOf(path: string): string | undefined {
  const dir = dirname(path.slice(FOLDER_TOP.length + 1));
  return folderAlbum(dir === "." ? "" : dir);
}

/**
 * What the user and the sources said about a file, onto a new record of it (moved or edited).
 * `oldAlbum` is the album its old folder gave it: that one is replaced by the new folder's; the
 * others came with imports (a Takeout's albums) and stay.
 */
function carryOver(from: PhotoRecord, to: PhotoRecord, oldAlbum: string | undefined): void {
  // Where it came from stays; the folder is added once.
  to.provenance = [
    ...from.provenance,
    ...to.provenance.filter((p) => !from.provenance.some((f) => f.source === p.source)),
  ];
  to.albums = [...new Set([...to.albums, ...from.albums.filter((a) => a !== oldAlbum)])];
  to.subjects = [...new Set([...from.subjects, ...to.subjects])];
  const rejected = new Set(from.tagsRejected ?? []);
  to.tags = [...new Set([...to.tags, ...from.tags])].filter((t) => !rejected.has(t));
  if (from.tagsRejected) to.tagsRejected = from.tagsRejected;
  if (from.notSame) to.notSame = from.notSame;
  if (from.stack) to.stack = from.stack;
  // The same content (moved): what a model saw in it still holds.
  if (from.sha256 === to.sha256 && from.tagScores) to.tagScores = from.tagScores;
  // How the user turned it holds for the same content, not for one edited since.
  if (from.sha256 === to.sha256 && from.rotation && !to.rotation) to.rotation = from.rotation;
  for (const key of ["title", "description", "rating", "gps", "archived", "hidden"] as const) {
    if (from[key] !== undefined && to[key] === undefined)
      (to as unknown as Record<string, unknown>)[key] = from[key];
  }
  if (from.dateConfidence === "user" && from.taken) {
    to.taken = from.taken;
    to.dateConfidence = "user";
    to.dateSource = "user";
  }
}

function result(status: "added" | "duplicate", path: string, record: PhotoRecord): IngestResult {
  return {
    status,
    path,
    origin: record.origin,
    dateConfidence: record.dateConfidence,
    role: record.role,
  };
}

/** One key per pair of files (by content), whichever order they come in. */
function questionKey(a: string, b: string): string {
  return [a.slice(0, 16), b.slice(0, 16)].sort().join("-");
}

function rank(confidence: string): number {
  return ["none", "low", "medium", "high", "user"].indexOf(confidence);
}

/** The capture time a file has in its sidecar, for the other members of its group. */
function timeOf(record: PhotoRecord): ResolvedTime | undefined {
  if (!record.taken || record.dateConfidence === "none") return undefined;
  const taken = DateTime.fromISO(record.taken, { setZone: true });
  if (!taken.isValid) return undefined;
  const time: ResolvedTime = {
    taken,
    confidence: record.dateConfidence === "user" ? "high" : record.dateConfidence,
  };
  if (record.dateSource) time.source = record.dateSource;
  return time;
}

/** True if a file name in a folder has this base: "x.jpg", "x_edited.jpg" for "x". */
function usesBase(fileName: string, base: string): boolean {
  return fileName.startsWith(`${base}.`) || fileName.startsWith(`${base}_edited.`);
}

function isUnder(relPath: string, base: Base): boolean {
  return dirname(relPath) === toPosix(base.dir) && usesBase(basename(relPath), base.name);
}

/** The base of an existing file, for pairing new members with it. */
function baseOf(relPath: string, role: Role): Base {
  const dir = dirname(relPath);
  let name = stem(basename(relPath));
  const suffix = ROLE_SUFFIX[role];
  if (suffix && name.endsWith(suffix)) name = name.slice(0, -suffix.length);
  return { dir, name };
}

function buildRecord(
  member: ItemMember,
  facts: FileFacts,
  time: ResolvedTime,
  origin: Origin,
  sourceId: string,
  at: string,
  albums: AlbumRef[],
): PhotoRecord {
  const hints = member.hints;
  const record: PhotoRecord = {
    sha256: member.file.sha256,
    originalName: hints.originalName,
    dateConfidence: time.confidence,
    origin,
    role: member.role,
    subjects: [...new Set(hints.people ?? [])],
    albums: albums.map(albumPath),
    tags: metaTags({
      ...(facts.device ? { device: facts.device } : {}),
      origin,
      kind: facts.kind,
    }),
    provenance: [
      hints.sourceItemId
        ? { source: sourceId, id: hints.sourceItemId, at }
        : { source: sourceId, at },
    ],
  };
  if (time.taken) record.taken = isoWithOffset(time.taken);
  if (time.source) record.dateSource = time.source;
  if (time.guess) record.dateGuess = isoWithOffset(time.guess);
  if (time.guessSource) record.dateGuessSource = time.guessSource;
  if (facts.device) record.device = facts.device;
  if (facts.phash) record.phash = facts.phash;
  if (facts.mono) record.mono = true;
  if (facts.width && facts.height) {
    record.width = facts.width;
    record.height = facts.height;
  }
  const title = hints.title ?? facts.title;
  if (title && title !== hints.originalName) record.title = title;
  const description = hints.description ?? facts.description;
  if (description) record.description = description;
  const gps = facts.gps ?? hints.gps;
  if (gps) record.gps = gps;
  if (hints.favorite) record.rating = 5;
  else if (facts.rating) record.rating = facts.rating;
  if (hints.archived) record.archived = true;
  return record;
}

function mergeAlbums(lists: AlbumRef[][]): AlbumRef[] {
  const byPath = new Map<string, AlbumRef>();
  for (const list of lists) {
    for (const album of list) {
      const path = albumPath(album);
      if (!byPath.has(path)) byPath.set(path, album);
    }
  }
  return [...byPath.values()];
}

/** The album's folder below albums/, made safe folder by folder. */
export function albumPath(album: AlbumRef): string {
  return album.path
    .split("/")
    .filter((s) => s.trim() !== "")
    .map((s) => safeSegment(s.trim()))
    .join("/");
}

function toPosix(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

/** Moves a file to `to` unless something is there already; false if it is. */
async function moveNew(from: string, to: string): Promise<boolean> {
  try {
    await link(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    // No hard links on this file system, or another disk: check, then rename or copy.
    if (await stat(to).catch(() => undefined)) return false;
    try {
      await rename(from, to);
    } catch (moveError) {
      if ((moveError as NodeJS.ErrnoException).code !== "EXDEV") throw moveError;
      await copyFile(from, to, constants.COPYFILE_EXCL);
      await unlink(from);
    }
    return true;
  }
  await unlink(from);
  return true;
}

/** Replaces `target` with a hard link to `source`, in one step. */
async function replaceWithLink(source: string, target: string): Promise<void> {
  const tmp = `${target}.${randomUUID()}.tmp`;
  await link(source, tmp);
  await rename(tmp, target);
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** What a disk says when a file on it can't be removed: read-only, or not ours to change. */
const UNWRITABLE = new Set(["EROFS", "EACCES", "EPERM"]);

/** How many groups of files a folder scan reads ahead of what it writes. */
const SCAN_AHEAD = 4;

/** A file of a folder scan, as read ahead: its hash and facts, unless known unchanged. */
type Prepared = {
  relPath: string;
  abs: string;
  sidecar?: import("node:fs").Stats | undefined;
  unchanged?: boolean;
  sha256?: string;
  facts?: FileFacts | undefined;
};

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  // In large reads: a disk read for several files at once seeks less between them.
  await pipeline(createReadStream(path, { highWaterMark: 1 << 20 }), hash);
  return hash.digest("hex");
}

async function* walk(dir: string): AsyncGenerator<string> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

/** True if none of the members' content is in the library yet. */
async function everyNew(
  members: ItemMember[],
  ownPath: (sha256: string) => Promise<string | undefined>,
): Promise<boolean> {
  for (const m of members) if ((await ownPath(m.file.sha256)) !== undefined) return false;
  return true;
}

/**
 * JPEG segments with details about the picture, not the picture: APP0–APP15 (EXIF, XMP, ICC, a
 * Photoshop block…) and comments. APP14 (Adobe) says how the colours are coded: it counts, but
 * wherever it stands.
 */
const isDetailsSegment = (marker: number) =>
  (marker >= 0xe0 && marker <= 0xef && marker !== 0xee) || marker === 0xfe;

/**
 * A JPEG's picture without its details: its tables, frame and scan, in their order, and its Adobe
 * block wherever it stood. The same for two files whose details were rewritten or moved around
 * (Google Photos does), different for any change to the picture.
 */
export async function pictureHash(path: string): Promise<string | undefined> {
  if (!/\.jpe?g$/i.test(path)) return undefined;
  const bytes = await readFile(path).catch(() => undefined);
  if (!bytes || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  const picture = createHash("sha256");
  const adobe: Buffer[] = [];
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return undefined;
    const marker = bytes[i + 1] as number;
    if (marker === 0xff) {
      i++;
      continue;
    }
    // The scan: everything from here on is the picture.
    if (marker === 0xda) {
      picture.update(bytes.subarray(i));
      for (const a of adobe) picture.update(a);
      return picture.digest("hex");
    }
    const end = i + 2 + bytes.readUInt16BE(i + 2);
    const segment = bytes.subarray(i, end);
    if (marker === 0xee) adobe.push(segment);
    else if (!isDetailsSegment(marker)) picture.update(segment);
    i = end;
  }
  return undefined;
}

/** Two JPEGs with the very same picture, whatever their details say. */
async function samePicture(a: string, b: string): Promise<boolean> {
  const ha = await pictureHash(a);
  return ha !== undefined && ha === (await pictureHash(b));
}
