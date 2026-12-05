// Capture times with a confidence. See "Capture time" in spec/photos.md.

import { DateTime } from "luxon";
import type { DateConfidence, DateSource, SourceTime } from "./types.ts";

/** A date and time as written in a file: fields, and an offset or zone if the file has one. */
export interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond?: number;
  /** Offset or IANA zone, if known. */
  zone?: string;
  /**
   * The time is UTC only by convention (QuickTime CreateDate), not the local time of capture:
   * convert it to the default zone instead of showing it in UTC.
   */
  utcByConvention?: boolean;
}

/** What the file itself says about when it was made (read with exiftool). */
export interface FileTimes {
  /** EXIF DateTimeOriginal (with offset and sub-seconds when present). */
  exif?: WallTime;
  /** QuickTime CreationDate (has an offset) or CreateDate (UTC). */
  quicktime?: WallTime;
  /** File modification time. */
  mtimeMs?: number;
}

export interface ResolvedTime {
  taken?: DateTime;
  source?: DateSource;
  confidence: Exclude<DateConfidence, "user">;
  /** A time known not to be the capture time, kept to help the user fix the date. */
  guess?: DateTime;
  guessSource?: DateSource;
}

/** Times before this are taken as unset (0000:00:00, 1904 and 1970 epochs of broken clocks). */
const EARLIEST = DateTime.fromObject({ year: 1971, month: 1, day: 1 }, { zone: "UTC" });

function plausible(time: DateTime, now: DateTime): boolean {
  return time.isValid && time > EARLIEST && time < now.plus({ days: 2 });
}

export function fromWallTime(wall: WallTime, defaultZone: string): DateTime {
  const fields = {
    year: wall.year,
    month: wall.month,
    day: wall.day,
    hour: wall.hour,
    minute: wall.minute,
    second: wall.second,
    millisecond: wall.millisecond ?? 0,
  };
  if (wall.utcByConvention) {
    return DateTime.fromObject(fields, { zone: "UTC" }).setZone(defaultZone);
  }
  return DateTime.fromObject(fields, { zone: wall.zone ?? defaultZone });
}

interface NameDate {
  time: DateTime;
  /** true if the name has a time of day, false if only a date. */
  hasTime: boolean;
}

// Date patterns in file names of phones, cameras and apps. Times in names are local time.
const NAME_DATE_TIME = [
  // IMG_20240501_143012.jpg, VID_20240501_143012, PXL_20240501_143012123, 20240501_143012.jpg
  /(?<!\d)(?<y>(?:19|20)\d{2})(?<mo>\d{2})(?<d>\d{2})[_-](?<h>\d{2})(?<mi>\d{2})(?<s>\d{2})(?<ms>\d{3})?(?!\d)/,
  // Screenshot_2024-05-01-14-30-12, signal-2024-05-01-143012, 2024-05-01 14.30.12
  /(?<!\d)(?<y>(?:19|20)\d{2})-(?<mo>\d{2})-(?<d>\d{2})[ _T-](?<h>\d{2})[.:-]?(?<mi>\d{2})[.:-]?(?<s>\d{2})(?!\d)/,
  // 00003IMG_00003_BURST20181018191011.jpg (bursts): the date and time run on.
  /BURST(?<y>(?:19|20)\d{2})(?<mo>\d{2})(?<d>\d{2})(?<h>\d{2})(?<mi>\d{2})(?<s>\d{2})(?!\d)/,
];
/**
 * Names that say when a picture was sent or saved, not taken: "WhatsApp Image 2025-02-07 at
 * 20.14.55.jpeg" (WhatsApp on a computer). Their time is used, but only as a date's worth.
 */
const NAME_SENT = [
  /WhatsApp (?:Image|Video) (?<y>(?:19|20)\d{2})-(?<mo>\d{2})-(?<d>\d{2}) at (?<h>\d{1,2})\.(?<mi>\d{2})\.(?<s>\d{2})/,
];
const NAME_DATE_ONLY = [
  // IMG-20240501-WA0003.jpg (WhatsApp), Screenshot_20240501
  /(?<!\d)(?<y>(?:19|20)\d{2})(?<mo>\d{2})(?<d>\d{2})(?!\d)/,
  /(?<!\d)(?<y>(?:19|20)\d{2})-(?<mo>\d{2})-(?<d>\d{2})(?!\d)/,
];

