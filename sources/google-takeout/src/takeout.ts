// The google-takeout source: imports a Google Photos Takeout into a Photos library.
// See "google-takeout" in spec/sources.md.
//
// Two passes over the parts: the first reads every JSON sidecar and lists the media files (a
// folder can be split over several parts), the second streams the media into the library.

import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { type ArchiveEntry, type ArchivePart, inTakeoutDrive, openPart } from "@allod/archive";
import {
  type AlbumRef,
  type IngestResult,
  type ItemHints,
  type ItemMember,
  isMediaName,
  isRawName,
  isVideoName,
  type PhotoLibrary,
  type Role,
  type SourceTime,
  type StagedFile,
} from "@allod/photos-server";
import { matchSidecars, parseMediaName } from "./matching.ts";

export const SOURCE_TYPE = "google-takeout";

export interface TakeoutOptions {
  /** Id of the source in allod.toml and in provenance. */
  sourceId?: string;
  /** Folder below albums/ for the Takeout's albums, for example "Google". */
  albumPrefix?: string;
  onProgress?: (event: ProgressEvent) => void;
}

export type ProgressEvent =
  | { phase: "scan"; part: string; partIndex: number; parts: number; files: number }
  | { phase: "plan"; mediaFiles: number; groups: number; albums: number; alreadyDone: number }
  | {
      phase: "import";
      part: string;
      done: number;
      total: number;
      results: IngestResult[];
      path: string;
    }
  | { phase: "error"; path: string; message: string };

export interface TakeoutSummary {
  parts: number;
  mediaFiles: number;
  added: number;
  duplicates: number;
  skipped: number;
  /** Deleted in the library before; their fingerprints keep them out. */
  deleted: number;
  /** Better copies that took the place of a worse one in the library. */
  replaced: number;
  /** Worse copies of photos the library has better; their details went to the better one. */
  worse: number;
  trashed: number;
  alreadyDone: number;
  undated: number;
  received: number;
  albums: string[];
  /** Media files for which no sidecar was found (imported anyway, with less metadata). */
  withoutSidecar: number;
  errors: { path: string; message: string }[];
}

/** The parts of a Takeout JSON sidecar we use. */
interface MediaJson {
  title?: string;
  description?: string;
  photoTakenTime?: { timestamp?: string };
  creationTime?: { timestamp?: string };
  geoData?: { latitude?: number; longitude?: number; altitude?: number };
  people?: { name?: string }[];
  url?: string;
  favorited?: boolean;
  archived?: boolean;
  trashed?: boolean;
  googlePhotosOrigin?: {
    mobileUpload?: { deviceFolder?: { localFolderName?: string } };
  };
}

interface AlbumJson {
  title?: string;
  description?: string;
}

interface MediaFile {
  part: number;
  path: string;
  name: string;
  size: number;
}

interface Folder {
  path: string;
  name: string;
  media: MediaFile[];
  json: Map<string, unknown>;
  /** Holds a vCard: its pictures are contacts' photos (Takeout/Contacts), not Photos. */
  contacts?: boolean;
}

interface PlannedMember {
  /** Path and size: how done.txt knows the file. */
  key: string;
  path: string;
  role: Role;
  hints: ItemHints;
}

interface PlannedGroup {
  members: PlannedMember[];
}

/**
 * Year folders ("Photos from 2019", "Fotos von 2019", "Photos de 2019") are not albums. An
 * album can have the same shape ("Italy 2024"); albums have a metadata.json with a title.
 */
const YEAR_FOLDER = /^\p{L}[\p{L} ]*\s(19|20)\d{2}$/u;

function albumMeta(folder: Folder): AlbumJson | undefined {
  return [...folder.json.values()].find(isAlbumJson);
}

function isYearFolder(folder: Folder): boolean {
  return YEAR_FOLDER.test(folder.name) && albumMeta(folder) === undefined;
}
const TRASH_FOLDER = /^(trash|bin|papierkorb|corbeille|papelera|cestino|prullenbak|kosz)$/i;
const ARCHIVE_FOLDER = /^(archive|archiv|archives|archivo|archivio|archief)$/i;
const IGNORED_FOLDER = /^(failed videos|fehlgeschlagene videos)$/i;

/** More files than this with the same time to the minute, and the time is not a capture time. */
export const CLUSTER_SIZE = 25;
/** A taken time this close to the upload time is the upload time. */
const UPLOAD_WINDOW_MS = 60_000;

const MAX_JSON_BYTES = 4 * 1024 * 1024;

