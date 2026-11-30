// Thumbnails and previews: a cache in the library's .allod/thumbs/, keyed by content hash, so
// renames and re-layouts keep it. Made with sharp (libvips); for files it can't read (HEIC,
// RAW, video) the chain falls back to heif-convert or sips, the camera's embedded preview
// (exiftool), and ffmpeg for a video frame.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { ExifTool } from "exiftool-vendored";
import sharp from "sharp";

const run = promisify(execFile);

export type ThumbSize = "s" | "l";
const EDGE: Record<ThumbSize, number> = { s: 512, l: 2048 };

const VIDEO = /\.(mov|mp4|m4v|3gp|avi|mkv|mts|m2ts|webm)$/i;
/** Formats browsers show as they are; others are viewed through the large preview. */
export const BROWSER_IMAGE = /\.(jpe?g|png|gif|webp|avif)$/i;

let exiftool: ExifTool | undefined;
const tools = new Map<string, boolean>();

async function has(tool: string): Promise<boolean> {
  if (!tools.has(tool)) {
    tools.set(
      tool,
      await run("sh", ["-c", 'command -v "$1"', "sh", tool]).then(
        () => true,
        () => false,
      ),
    );
  }
  return tools.get(tool) === true;
}

/** Runs at most a few conversions at once; asks for the same thumbnail share one run. */
const inflight = new Map<string, Promise<string | undefined>>();
/** Thumbnails no tool could make, so they aren't tried again on every request. */
const failed = new Set<string>();
let running = 0;
const waiting: (() => void)[] = [];
const LIMIT = 3;

async function limited<T>(task: () => Promise<T>): Promise<T> {
  // A finished task hands its slot straight to the next waiting one.
  if (running < LIMIT) running++;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await task();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/**
 * The path of a cached thumbnail for `file`, made if needed; undefined if no tool can read the
 * file (the gallery then shows a placeholder).
 */
export function thumbnail(
  libraryRoot: string,
  file: string,
  sha256: string,
  size: ThumbSize,
  /** Turned clockwise by the user (90, 180, 270), on top of the file's own orientation. */
  rotation = 0,
): Promise<string | undefined> {
  const turn = [90, 180, 270].includes(rotation) ? rotation : 0;
  const name = `${sha256}${turn ? `-r${turn}` : ""}.webp`;
  const target = join(libraryRoot, ".allod", "thumbs", size, sha256.slice(0, 2), name);
  if (failed.has(target)) return Promise.resolve(undefined);
  const existing = inflight.get(target);
  if (existing) return existing;
  const promise = (async () => {
    try {
      await stat(target);
      return target;
    } catch {}
    const made = await limited(() => make(file, target, size, turn));
    if (!made) failed.add(target);
    return made;
  })().finally(() => inflight.delete(target));
  inflight.set(target, promise);
  return promise;
}

async function make(
  file: string,
  target: string,
  size: ThumbSize,
  turn = 0,
): Promise<string | undefined> {
  await mkdir(dirname(target), { recursive: true });
  const tmp = join(tmpdir(), `allod-${randomUUID()}`);
  try {
    const source = VIDEO.test(file) ? await videoFrame(file, tmp) : await readable(file, tmp);
    if (!source) return undefined;
    const out = `${target}.${randomUUID()}.tmp`;
    const scaled = sharp(source, { failOn: "none" })
      .rotate()
      .resize(EDGE[size], EDGE[size], { fit: "inside", withoutEnlargement: true });
    // Upright by the file's own orientation first, then as the user turned it: the step between
    // stays raw pixels, so the picture is compressed once.
    const upright = turn
      ? await scaled
          .raw()
          .toBuffer({ resolveWithObject: true })
          .then(({ data, info }) => sharp(data, { raw: info }).rotate(turn))
      : scaled;
    await upright.webp({ quality: size === "s" ? 72 : 82 }).toFile(out);
    await rename(out, target);
    return target;
  } catch {
    return undefined;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * A thumbnail as bytes (WebP), never written to disk: for a photo that is encrypted as it comes
 * in. (HEIC, RAW and video pass through a temporary file while it is made, as on any import.)
 */
export function thumbnailBytes(
  file: string,
  size: ThumbSize,
  /** The file's own name, for its kind (a staged file has none). */
  name = file,
): Promise<Uint8Array | undefined> {
  return limited(async () => {
    const tmp = join(tmpdir(), `allod-${randomUUID()}`);
    try {
      const source = VIDEO.test(name)
        ? await videoFrame(file, tmp)
        : await readable(file, tmp, name);
      if (!source) return undefined;
      return new Uint8Array(
        await sharp(source, { failOn: "none" })
          .rotate()
          .resize(EDGE[size], EDGE[size], { fit: "inside", withoutEnlargement: true })
          .webp({ quality: size === "s" ? 72 : 82 })
          .toBuffer(),
      );
    } catch {
      return undefined;
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
}

/** A path sharp can read: the file itself, or a JPEG made from it. */
async function readable(file: string, tmp: string, name = file): Promise<string | undefined> {
  try {
    await sharp(file, { failOn: "none" })
      .metadata()
      .then((m) => {
        if (!m.width) throw new Error("unreadable");
      });
    // HEIC with HEVC: metadata works but decoding doesn't without the codec; try a decode.
    await sharp(file, { failOn: "none" }).resize(8).toBuffer();
    return file;
  } catch {}
  await mkdir(tmp, { recursive: true });
  const jpeg = join(tmp, "converted.jpg");
  if (/\.(heic|heif)$/i.test(name)) {
    if (await has("heif-convert")) {
      const ok = await run("heif-convert", ["-q", "92", file, jpeg]).then(
        () => true,
        () => false,
      );
      if (ok) return jpeg;
    }
    if (process.platform === "darwin" && (await has("sips"))) {
      const ok = await run("sips", ["-s", "format", "jpeg", file, "--out", jpeg]).then(
        () => true,
        () => false,
      );
      if (ok) return jpeg;
    }
  }
  // RAW and HEIC files carry a preview the camera made.
  exiftool ??= new ExifTool({ taskTimeoutMillis: 30_000 });
  for (const extract of ["extractJpgFromRaw", "extractPreview", "extractThumbnail"] as const) {
    try {
      await rm(jpeg, { force: true });
      await exiftool[extract](file, jpeg);
      if ((await stat(jpeg)).size > 0) return jpeg;
    } catch {}
  }
  return undefined;
}

async function videoFrame(file: string, tmp: string): Promise<string | undefined> {
  if (!(await has("ffmpeg"))) return undefined;
  await mkdir(tmp, { recursive: true });
  const jpeg = join(tmp, "frame.jpg");
  for (const at of ["1", "0"]) {
    const ok = await run(
      "ffmpeg",
      ["-v", "error", "-ss", at, "-i", file, "-frames:v", "1", "-q:v", "3", "-y", jpeg],
      { timeout: 60_000 },
    ).then(
      () => true,
      () => false,
    );
    if (
      ok &&
      (await stat(jpeg).then(
        (s) => s.size > 0,
        () => false,
      ))
    )
      return jpeg;
  }
  return undefined;
}

/** Which helpers this server has, for the admin page. */
export async function previewTools(): Promise<Record<string, boolean>> {
  return {
    ffmpeg: await has("ffmpeg"),
    heifConvert: await has("heif-convert"),
    sips: process.platform === "darwin" && (await has("sips")),
  };
}

export async function closeThumbnails(): Promise<void> {
  await exiftool?.end();
  exiftool = undefined;
}
