// Reads what a file says about itself, with exiftool.

import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExifDateTime, ExifTool, type Tags } from "exiftool-vendored";
import type { FileTimes, WallTime } from "./dates.ts";
import { dhash, isMono } from "./similar.ts";
import { normalizedExtension } from "./template.ts";
import type { Gps } from "./types.ts";

export interface FileFacts {
  kind: "photo" | "video";
  times: FileTimes;
  /** Camera make and model, "Apple iPhone 15 Pro". */
  device?: string;
  gps?: Gps;
  /** Apple's id that ties a Live Photo's image and video together. */
  contentIdentifier?: string;
  title?: string;
  description?: string;
  rating?: number;
  /** Pixel size as shown, with the orientation applied. */
  /** Perceptual hash of the picture (photos only), to find the same picture elsewhere. */
  phash?: string;
  /** Black and white (see isMono). */
  mono?: boolean;
  width?: number;
  height?: number;
}

/** True if the image or video is stored on its side (EXIF orientation 5–8, video rotation 90/270). */
function rotated(tags: Record<string, unknown>): boolean {
  const o = tags.Orientation;
  if (typeof o === "number") return o >= 5 && o <= 8;
  if (typeof o === "string" && /\b(90|270)\b/.test(o)) return true;
  const r = tags.Rotation;
  return r === 90 || r === 270 || r === "90" || r === "270";
}

const VIDEO_EXTENSIONS = new Set(["mov", "mp4", "m4v", "3gp", "avi", "mkv", "mts", "m2ts", "webm"]);

export function isVideoName(name: string): boolean {
  return VIDEO_EXTENSIONS.has(normalizedExtension(name));
}

const MEDIA_EXTENSIONS = new Set([
  ...VIDEO_EXTENSIONS,
  "jpg",
  "heic",
  "png",
  "gif",
  "webp",
  "tiff",
  "bmp",
  "avif",
  "jxl",
  "dng",
  "cr2",
  "cr3",
  "nef",
  "arw",
  "orf",
  "rw2",
  "raf",
  "srw",
  "pef",
]);

export function isMediaName(name: string): boolean {
  return MEDIA_EXTENSIONS.has(normalizedExtension(name));
}

const RAW_EXTENSIONS = new Set([
  "dng",
  "cr2",
  "cr3",
  "nef",
  "arw",
  "orf",
  "rw2",
  "raf",
  "srw",
  "pef",
]);

export function isRawName(name: string): boolean {
  return RAW_EXTENSIONS.has(normalizedExtension(name));
}

function wallTime(value: unknown, utcByConvention = false): WallTime | undefined {
  if (!(value instanceof ExifDateTime) || !value.isValid) return undefined;
  const wall: WallTime = {
    year: value.year,
    month: value.month,
    day: value.day,
    hour: value.hour,
    minute: value.minute,
    second: value.second,
  };
  if (value.millisecond !== undefined) wall.millisecond = value.millisecond;
  if (value.hasZone && value.zone) {
    wall.zone = value.zone;
    // QuickTime CreateDate is UTC by convention, not the zone of capture. A zone exiftool
    // found elsewhere (GPS, other tags) is a real offset such as "UTC+2" and is kept.
    if (utcByConvention && /^(UTC|Etc\/UTC|Z|UTC\+0)$/i.test(value.zone)) {
      wall.utcByConvention = true;
    }
  }
  return wall;
}

function device(tags: Tags): string | undefined {
  const make = typeof tags.Make === "string" ? tags.Make.trim() : "";
  const model = typeof tags.Model === "string" ? tags.Model.trim() : "";
  if (!make && !model) return undefined;
  if (!make) return model;
  if (!model) return make;
  return model.toLowerCase().startsWith(make.toLowerCase()) ? model : `${make} ${model}`;
}

function gps(tags: Tags): Gps | undefined {
  const lat = tags.GPSLatitude;
  const lon = tags.GPSLongitude;
  if (typeof lat !== "number" || typeof lon !== "number") return undefined;
  if (lat === 0 && lon === 0) return undefined;
  const result: Gps = { latitude: lat, longitude: lon };
  if (typeof tags.GPSAltitude === "number") result.altitude = tags.GPSAltitude;
  return result;
}

export class MetadataReader {
  // As many as a folder scan reads files ahead (SCAN_AHEAD in library.ts).
  private readonly exiftool = new ExifTool({ taskTimeoutMillis: 60_000, maxProcs: 4 });

  /** How the camera's embedded preview looks, for formats sharp can't read (HEIC, RAW). */
  private async previewLook(path: string): Promise<{ phash: string; mono?: boolean } | undefined> {
    const dir = await mkdtemp(join(tmpdir(), "allod-preview-"));
    try {
      for (const extract of ["extractPreview", "extractJpgFromRaw", "extractThumbnail"] as const) {
        const out = join(dir, `${extract}.jpg`);
        try {
          await this.exiftool[extract](path, out);
          const hash = await dhash(out);
          if (hash) {
            const mono = await isMono(out);
            return mono === undefined ? { phash: hash } : { phash: hash, mono };
          }
        } catch {}
      }
      return undefined;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async read(path: string, originalName: string): Promise<FileFacts> {
    const [tags, info] = await Promise.all([this.exiftool.read(path), stat(path)]);
    const isVideo =
      (typeof tags.MIMEType === "string" && tags.MIMEType.startsWith("video/")) ||
      isVideoName(originalName);

    const times: FileTimes = { mtimeMs: info.mtimeMs };
    const t = tags as Record<string, unknown>;
    if (isVideo) {
      const quicktime = wallTime(t.CreationDate) ?? wallTime(t.CreateDate, true);
      if (quicktime) times.quicktime = quicktime;
    } else {
      const exif =
        wallTime(t.SubSecDateTimeOriginal) ??
        wallTime(t.DateTimeOriginal) ??
        wallTime(t.SubSecCreateDate) ??
        wallTime(t.CreateDate);
      if (exif) times.exif = exif;
    }

    const facts: FileFacts = { kind: isVideo ? "video" : "photo", times };
    const d = device(tags);
    if (d) facts.device = d;
    const g = gps(tags);
    if (g) facts.gps = g;
    if (typeof t.ContentIdentifier === "string") facts.contentIdentifier = t.ContentIdentifier;
    if (typeof t.Title === "string" && t.Title.trim()) facts.title = t.Title.trim();
    const description = t.Description ?? t.ImageDescription;
    if (typeof description === "string" && description.trim()) {
      facts.description = description.trim();
    }
    if (typeof t.Rating === "number" && t.Rating > 0) facts.rating = t.Rating;
    const w = t.ImageWidth ?? t.ExifImageWidth;
    const h = t.ImageHeight ?? t.ExifImageHeight;
    if (typeof w === "number" && typeof h === "number" && w > 0 && h > 0) {
      const turn = rotated(t);
      facts.width = turn ? h : w;
      facts.height = turn ? w : h;
    }
    if (!isVideo) {
      const direct = await dhash(path);
      if (direct) {
        facts.phash = direct;
        const mono = await isMono(path);
        if (mono !== undefined) facts.mono = mono;
      } else {
        const look = await this.previewLook(path);
        if (look) {
          facts.phash = look.phash;
          if (look.mono !== undefined) facts.mono = look.mono;
        }
      }
    }
    return facts;
  }

  async close(): Promise<void> {
    await this.exiftool.end();
  }
}
