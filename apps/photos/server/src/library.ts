// A Photos library on disk: intake, naming, sidecars, albums. See spec/photos.md.

import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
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
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Readable } from "node:stream";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DateTime } from "luxon";
import { stringify } from "smol-toml";
import { type LibraryConfig, loadOrCreateConfig } from "./config.ts";
import { isoWithOffset, type ResolvedTime, resolveCaptureTime } from "./dates.ts";
import {
  type DuplicateQuestion,
  type GalleryItem,
  type ItemQuery,
  PhotoIndex,
} from "./index-db.ts";
import { type FileFacts, isVideoName, MetadataReader } from "./metadata.ts";
import { classifyOrigin } from "./origin.ts";
import { better, type Copy, hamming, SAME_PICTURE, sameShape } from "./similar.ts";
import { metaTags, SURE } from "./tags.ts";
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
  /** The hash of the better copy that took this one's place. */
  supersededBy?: string;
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
    if (index.isEmpty()) await library.rebuildIndex();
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
  async delete(
    path: string,
    options: { withPair?: boolean; by?: string; supersededBy?: string } = {},
  ): Promise<string[]> {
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
      // Album links: files in its album folders with the same inode, or copies of it (on file
      // systems without hard links).
      const info = await stat(abs).catch(() => undefined);
      if (info) {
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
        path: target.path,
        deletedAt: isoWithOffset(DateTime.now()),
      };
      if (record?.originalName) entry.originalName = record.originalName;
      if (options.by) entry.by = options.by;
      if (options.supersededBy) entry.supersededBy = options.supersededBy;
      await appendFile(join(this.root, DELETED_FILE), `${JSON.stringify(entry)}\n`);
      this.deleted.add(target.sha256);
      await rm(abs, { force: true });
      await rm(`${abs}.xmp`, { force: true });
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

  /** Two single photos that look like the same picture, unless the user said they aren't. */
  private looksSame(a: GalleryItem, b: GalleryItem, notSame: string[]): boolean {
    if (a.path === b.path || a.pair || b.pair || !a.phash || !b.phash) return false;
    // All zeros: an unreadable file, or a picture with no detail (all one colour).
    if (/^0+$/.test(a.phash) || /^0+$/.test(b.phash)) return false;
    if (notSame.includes(b.sha256)) return false;
    return hamming(a.phash, b.phash) <= SAME_PICTURE;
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
      .filter((o) => this.looksSame(item, o, record.notSame ?? []))
      .sort(
        (x, y) =>
          hamming(item.phash as string, x.phash as string) -
          hamming(item.phash as string, y.phash as string),
      );
    const other = others[0];
    if (!other) return undefined;
    const mine = await this.copyOf(item, record);
    const theirs = await this.copyOf(other);
    if (!sameShape(mine, theirs)) return undefined;
    const choice = better(mine, theirs);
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
    this.index.putQuestion({
      key: questionKey(other.sha256, item.sha256),
      a: other.path,
      b: path,
      suggest: "unsure",
    });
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
    if (rank(loser.dateConfidence) > rank(keeper.dateConfidence) && loser.taken) {
      keeper.taken = loser.taken;
      keeper.dateConfidence = loser.dateConfidence;
      if (loser.dateSource) keeper.dateSource = loser.dateSource;
    }
    await this.writeSidecar(keeperPath, keeper);
    await this.delete(loserPath, { supersededBy: keeper.sha256, ...(by ? { by } : {}) });
  }

  /** Questions for the user: possible copies, and tags a model wasn't sure of. */
  questions(): { duplicates: DuplicateQuestion[]; tags: GalleryItem[] } {
    return { duplicates: this.index.questions(), tags: this.index.tagQuestions() };
  }

  /** The user's answer to "the same picture?": keep a, keep b, or both are different pictures. */
  async answerDuplicate(key: string, answer: "a" | "b" | "both", by?: string): Promise<void> {
    const q = this.index.questions().find((x) => x.key === key);
    if (!q) throw new Error("no such question");
    if (answer === "a") await this.supersede(q.b, q.a, by);
    else if (answer === "b") await this.supersede(q.a, q.b, by);
    else {
      const a = await this.readSidecar(q.a);
      const b = await this.readSidecar(q.b);
      a.notSame = [...new Set([...(a.notSame ?? []), b.sha256])];
      b.notSame = [...new Set([...(b.notSame ?? []), a.sha256])];
      await this.writeSidecar(q.a, a);
      await this.writeSidecar(q.b, b);
      this.index.dropQuestions(q.a);
      this.index.dropQuestions(q.b);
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

  /** Photos a model hasn't looked at yet, or without a fingerprint. */
  unscored(limit = 500): GalleryItem[] {
    return this.index.unscored(limit);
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
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j] as GalleryItem;
        if (b.sortMs - a.sortMs > PhotoLibrary.COPY_WINDOW_MS) break;
        const record = await this.readSidecar(a.path).catch(() => undefined);
        if (!record || !this.looksSame(a, b, record.notSame ?? [])) continue;
        const ca = await this.copyOf(a, record);
        const cb = await this.copyOf(b);
        if (!sameShape(ca, cb)) continue;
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
    // Pairs know each other by their shared base name.
    const paired = kept.length > 1;

    // 1. The primary member decides the name, the origin and the destination of the group.
    let base: Base;
    let origin: Origin;
    let groupTime: ResolvedTime | undefined;
    const existingPath = this.index.get(primary.file.sha256);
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
      const top = destination === "library" ? LIBRARY_DIR : join(RECEIVED_DIR, origin);
      base = this.reserveBase(top, this.relativeBase(primary, groupTime, facts, sourceId));
      const record = buildRecord(primary, facts, groupTime, origin, sourceId, at, albums);
      const path = await this.place(primary, base, record, albums, sourceId, true, paired);
      const copy = paired ? undefined : await this.compareCopies(path, record);
      results.push(copy ?? result("added", path, record));
    }

    // 2. The other members take the primary's base name.
    for (const member of rest) {
      const existing = this.index.get(member.file.sha256);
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
    await mkdir(join(this.root, base.dir), { recursive: true });
    let name = `${first}${suffix}`;
    for (let n = 2; ; n++) {
      if (await moveNew(member.file.path, join(this.root, base.dir, fileName(name)))) break;
      if (primary) base.name = `${first}_${n}`;
      name = primary ? `${base.name}${suffix}` : `${first}${suffix}_${n}`;
    }
    const relPath = join(base.dir, fileName(name));
    const absPath = join(this.root, relPath);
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
      await rm(`${absPath}.xmp`, { force: true });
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
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || path.includes("\0")) {
      throw new Error("path outside the library");
    }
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

  /** Builds the index again from the sidecars in library/ and received/. */
  async rebuildIndex(): Promise<number> {
    let count = 0;
    await this.index.refill(async () => {
      for (const top of [LIBRARY_DIR, RECEIVED_DIR]) {
        for await (const sidecar of walk(join(this.root, top))) {
          if (!sidecar.endsWith(".xmp")) continue;
          const file = sidecar.slice(0, -".xmp".length);
          let record: PhotoRecord;
          try {
            record = parseXmp(await readFile(sidecar, "utf8"));
          } catch {
            this.onWarning({ message: "not an Allod sidecar, skipped", path: sidecar });
            continue;
          }
          if (!(await stat(file).catch(() => undefined))?.isFile()) {
            this.onWarning({ message: "sidecar without its file, skipped", path: sidecar });
            continue;
          }
          const relPath = toPosix(relative(this.root, file));
          if (this.withMetaTags(relPath, record)) await this.writeSidecar(relPath, record);
          this.index.put(record.sha256, relPath);
          this.index.putItem(relPath, record);
          count++;
        }
      }
    });
    await this.scanCopies();
    return count;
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
    // No hard links on this file system: check, then rename.
    if (await stat(to).catch(() => undefined)) return false;
    await rename(from, to);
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
