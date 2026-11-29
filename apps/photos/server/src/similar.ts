// The same picture in two files: a perceptual hash (dHash) to recognise it, and a comparison of
// quality to decide which copy to keep. See "Duplicates" in spec/photos.md.

import sharp from "sharp";
import { normalizedExtension } from "./template.ts";

/** 64-bit difference hash of an image file or buffer, as 16 hex digits; undefined if unreadable. */
export async function dhash(input: string | Buffer): Promise<string | undefined> {
  try {
    const { data } = await sharp(input, { failOn: "none" })
      .rotate()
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

/** True if both have about the same shape (a crop or a rotation is another picture). */
export function sameShape(a: Copy, b: Copy): boolean {
  if (!a.width || !a.height || !b.width || !b.height) return true;
  return Math.abs(a.width / a.height - b.width / b.height) < 0.03;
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
