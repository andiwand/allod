// Uploads in chunks, resuming where the server says it is (after a dropped connection or a
// reload with the same file chosen again).

import { ApiError, api, post } from "./api.ts";

const CHUNK = 8 * 1024 * 1024;

/**
 * What can be uploaded: a File, or something made while it goes (an encrypted file: its pieces
 * made from the plain file's as they are sent).
 */
export interface UploadSource {
  readonly name: string;
  readonly size: number;
  readonly lastModified: number;
  slice(start: number, end: number): Blob | Promise<Uint8Array | Blob>;
}

export interface UploadInfo {
  id: string;
  name: string;
  /** For a link of unknown size: 0 until it is all there. */
  size: number;
  received: number;
  /** Fetched by the server from this link. */
  url?: string | null;
  /** Why fetching the link stopped. */
  error?: string | null;
  /** The server is fetching the link now. */
  fetching?: boolean;
  /** A link paused by the user. */
  paused?: boolean;
  /** Out of the import page's batch since (imported, or set aside); kept until `expiresAt`. */
  doneAt?: string | null;
  /** When the server removes it; null: when the user does. */
  expiresAt?: string | null;
  /** A file of a dropped folder: the folders it was in. */
  folder?: string;
}

/** Announces an upload; the server checks the quota here. `folder`: where it was in a dropped folder. */
export async function createUpload(file: UploadSource, folder = ""): Promise<UploadInfo> {
  return (
    await post<{ upload: UploadInfo }>("/api/uploads", {
      name: file.name,
      size: file.size,
      ...(folder ? { folder } : {}),
    })
  ).upload;
}

/** Sends the rest of `file` to the upload `info`, from where the server is. */
export async function upload(
  file: UploadSource,
  info: UploadInfo,
  onProgress: (received: number) => void,
  signal?: AbortSignal,
): Promise<UploadInfo> {
  let current = info;
  let offset = info.received;
  let failures = 0;
  while (offset < file.size) {
    if (signal?.aborted) throw new DOMException("cancelled", "AbortError");
    const end = Math.min(offset + CHUNK, file.size) - 1;
    try {
      const res = await api<{ upload: UploadInfo }>(
        "PUT",
        `/api/uploads/${encodeURIComponent(current.id)}`,
        undefined,
        {
          headers: {
            "content-range": `bytes ${offset}-${end}/${file.size}`,
            // The file's own date: a hint for photos that carry none.
            "x-allod-modified": String(file.lastModified),
          },
          body: (await file.slice(offset, end + 1)) as BodyInit,
          ...(signal ? { signal } : {}),
        },
      );
      current = res.upload;
      offset = current.received;
      failures = 0;
      onProgress(offset);
    } catch (error) {
      if ((error as Error).name === "AbortError") throw error;
      if (error instanceof ApiError && error.status === 409) {
        // The server has a different offset: continue from there.
        const expected = Number(/expected offset (\d+)/i.exec(error.message)?.[1]);
        if (Number.isFinite(expected)) {
          offset = expected;
          continue;
        }
      }
      if (
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 409
      )
        throw error;
      // A dropped connection, a busy server, or a chunk still being written (409): try again.
      failures++;
      if (failures > 8) throw error;
      // Wait a little longer each time, then ask again.
      await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** failures)));
    }
  }
  return current;
}

export interface Sample {
  offset: number;
  length: number;
  sha256: string;
}

const SAMPLE = 1024 * 1024;

/**
 * A few pieces of a file (start, middle, end) by their SHA-256: enough to tell the same file
 * uploaded before from another of the same name and size, without reading gigabytes. Undefined
 * where the browser can't hash (a page not served over HTTPS).
 */
export async function samplesOf(file: UploadSource): Promise<Sample[] | undefined> {
  if (!globalThis.crypto?.subtle) return undefined;
  const offsets = [...new Set([0, Math.floor(file.size / 2), Math.max(0, file.size - SAMPLE)])];
  const samples: Sample[] = [];
  for (const offset of offsets) {
    const end = Math.min(file.size, offset + SAMPLE);
    const part = await file.slice(offset, end);
    const bytes = part instanceof Blob ? await part.arrayBuffer() : part;
    const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    samples.push({ offset, length: end - offset, sha256 });
  }
  return samples;
}

/** Whether an upload on the server is this file (by its samples). */
export async function sameUpload(id: string, file: UploadSource): Promise<boolean> {
  const samples = await samplesOf(file).catch(() => undefined);
  if (!samples) return false;
  const res = await post<{ same: boolean }>(`/api/uploads/${encodeURIComponent(id)}/same`, {
    samples,
  }).catch(() => ({ same: false }));
  return res.same;
}
