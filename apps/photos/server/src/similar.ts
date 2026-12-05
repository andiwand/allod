// The same picture in two files: a perceptual hash (dHash) to recognise it, and a comparison of
// quality to decide which copy to keep. See "Duplicates" in spec/photos.md.

import sharp from "sharp";
import { normalizedExtension } from "./template.ts";

/**
 * 64-bit difference hash of an image file or buffer, as 16 hex digits; undefined if unreadable.
 * The picture as shown (its orientation applied), then turned `turn` degrees clockwise.
 */
export async function dhash(input: string | Buffer, turn = 0): Promise<string | undefined> {
  try {
    const { data } = await sharp(input, { failOn: "none" })
      .autoOrient()
      .rotate(turn)
      .greyscale()
      .resize(9, 8, { fit: "fill" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    let bits = 0n;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const left = data[y * 9 + x] as number;
        const right = data[y * 9 + x + 1] as number;
        bits = (bits << 1n) | (left > right ? 1n : 0n);
      }
    }
    return bits.toString(16).padStart(16, "0");
  } catch {
    return undefined;
  }
}

/**
 * True if a picture has no colour to speak of: black and white, or toned (sepia) — the colour
 * hardly varies across it. Undefined if unreadable.
 */
export async function isMono(input: string | Buffer): Promise<boolean | undefined> {
  try {
    const { data, info } = await sharp(input, { failOn: "none" })
      .rotate()
      .resize(48, 48, { fit: "inside" })
      .removeAlpha()
      .toColourspace("srgb")
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.channels < 3) return true;
    // The spread of the two colour-opponent channels (Hasler and Süsstrunk's colourfulness,
    // without its mean term, so that a sepia tone still counts as one colour).
    let n = 0;
    let srg = 0;
    let syb = 0;
    let qrg = 0;
    let qyb = 0;
    for (let i = 0; i + 2 < data.length; i += info.channels) {
      const r = data[i] as number;
      const g = data[i + 1] as number;
      const b = data[i + 2] as number;
      const rg = r - g;
      const yb = (r + g) / 2 - b;
      srg += rg;
      syb += yb;
      qrg += rg * rg;
      qyb += yb * yb;
      n++;
    }
    const spread = Math.sqrt(qrg / n - (srg / n) ** 2 + (qyb / n - (syb / n) ** 2));
    return spread < MONO_SPREAD;
  } catch {
    return undefined;
  }
}

/** Below this spread of colour a picture counts as black and white (photos are mostly 20+). */
export const MONO_SPREAD = 6;

/** How many of the 64 bits differ. */
export function hamming(a: string, b: string): number {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

/** Hashes this close show the same picture (re-encoded, resized, lightly cropped). */
export const SAME_PICTURE = 6;

export interface Copy {
  path: string;
  width?: number;
  height?: number;
  bytes: number;
  device?: string;
}

/** Pixel size as shown. */
type Shape = Pick<Copy, "width" | "height">;

/** True if both have about the same shape (a crop or a rotation is another picture). */
export function sameShape(a: Shape, b: Shape): boolean {
  if (!a.width || !a.height || !b.width || !b.height) return true;
  return Math.abs(a.width / a.height - b.width / b.height) < 0.03;
}

/**
 * True if one has the other's shape on its side: width and height swapped, as when one copy lost
 * its orientation (Google Photos gives a photo back with the turn in its pixels or without it).
 * A square can't tell.
 */
export function onItsSide(a: Shape, b: Shape): boolean {
  if (!a.width || !a.height || !b.width || !b.height) return false;
  if (sameShape(a, b)) return false;
  return Math.abs(a.width / a.height - b.height / b.width) < 0.03;
}

/** The turns, in degrees clockwise, that put a picture on its side. */
export const SIDE_TURNS = [90, 270] as const;

/** Side of the square both pictures are brought to for `onlyResized`. */
const RESIZED_SIDE = 64;

/** Mean difference per pixel (of 255) below which two pictures are one, only resized. */
export const RESIZED_DIFFERENCE = 3;

/**
 * True if two copies are the same picture at different sizes: more than 2 % apart in pixels,
 * and brought to one small size, all but the same everywhere (a burst differs where something
 * moved). The larger one is then the better copy. `turn` turns `b` first (degrees clockwise).
 */
export async function onlyResized(
  a: Copy & { file: string },
  b: Copy & { file: string },
  turn = 0,
): Promise<boolean> {
  const pa = (a.width ?? 0) * (a.height ?? 0);
  const pb = (b.width ?? 0) * (b.height ?? 0);
  if (!pa || !pb || Math.abs(pa - pb) / Math.max(pa, pb) <= 0.02) return false;
  const small = (file: string, by = 0) =>
    sharp(file, { failOn: "none" })
      .autoOrient()
      .rotate(by)
      .greyscale()
      .resize(RESIZED_SIDE, RESIZED_SIDE, { fit: "fill" })
      .raw()
      .toBuffer()
      .catch(() => undefined);
  const [da, db] = [await small(a.file), await small(b.file, turn)];
  if (!da || !db || da.length !== db.length) return false;
  let sum = 0;
  for (let i = 0; i < da.length; i++) sum += Math.abs((da[i] as number) - (db[i] as number));
  return sum / da.length < RESIZED_DIFFERENCE;
}

/** Formats cameras write; a JPEG or WebP of the same size is more likely a re-encode. */
const ORIGINAL_FORMATS = new Set(["heic", "dng", "cr2", "cr3", "nef", "arw", "orf", "rw2", "raf"]);

/**
 * Which copy to keep: "a", "b", or "unsure" (then the user decides). Clearly better means more
 * pixels (40 %+), or the same size and either the camera's own format or a much larger file
 * that still carries the camera's details.
 */
export function better(a: Copy, b: Copy): "a" | "b" | "unsure" {
  const pa = (a.width ?? 0) * (a.height ?? 0);
  const pb = (b.width ?? 0) * (b.height ?? 0);
  if (pa && pb) {
    if (pa >= pb * 1.4) return "a";
    if (pb >= pa * 1.4) return "b";
    if (Math.abs(pa - pb) / Math.max(pa, pb) > 0.02) return "unsure";
  } else if (pa !== pb) {
    return "unsure";
  }
  const original = (c: Copy) => ORIGINAL_FORMATS.has(normalizedExtension(c.path)) && !!c.device;
  if (original(a) !== original(b)) return original(a) ? "a" : "b";
  if (a.bytes >= b.bytes * 1.6 && a.device) return "a";
  if (b.bytes >= a.bytes * 1.6 && b.device) return "b";
  return "unsure";
}