function folderOf(path: string): { folder: string; name: string } {
  const slash = path.lastIndexOf("/");
  return slash < 0
    ? { folder: "", name: path }
    : { folder: path.slice(0, slash), name: path.slice(slash + 1) };
}

async function readAll(stream: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += (chunk as Buffer).length;
    if (size > limit) {
      stream.destroy();
      throw new Error("JSON file too large");
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMediaJson(value: unknown): value is MediaJson {
  return isRecord(value) && ("photoTakenTime" in value || "creationTime" in value);
}

function isAlbumJson(value: unknown): value is AlbumJson {
  return isRecord(value) && typeof value.title === "string" && !isMediaJson(value);
}

/** Only the fields we use: a big Takeout has a sidecar for each of its many thousand files. */
const JSON_FIELDS = [
  "title",
  "description",
  "photoTakenTime",
  "creationTime",
  "geoData",
  "people",
  "url",
  "favorited",
  "archived",
  "trashed",
  "googlePhotosOrigin",
];

function slim(json: unknown): unknown {
  if (!isRecord(json)) return json;
  return Object.fromEntries(JSON_FIELDS.filter((k) => k in json).map((k) => [k, json[k]]));
}

function seconds(value: { timestamp?: string } | undefined): number | undefined {
  const n = Number(value?.timestamp);
  return Number.isFinite(n) && n > 0 ? n * 1000 : undefined;
}

function minuteKey(ms: number): number {
  return Math.floor(ms / 60_000);
}

/** Reads the parts and works out which files belong together and what Google knows of them. */
async function scan(parts: ArchivePart[], options: TakeoutOptions) {
  const folders = new Map<string, Folder>();
  const folderFor = (path: string): Folder => {
    let folder = folders.get(path);
    if (!folder) {
      folder = { path, name: path.split("/").at(-1) ?? "", media: [], json: new Map() };
      folders.set(path, folder);
    }
    return folder;
  };

  for (const [index, part] of parts.entries()) {
    let files = 0;
    await part.forEach(async (entry: ArchiveEntry, open) => {
      files++;
      // A part may hold other things of the Takeout too: Drive's files go into Files.
      if (inTakeoutDrive(entry.path)) return;
      const { folder, name } = folderOf(entry.path);
      if (name.toLowerCase().endsWith(".vcf")) folderFor(folder).contacts = true;
      else if (name.toLowerCase().endsWith(".json")) {
        try {
          const json: unknown = JSON.parse(
            (await readAll(open(), MAX_JSON_BYTES)).toString("utf8"),
          );
          folderFor(folder).json.set(name, slim(json));
        } catch (error) {
          options.onProgress?.({
            phase: "error",
            path: `${part.name}:${entry.path}`,
            message: `unreadable JSON: ${(error as Error).message}`,
          });
        }
      } else if (isMediaName(name)) {
        folderFor(folder).media.push({ part: index, path: entry.path, name, size: entry.size });
      }
      if (files % 500 === 0) {
        options.onProgress?.({
          phase: "scan",
          part: part.name,
          partIndex: index,
          parts: parts.length,
          files,
        });
      }
    });
    options.onProgress?.({
      phase: "scan",
      part: part.name,
      partIndex: index,
      parts: parts.length,
      files,
    });
  }
  return folders;
}

function plan(folders: Map<string, Folder>, options: TakeoutOptions) {
  const groups: PlannedGroup[] = [];
  const memberOf = new Map<string, { group: PlannedGroup; member: PlannedMember }>();
  const albums = new Set<string>();
  let trashed = 0;
  let withoutSidecar = 0;

  // Times Google gives to many files at once are not capture times (a batch upload or copy).
  const perMinute = new Map<number, number>();
  for (const folder of folders.values()) {
    if (isYearFolder(folder)) {
      for (const json of folder.json.values()) {
        const taken = isMediaJson(json) ? seconds(json.photoTakenTime) : undefined;
        if (taken !== undefined)
          perMinute.set(minuteKey(taken), (perMinute.get(minuteKey(taken)) ?? 0) + 1);
      }
    }
  }
  const crowded = (ms: number) => (perMinute.get(minuteKey(ms)) ?? 0) > CLUSTER_SIZE;

  for (const folder of folders.values()) {
    if (folder.media.length === 0 || folder.contacts || IGNORED_FOLDER.test(folder.name)) continue;
    const isTrash = TRASH_FOLDER.test(folder.name);
    const isArchive = ARCHIVE_FOLDER.test(folder.name);
    let album: AlbumRef | undefined;
    if (!isTrash && !isArchive && !isYearFolder(folder) && folder.path !== "") {
      const meta = albumMeta(folder);
      const title = meta?.title?.trim() || folder.name;
      const prefix = options.albumPrefix ? `${options.albumPrefix.replace(/\/+$/, "")}/` : "";
      album = { path: `${prefix}${title.replaceAll("/", "_")}`, title };
      if (meta?.description) album.description = meta.description;
      albums.add(album.path);
    }

    const titles = new Map<string, string>();
    for (const [name, json] of folder.json) {
      if (isMediaJson(json) && json.title) titles.set(name, json.title);
    }
    const sidecars = matchSidecars(
      { media: folder.media.map((m) => m.name), json: [...folder.json.keys()] },
      titles,
    );

    // Files that belong together share a stem (and the "(n)" of repeated names).
    const byStem = new Map<string, MediaFile[]>();
    for (const media of folder.media) {
      const parsed = parseMediaName(media.name);
      const key = `${parsed.stem.toLowerCase()}\u0000${parsed.dup ?? 0}`;
      byStem.set(key, [...(byStem.get(key) ?? []), media]);
    }

    for (const files of byStem.values()) {
      const hasImage = files.some((f) => !isVideoName(f.name) && !isRawName(f.name));
      const roleOf = (f: MediaFile): Role => {
        if (parseMediaName(f.name).edited) return "edited";
        if (isVideoName(f.name) && hasImage) return "live-video";
        if (isRawName(f.name) && hasImage) return "raw";
        return "original";
      };
      const order: Record<Role, number> = { original: 0, raw: 1, edited: 2, "live-video": 3 };
      const sorted = [...files].sort((a, b) => order[roleOf(a)] - order[roleOf(b)]);

      const group: PlannedGroup = { members: [] };
      for (const file of sorted) {
        const jsonName = sidecars.get(file.name);
        const json = jsonName ? folder.json.get(jsonName) : undefined;
        const media = isMediaJson(json) ? json : undefined;
        if (isTrash || media?.trashed) {
          trashed++;
          continue;
        }
        if (!media) withoutSidecar++;
        const hints = hintsFrom(file, media, crowded);
        if (isArchive) hints.archived = true;
        if (album) hints.albums = [album];
        const member: PlannedMember = {
          key: `${file.path}\u0000${file.size}`,
          path: file.path,
          role: roleOf(file),
          hints,
        };
        group.members.push(member);
        memberOf.set(`${file.part}\u0000${file.path}`, { group, member });
      }
      if (group.members.length > 0) groups.push(group);
    }
  }
  return { groups, memberOf, albums: [...albums].sort(), trashed, withoutSidecar };
}

function hintsFrom(
  file: MediaFile,
  json: MediaJson | undefined,
  crowded: (ms: number) => boolean,
): ItemHints {
  const hints: ItemHints = { originalName: file.name };
  if (!json) return hints;
  const taken = seconds(json.photoTakenTime);
  const uploaded = seconds(json.creationTime);
  if (taken !== undefined) {
    const time: SourceTime = { epochMs: taken, source: "takeout", confidence: "medium" };
    if (uploaded !== undefined && Math.abs(taken - uploaded) < UPLOAD_WINDOW_MS) {
      time.source = "upload";
      time.confidence = "none";
    } else if (crowded(taken)) {
      time.confidence = "none";
    }
    hints.time = time;
  }
  if (json.description?.trim()) hints.description = json.description.trim();
  const geo = json.geoData;
  if (geo && typeof geo.latitude === "number" && typeof geo.longitude === "number") {
    if (geo.latitude !== 0 || geo.longitude !== 0) {
      hints.gps = { latitude: geo.latitude, longitude: geo.longitude };
      if (typeof geo.altitude === "number" && geo.altitude !== 0) hints.gps.altitude = geo.altitude;
    }
  }
  const people = (json.people ?? []).map((p) => p.name?.trim()).filter((n): n is string => !!n);
  if (people.length > 0) hints.people = people;
  if (json.favorited) hints.favorite = true;
  if (json.archived) hints.archived = true;
  const deviceFolder = json.googlePhotosOrigin?.mobileUpload?.deviceFolder?.localFolderName;
  if (deviceFolder) hints.folders = [deviceFolder];
  const id = json.url?.match(/\/photo\/([^/?#]+)/)?.[1];
  if (id) hints.sourceItemId = id;
  return hints;
}

/** Reads the entries already imported in earlier runs. */
async function loadDone(stateDir: string): Promise<Set<string>> {
  try {
    const text = await readFile(join(stateDir, "done.txt"), "utf8");
    return new Set(text.split("\n").filter(Boolean));
  } catch {
    return new Set();
  }
}

/** Imports the given Takeout parts (folders, .zip, .tgz) into the library. */
export async function importTakeout(
  library: PhotoLibrary,
  paths: string[],
  options: TakeoutOptions = {},
): Promise<TakeoutSummary> {
  const sourceId = options.sourceId ?? SOURCE_TYPE;
  const parts = await Promise.all(paths.map(openPart));
  const stateDir = await library.sourceStateDir(sourceId);
  const done = await loadDone(stateDir);
  const donePath = join(stateDir, "done.txt");

  const folders = await scan(parts, options);
  const planned = plan(folders, options);

  const summary: TakeoutSummary = {
    parts: parts.length,
    mediaFiles: planned.memberOf.size,
    added: 0,
    duplicates: 0,
    skipped: 0,
    deleted: 0,
    replaced: 0,
    worse: 0,
    trashed: planned.trashed,
    alreadyDone: 0,
    undated: 0,
    received: 0,
    albums: planned.albums,
    withoutSidecar: planned.withoutSidecar,
    errors: [],
  };

  // A group is read again as a whole if any of its files is new, so that a new Live Photo video
  // finds the photo imported before (as a duplicate) and takes its name.
  const remaining = new Map<PlannedGroup, number>();
  for (const group of planned.groups) {
    if (group.members.every((m) => done.has(m.key))) {
      summary.alreadyDone += group.members.length;
    } else {
      remaining.set(group, group.members.length);
    }
  }
  options.onProgress?.({
    phase: "plan",
    mediaFiles: summary.mediaFiles,
    groups: planned.groups.length,
    albums: planned.albums.length,
    alreadyDone: summary.alreadyDone,
  });

  const staged = new Map<PlannedGroup, Map<PlannedMember, StagedFile>>();
  let progress = summary.alreadyDone;

  const ingest = async (group: PlannedGroup, partName: string, path: string) => {
    const files = staged.get(group) ?? new Map();
    staged.delete(group);
    remaining.delete(group);
    const members: ItemMember[] = group.members
      .filter((m) => files.has(m))
      .map((m) => ({ role: m.role, hints: m.hints, file: files.get(m) as StagedFile }));
    if (members.length === 0) return;
    try {
      // The library takes the staged files, also when it fails.
      const results = await library.ingest({ members }, sourceId);
      for (const r of results) {
        if (r.status === "added") summary.added++;
        else if (r.status === "duplicate") summary.duplicates++;
        else if (r.status === "deleted") summary.deleted++;
        else if (r.status === "replaced") summary.replaced++;
        else if (r.status === "worse") summary.worse++;
        else summary.skipped++;
        if (r.status === "added" && r.dateConfidence === "none") summary.undated++;
        if (r.status === "added" && r.path?.startsWith("received/")) summary.received++;
      }
      const keys = group.members.filter((m) => files.has(m)).map((m) => m.key);
      await appendFile(donePath, `${keys.join("\n")}\n`);
      progress += members.length;
      options.onProgress?.({
        phase: "import",
        part: partName,
        done: progress,
        total: summary.mediaFiles,
        results,
        path,
      });
    } catch (error) {
      const message = (error as Error).message;
      summary.errors.push({ path, message });
      options.onProgress?.({ phase: "error", path, message });
    }
  };

  try {
    for (const [index, part] of parts.entries()) {
      await part.forEach(async (entry, open) => {
        const found = planned.memberOf.get(`${index}\u0000${entry.path}`);
        if (!found || !remaining.has(found.group)) return;
        const where = `${part.name}:${entry.path}`;
        let file: StagedFile;
        try {
          file = await library.stage(open(), entry.mtime);
        } catch (error) {
          const message = (error as Error).message;
          summary.errors.push({ path: where, message });
          options.onProgress?.({ phase: "error", path: where, message });
          return;
        }
        const files = staged.get(found.group) ?? new Map<PlannedMember, StagedFile>();
        files.set(found.member, file);
        staged.set(found.group, files);
        const left = (remaining.get(found.group) ?? 1) - 1;
        remaining.set(found.group, left);
        if (left === 0) await ingest(found.group, part.name, where);
      });
    }
  } catch (error) {
    // A broken part: what is staged and waiting for the rest of its group must not stay behind.
    for (const files of staged.values()) for (const f of files.values()) await library.discard(f);
    throw error;
  }

  // Groups whose files never all arrived (a missing part, a file that could not be read): import
  // what is there.
  for (const group of [...staged.keys()]) {
    await ingest(group, "", group.members[0]?.path ?? "");
  }
  return summary;
}
