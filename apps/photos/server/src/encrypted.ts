// Encrypted photos: outside the dated folders (whose names would give the date), each a set of
// age files for the library's recipients, which the server can write but not read:
//
//   encrypted/<id>.age          the photo or video, as it came
//   encrypted/<id>.json.age     what Allod knows about it (an EncryptedPhoto: its record and more)
//   .allod/encrypted/<id>.s.age, <id>.l.age   thumbnails (WebP), a cache
//   .allod/encrypted/index.age  the index the browser keeps of them all, a cache
//
// See "Photos" in spec/encryption.md.

import { createReadStream, createWriteStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { encryptBytes, encryptStream, isId, newId } from "@allod/seal";
import { readRecipients, writeAtomic } from "@allod/seal/node";
import type { PhotoRecord } from "./types.ts";

export const ENCRYPTED_DIR = "encrypted";
const CACHE = join(".allod", "encrypted");

/** What `<id>.json.age` holds. */
export interface EncryptedPhoto {
  v: 1;
  id: string;
  kind: "photo" | "video";
  /** Where it shows: the timeline, undated, or received (chats, downloads). */
  area: "library" | "undated" | "received";
  /** Its name as it came, and its media type. */
  name: string;
  type: string;
  size: number;
  record: PhotoRecord;
}

export interface EncryptedListing {
  id: string;
  /** Bytes of the encrypted photo. */
  size: number;
  /** When its details last changed (ISO): the browser's index is checked against it. */
  modified: string;
}

export type EncryptedPart = "file" | "json" | "s" | "l";

export class EncryptedPhotos {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  get dir(): string {
    return join(this.root, ENCRYPTED_DIR);
  }

  /** The file of a part of an encrypted photo; throws for an id that isn't one. */
  path(id: string, part: EncryptedPart): string {
    if (!isId(id)) throw new Error("not an encrypted photo");
    if (part === "file") return join(this.dir, `${id}.age`);
    if (part === "json") return join(this.dir, `${id}.json.age`);
    return join(this.root, CACHE, `${id}.${part}.age`);
  }

  get indexPath(): string {
    return join(this.root, CACHE, "index.age");
  }

  async recipients(): Promise<string[]> {
    return (await readRecipients(this.root)).map((r) => r.recipient);
  }

  /** Every encrypted photo there is (with its details file). */
  async list(): Promise<EncryptedListing[]> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const out: EncryptedListing[] = [];
    for (const name of names) {
      const m = /^([a-z2-7]{26})\.json\.age$/.exec(name);
      if (!m) continue;
      const id = m[1] as string;
      const [json, file] = await Promise.all([
        stat(join(this.dir, name)).catch(() => undefined),
        stat(this.path(id, "file")).catch(() => undefined),
      ]);
      if (!json || !file) continue;
      out.push({ id, size: file.size, modified: json.mtime.toISOString() });
    }
    return out;
  }

  async count(): Promise<number> {
    return (await this.list()).length;
  }

  /**
   * Encrypts a photo as it comes in (the server only writes, it can't read back): the file from
   * `source` (removed after), its details, its thumbnails. Answers its id.
   */
  async seal(
    source: string,
    photo: Omit<EncryptedPhoto, "v" | "id">,
    thumbs: { s?: Uint8Array; l?: Uint8Array },
  ): Promise<string> {
    const recipients = await this.recipients();
    if (!recipients.length) throw new Error("this library has nobody to encrypt for");
    const id = newId();
    await mkdir(this.dir, { recursive: true });
    await mkdir(join(this.root, CACHE), { recursive: true });
    const target = this.path(id, "file");
    const part = `${target}.part`;
    try {
      const sealed = await encryptStream(
        recipients,
        Readable.toWeb(createReadStream(source)) as ReadableStream<Uint8Array>,
      );
      await pipeline(Readable.fromWeb(sealed as never), createWriteStream(part, { flags: "wx" }));
      await rename(part, target);
      for (const size of ["s", "l"] as const) {
        const bytes = thumbs[size];
        if (bytes) await writeAtomic(this.path(id, size), await encryptBytes(recipients, bytes));
      }
      // The details last: a photo is there once they are.
      const details: EncryptedPhoto = { v: 1, id, ...photo };
      await writeAtomic(
        this.path(id, "json"),
        await encryptBytes(recipients, JSON.stringify(details)),
      );
    } catch (error) {
      await this.remove(id);
      await rm(part, { force: true });
      throw error;
    }
    await rm(source, { force: true });
    return id;
  }

  /**
   * Stores a photo encrypted in the browser: the encrypted file (moved from `source`), and its
   * encrypted details and thumbnails as they came. Each must be an age file.
   */
  async put(
    id: string,
    source: string,
    parts: { json: Uint8Array; s?: Uint8Array; l?: Uint8Array },
  ): Promise<void> {
    if (!isId(id)) throw new Error("not an encrypted photo");
    for (const bytes of [parts.json, parts.s, parts.l])
      if (bytes && !looksLikeAge(bytes)) throw new Error("not an encrypted file");
    if (!(await isAgeFile(source))) throw new Error("not an encrypted file");
    if (await lstat(this.path(id, "json")).catch(() => undefined))
      throw new Error("that photo is there already");
    await mkdir(this.dir, { recursive: true });
    await mkdir(join(this.root, CACHE), { recursive: true });
    await rename(source, this.path(id, "file")).catch(async () => {
      await copyFile(source, this.path(id, "file"));
      await rm(source, { force: true });
    });
    if (parts.s) await writeAtomic(this.path(id, "s"), parts.s);
    if (parts.l) await writeAtomic(this.path(id, "l"), parts.l);
    await writeAtomic(this.path(id, "json"), parts.json);
  }

  /** Replaces an encrypted photo's details (the browser changed something). */
  async putDetails(id: string, json: Uint8Array): Promise<void> {
    if (!looksLikeAge(json)) throw new Error("not an encrypted file");
    if (!(await lstat(this.path(id, "file")).catch(() => undefined)))
      throw new Error("no such photo");
    await writeAtomic(this.path(id, "json"), json);
  }

  /** Removes an encrypted photo for good. */
  async remove(id: string): Promise<void> {
    for (const part of ["json", "file", "s", "l"] as const)
      await rm(this.path(id, part), { force: true });
  }

  async readIndex(): Promise<Uint8Array | undefined> {
    return readFile(this.indexPath).then(
      (b) => new Uint8Array(b),
      () => undefined,
    );
  }

  async writeIndex(bytes: Uint8Array): Promise<void> {
    if (!looksLikeAge(bytes)) throw new Error("not an encrypted file");
    await mkdir(join(this.root, CACHE), { recursive: true });
    await writeAtomic(this.indexPath, bytes);
  }
}

const MAGIC = "age-encryption.org/v1\n";
function looksLikeAge(bytes: Uint8Array): boolean {
  return new TextDecoder().decode(bytes.subarray(0, MAGIC.length)) === MAGIC;
}
async function isAgeFile(path: string): Promise<boolean> {
  const handle = await open(path, "r").catch(() => undefined);
  if (!handle) return false;
  try {
    const buf = new Uint8Array(MAGIC.length);
    await handle.read(buf, 0, MAGIC.length, 0);
    return looksLikeAge(buf);
  } finally {
    await handle.close();
  }
}

/** Whether the library encrypts what comes in (allod.toml: [encryption] everything = true). */
export function encryptsEverything(raw: Record<string, unknown>): boolean {
  const section = raw.encryption;
  return (
    typeof section === "object" &&
    section !== null &&
    (section as Record<string, unknown>).everything === true
  );
}

export { newId as newEncryptedId };

const TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
  dng: "image/x-adobe-dng",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  "3gp": "video/3gpp",
};

/** A media type for a file name ("" if not known). */
export function mediaTypeOf(name: string): string {
  return TYPES[name.toLowerCase().split(".").at(-1) ?? ""] ?? "";
}
