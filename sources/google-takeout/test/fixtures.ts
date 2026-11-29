// Builds small but realistic Google Photos Takeouts for the tests: real JPEGs with EXIF, real
// (tiny) MP4s, Google's JSON sidecars with their odd names, packed as a folder, .zip or .tgz.

import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { ExifTool } from "exiftool-vendored";
import { pack } from "tar-stream";
import yazl from "yazl";

// The smallest valid baseline JPEG (1×1 pixel).
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

let exiftool: ExifTool | undefined;
export async function closeFixtures(): Promise<void> {
  await exiftool?.end();
  exiftool = undefined;
}

export interface JpegOptions {
  /** "2024:05:01 14:30:12" */
  date?: string;
  offset?: string;
  make?: string;
  model?: string;
  /** Makes the bytes unique. */
  id: string;
}

export async function jpeg(options: JpegOptions): Promise<Buffer> {
  exiftool ??= new ExifTool();
  const dir = await mkdtemp(join(tmpdir(), "allod-jpeg-"));
  const path = join(dir, "x.jpg");
  await writeFile(path, JPEG);
  const tags: Record<string, string> = { Comment: options.id };
  if (options.date) tags.DateTimeOriginal = options.date;
  if (options.offset) tags.OffsetTimeOriginal = options.offset;
  if (options.make) tags.Make = options.make;
  if (options.model) tags.Model = options.model;
  // biome-ignore lint/suspicious/noExplicitAny: plain tag names are fine for fixtures
  await exiftool.write(path, tags as any, { writeArgs: ["-overwrite_original"] });
  const bytes = await readFile(path);
  await rm(dir, { recursive: true, force: true });
  return bytes;
}

function box(type: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length);
  header.write(type, 4, "ascii");
  return Buffer.concat([header, body]);
}

/** A minimal MP4 whose QuickTime CreateDate is `utcMs`. */
export function mp4(utcMs: number): Buffer {
  const t = Math.floor(utcMs / 1000) + 2_082_844_800; // seconds since 1904
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(t, 4);
  mvhd.writeUInt32BE(t, 8);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(1000, 16);
  mvhd.writeUInt32BE(0x00010000, 20);
  mvhd.writeUInt16BE(0x0100, 24);
  mvhd.writeUInt32BE(0x00010000, 36);
  mvhd.writeUInt32BE(0x00010000, 52);
  mvhd.writeUInt32BE(0x40000000, 68);
  mvhd.writeUInt32BE(2, 96);
  return Buffer.concat([
    box("ftyp", Buffer.from("isom\0\0\0\u0001isom", "binary")),
    box("moov", box("mvhd", mvhd)),
  ]);
}

export function sidecar(fields: {
  title: string;
  taken: number;
  uploaded?: number;
  description?: string;
  url?: string;
  geo?: [number, number];
  people?: string[];
  favorited?: boolean;
  trashed?: boolean;
  deviceFolder?: string;
}): Buffer {
  const ts = (ms: number) => ({ timestamp: String(Math.floor(ms / 1000)), formatted: "" });
  const json: Record<string, unknown> = {
    title: fields.title,
    description: fields.description ?? "",
    imageViews: "0",
    creationTime: ts(fields.uploaded ?? fields.taken + 86_400_000),
    photoTakenTime: ts(fields.taken),
    geoData: {
      latitude: fields.geo?.[0] ?? 0,
      longitude: fields.geo?.[1] ?? 0,
      altitude: 0,
      latitudeSpan: 0,
      longitudeSpan: 0,
    },
    url: fields.url ?? "",
  };
  if (fields.people) json.people = fields.people.map((name) => ({ name }));
  if (fields.favorited) json.favorited = true;
  if (fields.trashed) json.trashed = true;
  if (fields.deviceFolder) {
    json.googlePhotosOrigin = {
      mobileUpload: {
        deviceFolder: { localFolderName: fields.deviceFolder },
        deviceType: "ANDROID_PHONE",
      },
    };
  }
  return Buffer.from(JSON.stringify(json, null, 2));
}

/** Files of a Takeout: path inside the export → bytes. */
export type TakeoutFiles = Map<string, Buffer>;

const ROOT = "Takeout/Google Photos";
const YEAR = `${ROOT}/Photos from 2024`;
const ALBUM = `${ROOT}/Italy 2024`;
const TRASH = `${ROOT}/Trash`;

export const LONG_NAME = "a_very_long_file_name_from_some_app_that_google_cuts_off.jpg";