export function dateFromName(name: string, zone: string): NameDate | undefined {
  for (const pattern of NAME_SENT) {
    const g = pattern.exec(name)?.groups;
    if (!g) continue;
    const time = DateTime.fromObject(
      {
        year: Number(g.y),
        month: Number(g.mo),
        day: Number(g.d),
        hour: Number(g.h),
        minute: Number(g.mi),
        second: Number(g.s),
      },
      { zone },
    );
    // When it was sent: a date at best for when it was taken.
    if (time.isValid) return { time, hasTime: false };
  }
  for (const pattern of NAME_DATE_TIME) {
    const g = pattern.exec(name)?.groups;
    if (!g) continue;
    const time = DateTime.fromObject(
      {
        year: Number(g.y),
        month: Number(g.mo),
        day: Number(g.d),
        hour: Number(g.h),
        minute: Number(g.mi),
        second: Number(g.s),
        millisecond: g.ms ? Number(g.ms) : 0,
      },
      { zone },
    );
    if (time.isValid) return { time, hasTime: true };
  }
  for (const pattern of NAME_DATE_ONLY) {
    const g = pattern.exec(name)?.groups;
    if (!g) continue;
    const time = DateTime.fromObject(
      { year: Number(g.y), month: Number(g.mo), day: Number(g.d), hour: 12 },
      { zone },
    );
    if (time.isValid) return { time, hasTime: false };
  }
  return undefined;
}

/**
 * Further apart than time zones explain: a file's own date this far from the date and time in
 * its name is wrong (some phones, like the Acer Liquid, write one fixed date into every photo).
 */
const NAME_DISAGREES_MS = 30 * 3600_000;

/**
 * The time in a file's original name, when the name has a date and time and the date the file
 * gives is too far from it to be right; else undefined.
 */
export function nameOverFileDate(
  fileTime: DateTime,
  originalName: string,
  defaultZone: string,
  now: DateTime = DateTime.now(),
): DateTime | undefined {
  const fromName = dateFromName(originalName, defaultZone);
  if (!fromName?.hasTime || !plausible(fromName.time, now)) return undefined;
  const apart = Math.abs(fromName.time.toMillis() - fileTime.toMillis());
  return apart > NAME_DISAGREES_MS ? fromName.time : undefined;
}

export interface ResolveInput {
  file: FileTimes;
  originalName: string;
  sourceTime?: SourceTime;
  defaultZone: string;
  now?: DateTime;
}

/** Picks the capture time by the order and rules of spec/photos.md. */
export function resolveCaptureTime(input: ResolveInput): ResolvedTime {
  const { file, originalName, sourceTime, defaultZone } = input;
  const now = input.now ?? DateTime.now();

  const accept = (time: DateTime | undefined): DateTime | undefined =>
    time && plausible(time, now) ? time : undefined;

  // The file's own date, unless the date and time in its name says it is wrong.
  const exif = accept(file.exif && fromWallTime(file.exif, defaultZone));
  const quicktime = accept(file.quicktime && fromWallTime(file.quicktime, defaultZone));
  const own = exif ?? quicktime;
  if (own) {
    const named = nameOverFileDate(own, originalName, defaultZone, now);
    if (named) return { taken: named, source: "filename", confidence: "medium" };
    return { taken: own, source: exif ? "exif" : "quicktime", confidence: "high" };
  }

  const fromSource = sourceTime && accept(sourceDateTime(sourceTime, defaultZone));
  if (sourceTime && fromSource && sourceTime.confidence === "high") {
    return { taken: fromSource, source: sourceTime.source, confidence: "high" };
  }

  const fromName = dateFromName(originalName, defaultZone);
  const nameTime = accept(fromName?.time);
  if (fromName?.hasTime && nameTime) {
    return { taken: nameTime, source: "filename", confidence: "medium" };
  }

  if (sourceTime && fromSource && sourceTime.confidence === "medium") {
    return { taken: fromSource, source: sourceTime.source, confidence: "medium" };
  }

  if (fromName && !fromName.hasTime && nameTime) {
    return { taken: nameTime, source: "filename", confidence: "low" };
  }
  if (sourceTime && fromSource && sourceTime.confidence === "low") {
    return { taken: fromSource, source: sourceTime.source, confidence: "low" };
  }

  // Nothing trustworthy: keep the best guess, but don't use it as the capture time.
  if (sourceTime && fromSource) {
    return { confidence: "none", guess: fromSource, guessSource: sourceTime.source };
  }
  const mtime =
    file.mtimeMs !== undefined
      ? accept(DateTime.fromMillis(file.mtimeMs, { zone: defaultZone }))
      : undefined;
  if (mtime) return { confidence: "none", guess: mtime, guessSource: "mtime" };
  return { confidence: "none" };
}

export function sourceDateTime(time: SourceTime, defaultZone: string): DateTime {
  return DateTime.fromMillis(time.epochMs, { zone: time.zone ?? defaultZone });
}

/** ISO 8601 with offset, with milliseconds only when there are some. */
export function isoWithOffset(time: DateTime): string {
  return time.toISO({ suppressMilliseconds: time.millisecond === 0, includeOffset: true }) ?? "";
}
