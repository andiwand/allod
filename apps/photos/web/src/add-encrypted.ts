// Adding photos encrypted on this device: nothing of them reaches the server plain. What the
// server would work out on arrival is worked out here: the capture time (from a JPEG's EXIF),
// the size, thumbnails (a canvas), the hash (to skip copies); then the photo, its details and
// thumbnails are encrypted for the library's recipients and sent. See spec/encryption.md.

import { encryptBytes, newId, SealingFile } from "@allod/seal";
import { createUpload, post, upload } from "@allod/web-ui";
import type { EncryptedPhoto } from "./encrypted.svelte.ts";
import { exifTaken } from "./exif.ts";

const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

const TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4v: "video/mp4",
  webm: "video/webm",
};
const typeOf = (f: File) => f.type || TYPES[f.name.toLowerCase().split(".").at(-1) ?? ""] || "";

/** A picture (or a video's first frame) and its size, for thumbnails. */
async function picture(
  file: File,
): Promise<{ image: CanvasImageSource; width: number; height: number } | undefined> {
  if (typeOf(file).startsWith("video/")) {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.src = URL.createObjectURL(file);
    try {
      await new Promise<void>((done, fail) => {
        video.onloadeddata = () => done();
        video.onerror = () => fail(new Error("unreadable"));
      });
      video.currentTime = Math.min(1, video.duration / 2 || 0);
      await new Promise<void>((done) => (video.onseeked = () => done()));
      return { image: video, width: video.videoWidth, height: video.videoHeight };
    } catch {
      return undefined;
    } finally {
      setTimeout(() => URL.revokeObjectURL(video.src), 1000);
    }
  }
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    return { image: bitmap, width: bitmap.width, height: bitmap.height };
  } catch {
    return undefined;
  }
}

async function thumb(
  pic: { image: CanvasImageSource; width: number; height: number },
  edge: number,
  quality: number,
): Promise<Uint8Array | undefined> {
  const scale = Math.min(1, edge / Math.max(pic.width, pic.height));
  const w = Math.max(1, Math.round(pic.width * scale));
  const h = Math.max(1, Math.round(pic.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext("2d")?.drawImage(pic.image, 0, 0, w, h);
  const blob = await canvas.convertToBlob({ type: "image/webp", quality }).catch(() => undefined);
  return blob ? new Uint8Array(await blob.arrayBuffer()) : undefined;
}

async function sha256(file: File): Promise<string> {
  // Whole-file digests are fine for photos; a very big video is read once more.
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface AddResult {
  added: number;
  copies: number;
  failed: string[];
}

/**
 * Adds files to a library encrypted on this device. `known` are the hashes of photos it has
 * (encrypted ones, from the index) to skip copies.
 */
export async function addEncrypted(
  library: number,
  files: File[],
  known: Set<string>,
  onProgress: (done: number, name: string) => void = () => {},
): Promise<AddResult> {
  const result: AddResult = { added: 0, copies: 0, failed: [] };
  const { recipients } = await post<{ recipients: string[] }>(`/api/photos/${library}/recipients`);
  let done = 0;
  for (const file of files) {
    onProgress(done, file.name);
    try {
      const hash = await sha256(file);
      if (known.has(hash)) {
        result.copies++;
        continue;
      }
      const type = typeOf(file);
      const kind = type.startsWith("video/") ? "video" : "photo";
      const head = new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer());
      const taken = type === "image/jpeg" ? exifTaken(head) : undefined;
      const pic = await picture(file);
      const s = pic ? await thumb(pic, 512, 0.72) : undefined;
      const l = pic && kind === "photo" ? await thumb(pic, 2048, 0.82) : undefined;
      const at = new Date().toISOString();
      const photo: Omit<EncryptedPhoto, "id"> = {
        v: 1,
        kind,
        // Without a date it waits in Undated, as on the server: a file's own time is only a guess.
        area: taken ? "library" : "undated",
        name: file.name,
        type,
        size: file.size,
        record: {
          sha256: hash,
          originalName: file.name,
          ...(taken
            ? { taken, dateSource: "exif", dateConfidence: "high" }
            : {
                dateConfidence: "none",
                dateGuess: new Date(file.lastModified || Date.now()).toISOString(),
                dateGuessSource: "mtime",
              }),
          origin: "unknown",
          role: "original",
          ...(pic ? { width: pic.width, height: pic.height } : {}),
          subjects: [],
          albums: [],
          provenance: [{ source: "browser", at }],
          tags: kind === "video" ? ["video"] : [],
        },
      };
      const id = newId();
      const sealing = await SealingFile.start(
        recipients,
        file.size,
        async (a, z) => new Uint8Array(await file.slice(a, z).arrayBuffer()),
      );
      const source = {
        name: `${id}.age`,
        size: sealing.size,
        lastModified: file.lastModified,
        slice: (a: number, z: number) => sealing.slice(a, z),
      };
      const info = await upload(source, await createUpload(source), () => {});
      await post(`/api/photos/${library}/encrypted`, {
        id,
        upload: info.id,
        json: b64(await encryptBytes(recipients, JSON.stringify({ ...photo, id }))),
        ...(s ? { s: b64(await encryptBytes(recipients, s)) } : {}),
        ...(l ? { l: b64(await encryptBytes(recipients, l)) } : {}),
      });
      known.add(hash);
      result.added++;
    } catch (e) {
      result.failed.push(`${file.name}: ${(e as Error).message}`);
    } finally {
      done++;
    }
  }
  onProgress(done, "");
  return result;
}
