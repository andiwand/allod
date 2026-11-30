// Encrypted photos in the browser: their details opened with the device's key, kept in an index
// (encrypted on the server, one file to open) and merged into the gallery while unlocked.
// Thumbnails and files are decrypted by the service worker (or, without one, in the page). See
// "Photos" in spec/encryption.md.

import {
  decryptBytes,
  encryptBytes,
  type NameDetails,
  type NameLine,
  newEntryKey,
  newId,
  openEntryKey,
  openName,
  sealedStreamUrl,
  sealName,
} from "@allod/seal";
import { decryptsOnServer, get, post, put, seal, sealIdentity } from "@allod/web-ui";
import type { GalleryItem, PhotoRecord } from "./types.ts";

/** What an encrypted photo's details file holds (see apps/photos/server/src/encrypted.ts). */
export interface EncryptedPhoto {
  v: 1;
  id: string;
  kind: "photo" | "video";
  area: "library" | "undated" | "received";
  name: string;
  type: string;
  size: number;
  record: PhotoRecord & { pair?: string; dateConfidence?: string; origin?: string; role?: string };
  /** What the model saw (made while the server held the key): its search vector, int8. */
  look?: { model: string; vector: string };
}

interface Listing {
  id: string;
  size: number;
  modified: string;
}

interface IndexFile {
  v: 1;
  photos: Record<string, { modified: string; photo: EncryptedPhoto }>;
}

export interface EncryptedAlbum {
  id: string;
  name: string;
  count: number;
  cover?: string;
  /** When its newest and first photo were taken (ms), by the photos with a date. */
  newest: number;
  oldest?: number;
}

export const encrypted = $state({
  library: 0,
  /** How many encrypted photos the library has (known while locked too). */
  count: 0,
  /** Opened (unlocked) and merged into the gallery. */
  items: [] as GalleryItem[],
  albums: [] as EncryptedAlbum[],
  loading: false,
  error: "",
  /** Bumped when the items change, for views to reload. */
  version: 0,
});

const photos = new Map<string, EncryptedPhoto>();
const pathOf = (id: string) => `encrypted/${id}`;
export const isEncryptedPath = (path: string) => path.startsWith("encrypted/");
const idOf = (path: string) => path.slice("encrypted/".length);
const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};

/** The details of an encrypted photo shown (by its gallery path). */
export function encryptedPhoto(path: string): EncryptedPhoto | undefined {
  return photos.get(idOf(path));
}

const ms = (iso: string | undefined) => (iso ? Date.parse(iso) || 0 : 0);

function itemOf(p: EncryptedPhoto): GalleryItem {
  const r = p.record;
  return {
    path: pathOf(p.id),
    sha256: r.sha256 ?? p.id,
    ...(r.taken ? { taken: r.taken } : {}),
    sortMs: ms(r.taken) || ms(r.dateGuess),
    kind: p.kind,
    area: p.area,
    origin: r.origin ?? "unknown",
    confidence: r.dateConfidence ?? "none",
    role: r.role ?? "original",
    ...(r.pair ? { pair: r.pair } : {}),
    albums: r.albums ?? [],
    ...(r.width ? { width: r.width } : {}),
    ...(r.height ? { height: r.height } : {}),
    tags: r.tags ?? [],
    encrypted: true,
  };
}