/** A Takeout with the cases that matter. */
export async function typicalTakeout(): Promise<TakeoutFiles> {
  const files: TakeoutFiles = new Map();
  const at = (iso: string) => Date.parse(iso);

  // A Live Photo: image + video, the video without its own sidecar.
  const live = await jpeg({
    id: "live",
    date: "2024:05:01 14:30:12",
    offset: "+02:00",
    make: "Apple",
    model: "iPhone 15 Pro",
  });
  const liveVideo = mp4(at("2024-05-01T12:30:12Z"));
  const liveJson = sidecar({
    title: "IMG_1001.JPG",
    taken: at("2024-05-01T12:30:12Z"),
    url: "https://photos.google.com/photo/AF1QipLive",
    geo: [45.4408, 12.3155],
    people: ["Anna"],
    favorited: true,
  });
  files.set(`${YEAR}/IMG_1001.JPG`, live);
  files.set(`${YEAR}/IMG_1001.MP4`, liveVideo);
  files.set(`${YEAR}/IMG_1001.JPG.supplemental-metadata.json`, liveJson);

  // The same Live Photo in an album: Google copies the files into the album folder.
  files.set(`${ALBUM}/IMG_1001.JPG`, live);
  files.set(`${ALBUM}/IMG_1001.MP4`, liveVideo);
  files.set(`${ALBUM}/IMG_1001.JPG.supplemental-metadata.json`, liveJson);
  files.set(
    `${ALBUM}/metadata.json`,
    Buffer.from(JSON.stringify({ title: "Italy 2024", description: "Summer by the sea" })),
  );

  // An edited copy next to its original.
  files.set(
    `${YEAR}/IMG_1002.JPG`,
    await jpeg({
      id: "orig",
      date: "2024:05:02 09:00:00",
      offset: "+02:00",
      make: "Apple",
      model: "iPhone 15 Pro",
    }),
  );
  files.set(
    `${YEAR}/IMG_1002-edited.JPG`,
    await jpeg({
      id: "edit",
      date: "2024:05:02 09:00:00",
      offset: "+02:00",
      make: "Apple",
      model: "iPhone 15 Pro",
    }),
  );
  files.set(
    `${YEAR}/IMG_1002.JPG.json`,
    sidecar({ title: "IMG_1002.JPG", taken: at("2024-05-02T07:00:00Z") }),
  );

  // Two different photos with the same name: Google adds (1), on the sidecar after the extension.
  files.set(
    `${YEAR}/IMG_1003.JPG`,
    await jpeg({
      id: "first",
      date: "2024:06:01 10:00:00",
      offset: "+02:00",
      make: "Canon",
      model: "Canon EOS R6",
    }),
  );
  files.set(
    `${YEAR}/IMG_1003.JPG.json`,
    sidecar({ title: "IMG_1003.JPG", taken: at("2024-06-01T08:00:00Z"), description: "first" }),
  );
  files.set(
    `${YEAR}/IMG_1003(1).JPG`,
    await jpeg({
      id: "second",
      date: "2024:06:02 10:00:00",
      offset: "+02:00",
      make: "Canon",
      model: "Canon EOS R6",
    }),
  );
  files.set(
    `${YEAR}/IMG_1003.JPG(1).json`,
    sidecar({ title: "IMG_1003.JPG", taken: at("2024-06-02T08:00:00Z"), description: "second" }),
  );

  // A long name without EXIF: Google cuts the sidecar's name; the date comes from Google.
  files.set(`${YEAR}/${LONG_NAME}`, await jpeg({ id: "long" }));
  files.set(
    `${YEAR}/${`${LONG_NAME}.supplemental-metadata`.slice(0, 46)}.json`,
    sidecar({ title: LONG_NAME, taken: at("2024-07-10T16:20:00Z"), description: "long one" }),
  );

  // A WhatsApp image: no EXIF, Google's time is the upload time, the name has the day.
  files.set(`${YEAR}/IMG-20240301-WA0003.jpg`, await jpeg({ id: "whatsapp" }));
  files.set(
    `${YEAR}/IMG-20240301-WA0003.jpg.supplemental-metadata.json`,
    sidecar({
      title: "IMG-20240301-WA0003.jpg",
      taken: at("2024-03-05T18:00:00Z"),
      uploaded: at("2024-03-05T18:00:20Z"),
      deviceFolder: "WhatsApp Images",
    }),
  );

  // A scan with no date at all: Google only knows when it was uploaded.
  files.set(`${YEAR}/scan_0001.jpg`, await jpeg({ id: "scan" }));
  files.set(
    `${YEAR}/scan_0001.jpg.supplemental-metadata.json`,
    sidecar({
      title: "scan_0001.jpg",
      taken: at("2024-08-01T10:00:00Z"),
      uploaded: at("2024-08-01T10:00:05Z"),
    }),
  );

  // In the trash: not imported.
  files.set(`${TRASH}/IMG_9999.JPG`, await jpeg({ id: "trash", date: "2024:01:01 00:00:00" }));
  files.set(
    `${TRASH}/IMG_9999.JPG.json`,
    sidecar({ title: "IMG_9999.JPG", taken: at("2024-01-01T00:00:00Z"), trashed: true }),
  );

  // Other files Takeout includes.
  files.set("Takeout/archive_browser.html", Buffer.from("<html></html>"));
  files.set(`${ROOT}/print-subscriptions.json`, Buffer.from("{}"));
  return files;
}

export async function writeFolder(files: TakeoutFiles, dir: string): Promise<string> {
  for (const [path, bytes] of files) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), bytes);
  }
  return dir;
}

export async function writeZip(files: TakeoutFiles, path: string): Promise<string> {
  const zip = new yazl.ZipFile();
  for (const [name, bytes] of files) zip.addBuffer(bytes, name);
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(path));
  return path;
}

export async function writeTgz(files: TakeoutFiles, path: string): Promise<string> {
  const tar = pack();
  for (const [name, bytes] of files) tar.entry({ name }, bytes);
  tar.finalize();
  await pipeline(tar, createGzip(), createWriteStream(path));
  return path;
}

/** Splits a Takeout in two parts, the way Google splits big exports. */
export function split(files: TakeoutFiles): [TakeoutFiles, TakeoutFiles] {
  const a: TakeoutFiles = new Map();
  const b: TakeoutFiles = new Map();
  [...files].forEach(([path, bytes], i) => {
    (i % 2 === 0 ? a : b).set(path, bytes);
  });
  return [a, b];
}
