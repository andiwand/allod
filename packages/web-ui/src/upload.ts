// Uploads in pieces, a few at once, resuming where the server says it is (after a dropped
// connection or a reload with the same file chosen again).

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
  /** Pieces past `received` there already (start, end exclusive): they arrive in any order. */
  ahead?: [number, number][];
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

type Piece = [number, number];

/**
 * Pieces on their way at once, over all uploads of the page. Each goes over a connection of its
 * own (over a VPN one connection is slow however fast the line is), and browsers open six to a
 * site: two stay for the rest of the page.
 */
const SLOTS = 4;
/** How far past the contiguous start pieces go (the server takes up to 256 MiB). */
const AHEAD = 128 * 1024 * 1024;

let free = SLOTS;
const queue: (() => void)[] = [];

/** Waits for a free slot; the function it gives frees it again. */
async function slot(): Promise<() => void> {
  if (free > 0) free--;
  else await new Promise<void>((resolve) => queue.push(resolve));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = queue.shift();
    if (next) next();
    else free++;
  };
}

/** `received` and the pieces past it, with `more` added: what joins up moves `received` on. */
export function joinPieces(
  received: number,
  ahead: readonly Piece[],
  more: readonly Piece[],
): { received: number; ahead: Piece[] } {
  const pieces = [...ahead, ...more].map((p): Piece => [p[0], p[1]]).sort((a, b) => a[0] - b[0]);
  const merged: Piece[] = [];
  for (const [a, b] of pieces) {
    const last = merged.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  while (merged[0] && merged[0][0] <= received) {
    received = Math.max(received, (merged.shift() as Piece)[1]);
  }
  return { received, ahead: merged };
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/**
 * Sends the rest of `file` to the upload `info`, from where the server is: a few pieces at once,
 * each tried again on its own after a dropped connection. `onProgress` gets the bytes there.
 */
export async function upload(
  file: UploadSource,
  info: UploadInfo,
  onProgress: (received: number) => void,
  signal?: AbortSignal,
): Promise<UploadInfo> {
  let current: UploadInfo = { ...info, ahead: info.ahead ?? [] };
  // One piece failing for good stops the others.
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  let failure: unknown;
  let next = current.received;
  const again: Piece[] = [];
  const tries = new Map<number, number>();
  // Wakes the pieces waiting for others to arrive first.
  let waiting: (() => void)[] = [];
  const changed = () => {
    for (const wake of waiting) wake();
    waiting = [];
  };
  const someChange = () =>
    new Promise<void>((resolve) => {
      waiting.push(resolve);
      stop.signal.addEventListener("abort", () => resolve(), { once: true });
    });

  const there = (a: number, b: number) =>
    b <= current.received || (current.ahead ?? []).some(([x, y]) => x <= a && b <= y);
  const arrived = () =>
    current.received + (current.ahead ?? []).reduce((sum, [a, b]) => sum + (b - a), 0);
  const learn = (from: UploadInfo, piece?: Piece) => {
    const joined = joinPieces(
      Math.max(current.received, from.received),
      [...(current.ahead ?? []), ...(from.ahead ?? [])],
      piece ? [piece] : [],
    );
    current = { ...from, ...joined };
  };

  /** The next piece to send, "wait" while the pieces before it are still on their way. */
  const take = (): Piece | "wait" | undefined => {
    while (again.length) {
      const piece = again.shift() as Piece;
      if (!there(piece[0], piece[1])) return piece;
    }
    while (next < file.size) {
      if (next >= current.received + AHEAD) return "wait";
      const piece: Piece = [next, Math.min(next + CHUNK, file.size)];
      next = piece[1];
      if (!there(piece[0], piece[1])) return piece;
    }
    return undefined;
  };

  const send = async ([start, end]: Piece) => {
    const res = await api<{ upload: UploadInfo }>(
      "PUT",
      `/api/uploads/${encodeURIComponent(current.id)}`,
      undefined,
      {
        headers: {
          "content-range": `bytes ${start}-${end - 1}/${file.size}`,
          // The file's own date: a hint for photos that carry none.
          "x-allod-modified": String(file.lastModified),
        },
        body: (await file.slice(start, end)) as BodyInit,
        signal: stop.signal,
      },
    );
    learn(res.upload, [start, end]);
  };

  const worker = async () => {
    while (!stop.signal.aborted) {
      const piece = take();
      if (piece === undefined) return;
      if (piece === "wait") {
        await someChange();
        continue;
      }
      const release = await slot();
      try {
        if (stop.signal.aborted) return;
        await send(piece);
        tries.delete(piece[0]);
        onProgress(arrived());
      } catch (error) {
        if (stop.signal.aborted || (error as Error).name === "AbortError") return;
        const status = error instanceof ApiError ? error.status : 0;
        const expected = Number(/expected offset (\d+)/i.exec((error as Error).message)?.[1]);
        if (status === 409 && Number.isFinite(expected)) {
          // The server is elsewhere: past this piece (it came), or not yet near it (wait).
          if (expected > current.received) learn({ ...current, received: expected });
          if (!there(piece[0], piece[1])) {
            again.push(expected > piece[0] ? [expected, piece[1]] : piece);
            release();
            await Promise.race([someChange(), sleep(1000, stop.signal)]);
          }
          continue;
        }
        if (status >= 400 && status < 500 && status !== 408 && status !== 409) {
          failure = error;
          stop.abort();
          return;
        }
        // A dropped connection, a busy server, or a piece still being written (409): try again,
        // a little later each time.
        const tried = (tries.get(piece[0]) ?? 0) + 1;
        tries.set(piece[0], tried);
        if (tried > 8) {
          failure = error;
          stop.abort();
          return;
        }
        again.push(piece);
        release();
        await sleep(Math.min(30_000, 1000 * 2 ** tried), stop.signal);
      } finally {
        release();
        changed();
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: SLOTS }, worker));
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  if (signal?.aborted) throw new DOMException("cancelled", "AbortError");
  if (failure) throw failure;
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