async function fetchBytes(url: string): Promise<Uint8Array | undefined> {
  const res = await fetch(url, { credentials: "same-origin" });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** The newest load: an older one (from before an unlock or a switch) changes nothing. */
let generation = 0;

/**
 * Loads the library's encrypted photos: how many there are, and (unlocked) their details, from
 * the index and from what is new or changed since; the index is written back when it changed.
 */
export function loadEncrypted(library: number): Promise<void> {
  if (encrypted.library !== library) {
    encrypted.library = library;
    encrypted.items = [];
    encrypted.albums = [];
    encrypted.count = 0;
    photos.clear();
  }
  return load(library, ++generation);
}

async function load(library: number, gen: number): Promise<void> {
  const stale = () => gen !== generation || encrypted.library !== library;
  encrypted.loading = true;
  encrypted.error = "";
  try {
    const listed = (await get<{ items: Listing[] }>(`/api/photos/${library}/encrypted`)).items;
    if (stale()) return;
    encrypted.count = listed.length;
    const identity = seal.locked ? undefined : await sealIdentity();
    if (stale()) return;
    if (!identity) {
      encrypted.items = [];
      encrypted.albums = [];
      photos.clear();
      return;
    }
    // The index: one file to open; then what is missing or newer.
    let index: IndexFile = { v: 1, photos: {} };
    const sealed = await fetchBytes(`/api/photos/${library}/encrypted-index`);
    if (sealed) {
      try {
        index = JSON.parse(new TextDecoder().decode(await decryptBytes(identity, sealed)));
      } catch {}
    }
    let changed = false;
    const there = new Set(listed.map((l) => l.id));
    for (const id of Object.keys(index.photos))
      if (!there.has(id)) {
        delete index.photos[id];
        changed = true;
      }
    for (const l of listed) {
      if (index.photos[l.id]?.modified === l.modified) continue;
      const bytes = await fetchBytes(`/api/photos/${library}/encrypted/${l.id}/json`);
      if (!bytes) continue;
      try {
        const photo = JSON.parse(new TextDecoder().decode(await decryptBytes(identity, bytes)));
        if (photo?.v === 1 && photo.record) {
          index.photos[l.id] = { modified: l.modified, photo };
          changed = true;
        }
      } catch {}
    }
    if (stale()) return;
    // The same photo encrypted twice (an import the server couldn't check against encrypted
    // ones): the first one stays, with the albums of all; the others go.
    if (await dropCopies(library, index)) changed = true;
    if (stale()) return;
    photos.clear();
    for (const [id, { photo }] of Object.entries(index.photos)) photos.set(id, photo);
    encrypted.items = [...photos.values()].map(itemOf);
    await loadAlbums(library, identity);
    encrypted.version++;
    if (changed) await saveIndex(library, index).catch(() => {});
  } catch (e) {
    if (!stale()) encrypted.error = (e as Error).message;
  } finally {
    if (!stale()) encrypted.loading = false;
  }
}

/** Removes copies among encrypted photos (same content); answers whether any went. */
async function dropCopies(library: number, index: IndexFile): Promise<boolean> {
  const first = new Map<string, string>();
  const copies: [keep: string, drop: string][] = [];
  const order = Object.entries(index.photos).sort((a, b) =>
    a[1].modified.localeCompare(b[1].modified),
  );
  for (const [id, { photo }] of order) {
    const sha = photo.record.sha256;
    if (!sha) continue;
    const keep = first.get(sha);
    if (keep) copies.push([keep, id]);
    else first.set(sha, id);
  }
  if (!copies.length) return false;
  let dropped = false;
  for (const [keep, drop] of copies) {
    const kept = index.photos[keep];
    const gone = index.photos[drop];
    if (!kept || !gone) continue;
    const albums = [
      ...new Set([...(kept.photo.record.albums ?? []), ...(gone.photo.record.albums ?? [])]),
    ];
    try {
      if (albums.length !== (kept.photo.record.albums ?? []).length) {
        const next = { ...kept.photo, record: { ...kept.photo.record, albums } };
        const bytes = await encryptBytes(await encryptFor(library), JSON.stringify(next));
        await put(`/api/photos/${library}/encrypted/${keep}/json`, { json: b64(bytes) });
        kept.photo = next;
      }
      const res = await fetch(
        `/api/photos/${library}/item?path=${encodeURIComponent(`encrypted/${drop}`)}`,
        {
          method: "DELETE",
          headers: { "x-allod": "1" },
          credentials: "same-origin",
        },
      );
      if (!res.ok) continue;
      delete index.photos[drop];
      encrypted.count = Math.max(0, encrypted.count - 1);
      dropped = true;
    } catch {
      // Someone who may only look: the copies stay until the owner unlocks.
    }
  }
  return dropped;
}

let recipients: Promise<string[]> | undefined;
let recipientsOf = 0;
function encryptFor(library: number): Promise<string[]> {
  if (recipientsOf !== library) recipients = undefined;
  recipientsOf = library;
  recipients ??= post<{ recipients: string[] }>(`/api/photos/${library}/recipients`).then(
    (r) => r.recipients,
  );
  recipients.catch(() => (recipients = undefined));
  return recipients;
}

async function saveIndex(library: number, index: IndexFile): Promise<void> {
  const bytes = await encryptBytes(await encryptFor(library), JSON.stringify(index));
  await put(`/api/photos/${library}/encrypted-index`, { index: b64(bytes) });
}

// ---------- encrypted albums ----------

const albumKeys = new Map<string, Promise<Uint8Array>>();
const albumNames = new Map<string, NameDetails>();

async function loadAlbums(library: number, identity: string): Promise<void> {
  const lines = (await get<{ lines: NameLine[] }>(`/api/photos/${library}/encrypted-albums`)).lines;
  for (const line of lines) {
    let key = albumKeys.get(line.k);
    if (!key) {
      key = fetchBytes(`/api/photos/${library}/key/${line.k}`).then((file) => {
        if (!file) throw new Error("a key is missing");
        return openEntryKey(identity, file);
      });
      albumKeys.set(line.k, key);
    }
    try {
      albumNames.set(line.id, openName(await key, line));
    } catch {}
  }
  const albums: EncryptedAlbum[] = [];
  for (const [id, d] of albumNames) {
    const members = encrypted.items.filter((i) => i.albums.includes(`#${id}`));
    albums.push({
      id,
      name: d.name,
      count: members.length,
      ...(members[0] ? { cover: members[0].path } : {}),
      ...albumSpan(members),
    });
  }
  encrypted.albums = albums.sort((a, b) => b.newest - a.newest);
}

/** An encrypted album's name, for an album path "#<id>". */
export function encryptedAlbumName(album: string): string | undefined {
  return album.startsWith("#") ? albumNames.get(album.slice(1))?.name : undefined;
}

/** Seals an album's name for encrypting it (the key is stored with the library). */
export async function sealAlbumName(library: number, name: string): Promise<NameLine> {
  const entry = await newEntryKey(await encryptFor(library));
  await post(`/api/photos/${library}/key`, { k: entry.k, file: b64(entry.file) });
  albumKeys.set(entry.k, Promise.resolve(entry.key));
  return sealName(
    entry,
    newId(),
    { name, type: "", size: 0, modified: new Date().toISOString() },
    true,
  );
}

/**
 * Moves encrypted photos from a plain album into an encrypted one ("#<id>"): their details are
 * sealed again here (the server can't change them). Answers how many moved.
 */
export async function moveIntoAlbum(library: number, from: string, to: string): Promise<number> {
  const recipientsNow = await encryptFor(library);
  let moved = 0;
  for (const p of photos.values()) {
    if (!p.record.albums?.includes(from)) continue;
    const next: EncryptedPhoto = {
      ...p,
      record: {
        ...p.record,
        albums: [...new Set(p.record.albums.map((a) => (a === from ? to : a)))],
      },
    };
    const bytes = await encryptBytes(recipientsNow, JSON.stringify(next));
    await put(`/api/photos/${library}/encrypted/${p.id}/json`, { json: b64(bytes) });
    photos.set(p.id, next);
    moved++;
  }
  if (moved) {
    encrypted.items = [...photos.values()].map(itemOf);
    encrypted.version++;
  }
  return moved;
}

// ---------- what the gallery shows ----------

/** The encrypted items a view shows: by area, album and tag, as the server filters plain ones. */
export function encryptedFor(query: {
  area?: string | undefined;
  album?: string | undefined;
  tag?: string | undefined;
}): GalleryItem[] {
  // Of a pair (Live Photo, RAW + JPEG, an edit) the gallery shows one, as for plain photos.
  const ORDER = ["original", "edited", "raw", "live-video"];
  const rank = (i: GalleryItem) => {
    const r = ORDER.indexOf(i.role);
    return r < 0 ? ORDER.length : r;
  };
  const best = new Map<string, GalleryItem>();
  for (const i of encrypted.items) {
    if (!i.pair) continue;
    const b = best.get(i.pair);
    if (!b || rank(i) < rank(b)) best.set(i.pair, i);
  }
  return encrypted.items.filter(
    (i) =>
      (!i.pair || best.get(i.pair) === i) &&
      (!query.area || i.area === query.area) &&
      (!query.album || i.albums.includes(query.album)) &&
      (!query.tag || (i.tags ?? []).includes(query.tag)),
  );
}

const SEARCH_FLOOR = 0.24;
const SEARCH_SPREAD = 0.06;

/**
 * Encrypted photos that look like a search's words: their vectors (in their details) against
 * the words' vector the server sent, as the server ranks plain photos.
 */
export function encryptedMatches(query: { model: string; vector: string }): GalleryItem[] {
  const q = Uint8Array.from(atob(query.vector), (c) => c.charCodeAt(0));
  const words = new Float32Array(q.buffer, q.byteOffset, q.byteLength / 4);
  const scored: { item: GalleryItem; score: number }[] = [];
  for (const item of encryptedFor({})) {
    const look = photos.get(idOf(item.path))?.look;
    if (!look || look.model !== query.model) continue;
    const bytes = Uint8Array.from(atob(look.vector), (c) => c.charCodeAt(0));
    const v = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let dot = 0;
    for (let i = 0; i < Math.min(v.length, words.length); i++)
      dot += (v[i] as number) * (words[i] as number);
    const score = dot / 127;
    if (score >= SEARCH_FLOOR) scored.push({ item, score });
  }
  const best = Math.max(0, ...scored.map((s) => s.score));
  return scored.filter((s) => s.score >= best - SEARCH_SPREAD).map((s) => s.item);
}

/** The hashes of the encrypted photos opened (to skip copies when adding more). */
export function encryptedHashes(): Set<string> {
  return new Set([...photos.values()].map((p) => p.record.sha256).filter(Boolean));
}

/** Encrypted photos the model hasn't looked at yet (to ask the server while it holds the key). */
export function unlooked(model?: string): number {
  let n = 0;
  for (const p of photos.values())
    if (p.kind === "photo" && (!p.look || (model && p.look.model !== model))) n++;
  return n;
}

/** Forgets what was opened (on lock). */
export function forgetEncrypted(): void {
  photos.clear();
  albumNames.clear();
  albumKeys.clear();
  encrypted.items = [];
  encrypted.albums = [];
  encrypted.version++;
}

// ---------- addresses ----------

const hasWorker = () => typeof navigator !== "undefined" && !!navigator.serviceWorker?.controller;
const blobs = $state<Record<string, string>>({});
const making = new Set<string>();

/** A decrypted copy in the page (no service worker): made once, then its blob address. */
function inPage(url: string, type: string): string {
  const have = blobs[url];
  if (have) return have;
  if (!making.has(url)) {
    making.add(url);
    (async () => {
      const identity = await sealIdentity();
      const bytes = identity ? await fetchBytes(url) : undefined;
      if (!identity || !bytes) return;
      const plain = await decryptBytes(identity, bytes);
      blobs[url] = URL.createObjectURL(new Blob([plain as Uint8Array<ArrayBuffer>], { type }));
    })().catch(() => {});
  }
  return "";
}

function address(url: string, name: string, type: string, download = false): string {
  // Decrypting on the server (chosen when unlocking): it sends the plain bytes.
  if (decryptsOnServer()) return `${url}?decrypt=1${download ? "&download=1" : ""}`;
  if (hasWorker()) return sealedStreamUrl(url, name, type, { download });
  return inPage(url, type);
}

export function encryptedThumbUrl(lib: number, path: string, size: "s" | "l"): string {
  const id = idOf(path);
  return address(`/api/photos/${lib}/encrypted/${id}/${size}`, `${id}.webp`, "image/webp");
}

export function encryptedFileUrl(lib: number, path: string, download = false): string {
  const p = photos.get(idOf(path));
  const type = p?.type || (p?.kind === "video" ? "video/mp4" : "application/octet-stream");
  return address(
    `/api/photos/${lib}/encrypted/${idOf(path)}/file`,
    p?.name ?? `${idOf(path)}`,
    type,
    download,
  );
}

/** The pair (Live Photo video, RAW, edit) of an encrypted photo. */
export function encryptedPairOf(path: string): GalleryItem[] {
  const p = photos.get(idOf(path));
  const pair = p?.record.pair;
  if (!pair) return [];
  return encrypted.items.filter((i) => i.path !== path && i.pair === pair);
}

/** Removes an encrypted photo (with its pair) for good. */
export async function deleteEncrypted(library: number, path: string): Promise<string[]> {
  const targets = [path, ...encryptedPairOf(path).map((i) => i.path)];
  for (const t of targets)
    await fetch(`/api/photos/${library}/item?path=${encodeURIComponent(t)}`, {
      method: "DELETE",
      headers: { "x-allod": "1" },
      credentials: "same-origin",
    });
  for (const t of targets) photos.delete(idOf(t));
  encrypted.items = encrypted.items.filter((i) => !targets.includes(i.path));
  encrypted.count = Math.max(0, encrypted.count - targets.length);
  encrypted.version++;
  return targets;
}

/** An album's dates by its photos with a date; an undated one's guess counts only if none has. */
function albumSpan(members: GalleryItem[]): { newest: number; oldest?: number } {
  const dated = members.filter((m) => m.taken).map((m) => m.sortMs);
  if (!dated.length) return { newest: Math.max(0, ...members.map((m) => m.sortMs)) };
  return { newest: Math.max(...dated), oldest: Math.min(...dated) };
}
