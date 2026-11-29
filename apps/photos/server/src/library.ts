// A Photos library on disk: intake, naming, sidecars, albums. See spec/photos.md.

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  appendFile,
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
import { basename, dirname, join, relative, sep } from "node:path";
import type { Readable } from "node:stream";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DateTime } from "luxon";
import { stringify } from "smol-toml";
import { type LibraryConfig, loadOrCreateConfig } from "./config.ts";
import { isoWithOffset, type ResolvedTime, resolveCaptureTime } from "./dates.ts";
import { type GalleryItem, type ItemQuery, PhotoIndex } from "./index-db.ts";
import { type FileFacts, MetadataReader } from "./metadata.ts";
import { classifyOrigin } from "./origin.ts";
import { normalizedExtension, renderTemplate, safeSegment, stem, usesTaken } from "./template.ts";
import type {
  AlbumRef,
  IngestResult,
  ItemGroup,
  ItemMember,
  Origin,
  PhotoRecord,
  Role,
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

export interface DeletedEntry {
  sha256: string;
  originalName?: string;
  path: string;
  deletedAt: string;
  by?: string;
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
}

/** Where a group's files go: a folder relative to the root and a base name without extension. */
interface Base {
  dir: string;
  name: string;
}

export class PhotoLibrary {
  readonly root: string;
  readonly config: LibraryConfig;
  private readonly index: PhotoIndex;
  private readonly metadata: MetadataReader;
  private readonly onWarning: (warning: LibraryWarning) => void;

  private constructor(
    root: string,
    config: LibraryConfig,
    index: PhotoIndex,
    metadata: MetadataReader,
    onWarning: (warning: LibraryWarning) => void,
  ) {
    this.root = root;
    this.config = config;
    this.index = index;
    this.metadata = metadata;
    this.onWarning = onWarning;
  }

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
    if (index.isEmpty() || index.itemsMissing()) await library.rebuildIndex();
    await library.loadDeleted();
    return library;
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

  /**
   * Deletes a file for good: the file, its sidecar and its album links go; its fingerprint
   * stays in deleted.jsonl so that no later import brings it back. With `withPair`, the other
   * files of its pair (Live Photo video, RAW, edit) go too. Returns the deleted paths.
   */
  async delete(path: string, options: { withPair?: boolean; by?: string } = {}): Promise<string[]> {
    const item = this.index.item(path);
    if (!item) throw new Error("no such file");
    const targets = [item, ...(options.withPair ? this.index.pairOf(item) : [])];
    const done: string[] = [];
    for (const target of targets) {
      const abs = this.resolve(target.path);
      let record: PhotoRecord | undefined;
      try {
        record = await this.readSidecar(target.path);
      } catch {}
      // Album links: every file in the album folders with the same inode.
      const info = await stat(abs).catch(() => undefined);
      if (info) {
        for (const album of record?.albums ?? []) {
          const dir = join(this.root, ALBUMS_DIR, ...album.split("/"));
          for (const name of await this.listDir(relative(this.root, dir))) {
            const link = join(dir, name);
            const other = await stat(link).catch(() => undefined);
            if (other && other.ino === info.ino && other.dev === info.dev) await unlink(link);
          }
        }
      }
      const entry: DeletedEntry = {
        sha256: target.sha256,
        path: target.path,
        deletedAt: isoWithOffset(DateTime.now()),
      };
      if (record?.originalName) entry.originalName = record.originalName;
      if (options.by) entry.by = options.by;
      await appendFile(join(this.root, DELETED_FILE), `${JSON.stringify(entry)}\n`);
      this.deleted.add(target.sha256);
      await rm(abs, { force: true });
      await rm(`${abs}.xmp`, { force: true });
      this.index.remove(target.path);
      done.push(target.path);
    }
    return done;
  }

  /** How many files the library holds, by area (library, undated, received). */
  stats(): { files: number; areas: Record<string, number> } {
    return { files: this.index.count(), areas: this.index.countByArea() };
  }

  async close(): Promise<void> {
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

  /** True if a file with this hash is already in the library. */
  has(sha256: string): boolean {
    return this.index.get(sha256) !== undefined;
  }

  /** Takes a group of staged files into the library, by the intake steps of spec/sources.md. */
  async ingest(group: ItemGroup, sourceId: string): Promise<IngestResult[]> {
    const [primary, ...rest] = group.members;
    if (!primary) return [];
    const at = isoWithOffset(DateTime.now());
    const albums = mergeAlbums(group.members.map((m) => m.hints.albums ?? []));
    const results: IngestResult[] = [];

    // 0. Content the user deleted stays out, whichever backup it comes from.
    const kept: ItemMember[] = [];
    for (const member of group.members) {
      if (this.deleted.has(member.file.sha256)) {
        await this.discard(member.file);
        results.push({
          status: "deleted",
          origin: "unknown",
          dateConfidence: "none",
          role: member.role,
        });
      } else {
        kept.push(member);
      }
    }
    if (kept.length < group.members.length) {
      if (kept.length === 0) return results;
      return [...results, ...(await this.ingest({ members: kept }, sourceId))];
    }

    // 1. The primary member decides the name, the origin and the destination of the group.
    let base: Base;
    let origin: Origin;
    let groupTime: ResolvedTime | undefined;
    const existingPath = this.index.get(primary.file.sha256);
    if (existingPath !== undefined) {
      const record = await this.mergeDuplicate(existingPath, primary, sourceId, at, albums);
      await this.discard(primary.file);
      base = baseOf(existingPath, primary.role);
      origin = record.origin;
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
        for (const member of group.members) {
          await this.discard(member.file);
          results.push({
            status: "skipped",
            origin,
            dateConfidence: groupTime.confidence,
            role: member.role,
          });
        }
        return results;
      }
      const top = destination === "library" ? LIBRARY_DIR : join(RECEIVED_DIR, origin);
      base = await this.reserveBase(top, this.relativeBase(primary, groupTime, facts));
      const path = await this.place(primary, base, facts, groupTime, origin, sourceId, at, albums);
      results.push(
        result("added", path, { origin, dateConfidence: groupTime.confidence }, primary.role),
      );
    }

    // 2. The other members take the primary's base name.
    for (const member of rest) {
      const existing = this.index.get(member.file.sha256);
      if (existing !== undefined) {
        const record = await this.mergeDuplicate(existing, member, sourceId, at, albums);
        await this.discard(member.file);
        results.push(result("duplicate", existing, record));
        continue;
      }
      const facts = await this.metadata.read(member.file.path, member.hints.originalName);
      let time = this.resolveTime(member, facts);
      if (groupTime && rank(groupTime.confidence) > rank(time.confidence)) time = groupTime;
      const path = await this.place(member, base, facts, time, origin, sourceId, at, albums);
      results.push(result("added", path, { origin, dateConfidence: time.confidence }, member.role));
    }

    // 3. Pairs know each other by their shared base name.
    if (group.members.length > 1) {
      for (const r of results) if (r.path) await this.setPair(r.path, base.name);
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
  private relativeBase(member: ItemMember, time: ResolvedTime, facts: FileFacts): string {
    const template = this.config.layout.library;
    if (!time.taken && usesTaken(template)) {
      return `${UNDATED_DIR}/${safeSegment(stem(member.hints.originalName))}`;
    }
    const values: Parameters<typeof renderTemplate>[1] = {
      original: stem(member.hints.originalName),
      sha256: member.file.sha256,
      kind: facts.kind,
    };
    if (time.taken) values.taken = time.taken;
    if (facts.device) values.device = facts.device;
    return renderTemplate(template, values);
  }

  /** Finds a base name no other group uses: the first one keeps it, later ones get _2, _3, … */
  private async reserveBase(top: string, relativeBase: string): Promise<Base> {
    const full = join(top, relativeBase);
    const dir = dirname(full);
    const name = basename(full);
    const entries = await this.listDir(dir);
    const taken = (candidate: string) =>
      entries.some((e) => e.startsWith(`${candidate}.`) || e.startsWith(`${candidate}_edited.`));
    let candidate = name;
    for (let n = 2; taken(candidate); n++) candidate = `${name}_${n}`;
    return { dir, name: candidate };
  }

  private async listDir(dir: string): Promise<string[]> {
    try {
      return await readdir(join(this.root, dir));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  /** Moves a staged file into place, writes its sidecar, indexes it and links it into albums. */
  private async place(
    member: ItemMember,
    base: Base,
    facts: FileFacts,
    time: ResolvedTime,
    origin: Origin,
    sourceId: string,
    at: string,
    albums: AlbumRef[],
  ): Promise<string> {
    const ext = normalizedExtension(member.hints.originalName);
    const entries = await this.listDir(base.dir);
    let name = `${base.name}${ROLE_SUFFIX[member.role]}`;
    const fileName = (n: string) => (ext ? `${n}.${ext}` : n);
    for (let n = 2; entries.includes(fileName(name)); n++) {
      name = `${base.name}${ROLE_SUFFIX[member.role]}_${n}`;
    }
    const relPath = join(base.dir, fileName(name));
    const absPath = join(this.root, relPath);

    await mkdir(dirname(absPath), { recursive: true });
    await rename(member.file.path, absPath);
    if (time.taken) {
      const when = time.taken.toJSDate();
      await utimes(absPath, when, when);
    }

    const record = buildRecord(member, facts, time, origin, sourceId, at);
    record.albums = albums.map((a) => albumPath(a));
    await this.writeSidecar(relPath, record);
    this.index.put(member.file.sha256, toPosix(relPath));
    for (const album of albums) await this.linkIntoAlbum(album, relPath, sourceId);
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
    if (changed) await this.writeSidecar(relPath, record);
    for (const album of albums) await this.linkIntoAlbum(album, relPath, sourceId);
    return record;
  }

  private async setPair(relPath: string, pair: string): Promise<void> {
    const record = await this.readSidecar(relPath);
    if (record.pair === pair) return;
    record.pair = pair;
    await this.writeSidecar(relPath, record);
  }

  private async readSidecar(relPath: string): Promise<PhotoRecord> {
    return parseXmp(await readFile(join(this.root, `${relPath}.xmp`), "utf8"));
  }

  private async writeSidecar(relPath: string, record: PhotoRecord): Promise<void> {
    const path = join(this.root, `${relPath}.xmp`);
    const tmp = `${path}.${randomUUID()}.tmp`;
    await writeFile(tmp, formatXmp(record));
    await rename(tmp, path);
    this.index.putItem(toPosix(relPath), record);
  }

  /** Gallery items, newest first. See PhotoIndex.items. */
  items(query: ItemQuery = {}): GalleryItem[] {
    return this.index.items(query);
  }

  item(path: string): GalleryItem | undefined {
    return this.index.item(path);
  }

  pairOf(item: GalleryItem): GalleryItem[] {
    return this.index.pairOf(item);
  }

  summary(): ReturnType<PhotoIndex["summary"]> {
    return this.index.summary();
  }

  /** The full record of a file, from its sidecar. */
  async record(path: string): Promise<PhotoRecord> {
    return this.readSidecar(path);
  }

  /** The absolute path of a file in the library, refusing anything outside it. */
  resolve(path: string): string {
    const abs = join(this.root, path);
    const rel = relative(this.root, abs);
    if (rel.startsWith("..") || rel.startsWith(sep) || path.includes("\0")) {
      throw new Error("path outside the library");
    }
    return abs;
  }

  /** Puts a hard link to the library file into the album folder. See "Albums" in spec/photos.md. */
  private async linkIntoAlbum(album: AlbumRef, relPath: string, sourceId: string): Promise<void> {
    const dir = join(this.root, ALBUMS_DIR, ...albumPath(album).split("/"));
    await mkdir(dir, { recursive: true });
    await this.writeAlbumFile(dir, album, sourceId);

    const source = join(this.root, relPath);
    const name = basename(relPath);
    const ext = normalizedExtension(name);
    for (let n = 1; ; n++) {
      const target = join(dir, n === 1 ? name : `${stem(name)}_${n}${ext ? `.${ext}` : ""}`);
      try {
        await link(source, target);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          if (await sameFile(source, target)) return;
          if ((await hashFile(target)) === (await hashFile(source))) {
            // A copy (a sync tool broke the link): turn it back into a link.
            await unlink(target);
            await link(source, target);
            return;
          }
          continue;
        }
        if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP") {
          this.onWarning({
            message: "this file system has no hard links; albums hold copies instead",
            path: dir,
          });
          await copyFile(source, target);
          return;
        }
        throw error;
      }
    }
  }

  private async writeAlbumFile(dir: string, album: AlbumRef, sourceId: string): Promise<void> {
    const path = join(dir, ALBUM_FILE);
    try {
      await stat(path);
      return;
    } catch {}
    const data: Record<string, unknown> = {};
    const folderName = albumPath(album).split("/").at(-1);
    if (album.title && album.title !== folderName) data.title = album.title;
    if (album.description) data.description = album.description;
    if (album.sourceId) data.sources = { [sourceId]: album.sourceId };
    await writeFile(path, `${stringify(data)}\n`, { flag: "wx" }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
  }

  /** Builds the index again from the sidecars in library/ and received/. */
  async rebuildIndex(): Promise<number> {
    let count = 0;
    for (const top of [LIBRARY_DIR, RECEIVED_DIR]) {
      for await (const sidecar of walk(join(this.root, top))) {
        if (!sidecar.endsWith(".xmp")) continue;
        try {
          const record = parseXmp(await readFile(sidecar, "utf8"));
          const relPath = relative(this.root, sidecar.slice(0, -".xmp".length));
          this.index.put(record.sha256, toPosix(relPath));
          this.index.putItem(toPosix(relPath), record);
          count++;
        } catch {
          this.onWarning({ message: "not an Allod sidecar, skipped", path: sidecar });
        }
      }
    }
    return count;
  }
}

function result(
  status: "added" | "duplicate",
  path: string,
  record: Pick<PhotoRecord, "origin" | "dateConfidence"> & { role?: Role },
  role?: Role,
): IngestResult {
  return {
    status,
    path,
    origin: record.origin,
    dateConfidence: record.dateConfidence,
    role: role ?? record.role ?? "original",
  };
}

function rank(confidence: string): number {
  return ["none", "low", "medium", "high", "user"].indexOf(confidence);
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
): PhotoRecord {
  const hints = member.hints;
  const record: PhotoRecord = {
    sha256: member.file.sha256,
    originalName: hints.originalName,
    dateConfidence: time.confidence,
    origin,
    role: member.role,
    subjects: [...new Set(hints.people ?? [])],
    albums: [],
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

async function sameFile(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([stat(a), stat(b)]);
  return sa.ino === sb.ino && sa.dev === sb.dev;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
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
