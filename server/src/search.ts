// One search across the apps: photos (by what is in them, and album names), mail, messages, and
// files (names and the text of documents). Each app answers a few of its best; the web app shows
// them together and leads into each app's own search for more. See "Search and AI" in PLAN.md.

import { createHash } from "node:crypto";
import { createReadStream, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDocument, TextReader } from "@allod/documents-server";
import { type FileHit, FileIndex, FileSpace, ITEMS_FILE, type Places } from "@allod/files-server";
import type { GalleryItem } from "@allod/photos-server";
import { NAMES_FILE } from "@allod/seal";
import type { Context } from "./context.ts";
import type { Request, Router } from "./http.ts";
import type { Library, User } from "./state.ts";
import { TreeWatch } from "./watch.ts";

/** Text files are read as they are; other documents through the renderer. */
const PLAIN = /\.(txt|text|md|markdown|csv)$/i;
const MAX_DOCUMENT = 50 * 1024 * 1024;

/** A Files place's index, and whether it still says what is there. */
interface PlaceIndex {
  index: FileIndex;
  root: string;
  /** Tells when something in the place changes, so it isn't read again on a timer. */
  watch: TreeWatch;
  /** Something changed since the last reading began (or it wasn't read since the start). */
  stale: boolean;
  /** Read since the server started: reading it again is quick. */
  read: boolean;
  run?: Promise<void>;
  /** Being written down after a reading (see `noteFiles`): waited for when the server stops. */
  noting?: Promise<void>;
  closed?: true;
}
const indexes = new Map<number, PlaceIndex>();

const indexPath = (ctx: Pick<Context, "configDir">, libraryId: number) =>
  join(ctx.configDir, "cache", `files-${libraryId}.sqlite`);

function removeIndex(path: string): void {
  for (const end of ["", "-wal", "-shm"]) rmSync(`${path}${end}`, { force: true });
}

/**
 * A Files place's index: a cache on the config disk (looking at it leaves the data disks asleep),
 * kept in step by watching the folder.
 */
function placeIndex(ctx: Context, lib: Pick<Library, "id" | "path">): PlaceIndex {
  let place = indexes.get(lib.id);
  // The library was given another folder.
  if (place && place.root !== lib.path) {
    closePlace(place);
    place = undefined;
  }
  if (!place) {
    // Where it was before 0.26, on the data disk.
    removeIndex(join(ctx.dataDir, ".cache", "search", `files-${lib.id}.sqlite`));
    const made: PlaceIndex = {
      index: new FileIndex(indexPath(ctx, lib.id), lib.path),
      root: lib.path,
      stale: true,
      read: false,
      watch: new TreeWatch([lib.path], {
        onChange: () => {
          made.stale = true;
        },
        onFail: (error) => ctx.log(`files ${lib.path}: watching stopped (${error.message})`),
        // Hidden names don't show, but for labels and the names of encrypted items.
        skip: (name) => name.startsWith(".") && name !== ITEMS_FILE && name !== NAMES_FILE,
      }),
    };
    place = made;
    indexes.set(lib.id, place);
  }
  return place;
}

function closePlace(place: PlaceIndex): void {
  place.closed = true;
  place.watch.close();
  place.index.close();
}

/** Something changed in a place: its index is read again when it is next looked at. */
export function staleFileIndex(libraryId: number): void {
  const place = indexes.get(libraryId);
  if (place) place.stale = true;
}

/** The library is gone: its index goes too. */
export function dropFileIndex(ctx: Context, libraryId: number): void {
  const place = indexes.get(libraryId);
  if (place) closePlace(place);
  indexes.delete(libraryId);
  removeIndex(indexPath(ctx, libraryId));
}

export async function closeFileIndexes(): Promise<void> {
  const places = [...indexes.values()];
  for (const p of places) closePlace(p);
  indexes.clear();
  void textReader?.close();
  textReader = undefined;
  await Promise.all(places.map((p) => p.noting?.catch(() => {})));
}

/**
 * Documents are read for the index in a thread of their own: a folder read for the first time
 * would otherwise hold up every request (the renderer works synchronously), and keep documents
 * people open waiting behind hundreds of others.
 */
let textReader: TextReader | undefined;

/** A document's text for the index. */
export function textFor(_ctx: Context) {
  return async (abs: string, name: string, size: number): Promise<string | undefined> => {
    if (!isDocument(name) || size > MAX_DOCUMENT) return undefined;
    if (PLAIN.test(name)) return (await readFile(abs, "utf8")).slice(0, 200_000);
    textReader ??= new TextReader();
    return textReader.text(new Uint8Array(await readFile(abs)), name);
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Without watching (too many folders, a system that can't), read again after two minutes. */
const REFRESH_AFTER = 2 * 60_000;

async function sha256(path: string, place: PlaceIndex): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    if (place.closed) throw new Error("closed");
    hash.update(chunk);
  }
  return hash.digest("hex");
}

/** Notes how files with labels (or else something said of them) are now, to know them again. */
async function noteFiles(place: PlaceIndex): Promise<void> {
  const space = new FileSpace(place.root, { writable: true });
  for (const { path, size, modified, hash } of place.index.unnoted()) {
    if (place.closed) return;
    const sha = hash
      ? await space
          .file(path)
          .then((abs) => sha256(abs, place))
          .catch(() => undefined)
      : undefined;
    if (place.closed) return;
    if (hash && !sha) continue;
    await space.noteFile(path, { size, modified, ...(sha ? { sha256: sha } : {}) }).catch(() => {});
  }
}

/** Reads the place again, until nothing changed while it was read. */
function readPlace(ctx: Context, place: PlaceIndex): Promise<void> {
  place.run ??= (async () => {
    // From here on changes are told; those before are seen by the reading.
    await place.watch.ready;
    for (let n = 0; n < 5; n++) {
      place.stale = false;
      await place.index.list(place.root).catch((error) => {
        place.stale = true;
        throw error;
      });
      place.read = true;
      // Files something else moved keep their labels.
      const space = new FileSpace(place.root, { writable: true });
      const hash = async (path: string) => {
        const abs = await space.file(path);
        return sha256(abs, place).catch(() => undefined);
      };
      for (const { from, to } of await place.index.moved((p) => hash(p).catch(() => undefined)))
        if (await space.followLabels(from, to).catch(() => false)) place.stale = true;
      // Where nothing can be written, two keep one id, and nothing is read again for it.
      for (const path of place.index.twins())
        if (await space.renewId(path).catch(() => false)) place.stale = true;
      if (!place.stale) break;
    }
    // Documents' text comes after, behind what is asked for.
    void place.index
      .readTexts(place.root, textFor(ctx))
      .then(() => {
        if (place.closed) return;
        place.noting = noteFiles(place);
        return place.noting;
      })
      .catch(() => {});
  })().finally(() => {
    delete place.run;
  });
  return place.run;
}

/**
 * A place's index, brought up to date when something changed: waited for a few seconds (a big
 * folder read for the first time is still being read after: `reading`). `texts`: documents' text
 * too. Without `wait`, a place not read since the server started answers what was known;
 * `wait: "all"` waits however long the folders take (an import must not miss a file).
 */
export async function freshIndex(
  ctx: Context,
  lib: Pick<Library, "id" | "path">,
  options: { wait?: boolean | "all"; texts?: boolean } = {},
): Promise<{ index: FileIndex; reading: boolean }> {
  const place = placeIndex(ctx, lib);
  const { index } = place;
  const old = !place.watch.ok && Date.now() - index.lastRefresh > REFRESH_AFTER;
  const current = !place.stale && !old && !place.run;
  if (current && !options.texts) return { index, reading: false };
  const quick = place.read;
  const run = (current ? Promise.resolve() : readPlace(ctx, place))
    .then(() => (options.texts ? index.readTexts(place.root, textFor(ctx)) : undefined))
    // A folder that isn't there (an unmounted drive): what was known stays.
    .catch(() => {});
  if (options.wait === false && !quick) return { index, reading: index.lastRefresh === 0 };
  if (options.wait === "all") {
    await run;
    return { index, reading: false };
  }
  const done = await Promise.race([run.then(() => true), sleep(4000).then(() => false)]);
  return { index, reading: !done };
}

/**
 * Whether anything in a Files library has a label, as far as is known: it is only read for this if
 * it wasn't since the server started (labels given in Allod have it read, see the API).
 */
export async function hasLabels(ctx: Context, lib: Pick<Library, "id" | "path">): Promise<boolean> {
  const place = placeIndex(ctx, lib);
  // Not waited for: until it is, what was known before the server started counts.
  if (!place.read) await freshIndex(ctx, lib, { wait: false });
  return place.index.hasLabels();
}

/** Where things of a Files library are by their id, for its `FileSpace` (see "In several folders"). */
export function placesOf(ctx: Context, lib: Pick<Library, "id" | "path">): Places {
  return {
    paths: async (id, fresh) =>
      (fresh ? (await freshIndex(ctx, lib)).index : placeIndex(ctx, lib).index).pathsOf(id),
    folders: async (id) => placeIndex(ctx, lib).index.foldersShowing(id),
    foldersOf: async (path) => placeIndex(ctx, lib).index.foldersShowingFrom(path),
    note: (id, folder, shown) => placeIndex(ctx, lib).index.noteRef(id, folder, shown),
  };
}

interface Group<T> {
  library: { id: number; name: string };
  hits: T[];
}

export interface SearchResults {
  q: string;
  photos: (Group<GalleryItem> & {
    albums: { name: string; title: string; cover: string; count: number }[];
  })[];
  mail: Group<unknown>[];
  messages: Group<unknown>[];
  files: (Group<FileHit> & { reading: boolean })[];
  notes: Group<unknown>[];
  calendar: Group<unknown>[];
  contacts: Group<unknown>[];
}

/** Each app's search, a few of its best, side by side; an app that fails is left out. */
/**
 * Everything a user may read that matches. `identity`: the key the server holds for the session,
 * which opens encrypted mail.
 */
export async function searchAll(
  ctx: Context,
  user: User,
  q: string,
  identity?: string,
): Promise<SearchResults> {
  const libs = ctx.state.librariesFor(user.id);
  const out: SearchResults = {
    q,
    photos: [],
    mail: [],
    messages: [],
    files: [],
    notes: [],
    calendar: [],
    contacts: [],
  };
  const lower = q.toLowerCase();
  const words = lower.split(/\s+/).filter(Boolean);
  const matches = (...fields: (string | undefined)[]) => {
    const hay = fields.filter(Boolean).join("\n").toLowerCase();
    return words.every((w) => hay.includes(w));
  };
  const tasks: Promise<void>[] = [];
  let textVector: Promise<Float32Array> | undefined;
  for (const lib of libs) {
    const library = { id: lib.id, name: lib.name };
    if (lib.app === "photos") {
      tasks.push(
        (async () => {
          const photos = await ctx.photoLibrary(lib);
          const summary = photos.summary();
          const albums = summary.albums
            .map((a) => ({ ...a, title: a.title ?? a.name.split("/").at(-1) ?? a.name }))
            .filter(
              (a) => a.title.toLowerCase().includes(lower) || a.name.toLowerCase().includes(lower),
            )
            .slice(0, 6)
            .map((a) => ({ name: a.name, title: a.title, cover: a.cover, count: a.count }));
          let hits: GalleryItem[] = [];
          if (photos.searchable(ctx.vision.model).vectors > 0) {
            textVector ??= ctx.vision.text(q);
            hits = photos.search(await textVector, ctx.vision.model, 24).map((h) => h.item);
          }
          if (hits.length || albums.length) out.photos.push({ library, hits, albums });
        })(),
      );
    } else if (lib.app === "mail") {
      tasks.push(
        (async () => {
          const mail = await ctx.mailLibrary(lib);
          const view = identity ? await mail.unlock(identity) : undefined;
          const hits = mail.search(q, { limit: 8 }, view);
          if (hits.length) out.mail.push({ library, hits });
        })(),
      );
    } else if (lib.app === "messages") {
      tasks.push(
        (async () => {
          const archive = await ctx.messageLibrary(lib);
          const hits = await archive.search(q, 8, identity);
          if (hits.length) out.messages.push({ library, hits });
        })(),
      );
    } else if (lib.app === "calendar") {
      tasks.push(
        (async () => {
          // A year back and ahead; an event that repeats once, at its next time.
          const now = Date.now();
          const all = await ctx
            .calendarLibrary(lib)
            .occurrences(
              new Date(now - 365 * 86_400_000).toISOString(),
              new Date(now + 365 * 86_400_000).toISOString(),
            );
          const seen = new Set<string>();
          const hits = all
            .filter((e) => matches(e.summary, e.location, e.description))
            .sort(
              (a, b) => Math.abs(Date.parse(a.start) - now) - Math.abs(Date.parse(b.start) - now),
            )
            .filter((e) => !seen.has(e.uid) && seen.add(e.uid))
            .slice(0, 8);
          if (hits.length) out.calendar.push({ library, hits });
        })(),
      );
    } else if (lib.app === "contacts") {
      tasks.push(
        (async () => {
          const hits = (await ctx.contactsLibrary(lib).contacts())
            .filter((c) =>
              matches(
                c.fullName,
                c.org,
                ...c.emails.map((e) => e.value),
                ...c.phones.map((p) => p.value),
              ),
            )
            .slice(0, 8);
          if (hits.length) out.contacts.push({ library, hits });
        })(),
      );
    } else if (lib.app === "notes") {
      tasks.push(
        (async () => {
          const hits = await ctx.notesLibrary(lib).search(q, 8);
          if (hits.length) out.notes.push({ library, hits });
        })(),
      );
    } else if (lib.app === "files") {
      tasks.push(
        (async () => {
          const { index, reading } = await freshIndex(ctx, lib, { texts: true });
          const hits = index.search(q, 12);
          if (hits.length || reading) out.files.push({ library, hits, reading });
        })(),
      );
    }
  }
  await Promise.all(tasks.map((t) => t.catch(() => {})));
  return out;
}

export interface RecentResults {
  photos: Group<GalleryItem>[];
  files: (Group<FileHit> & { reading: boolean })[];
  notes: Group<unknown>[];
}

/**
 * What is new, for the home page: the newest photos of each library, the files changed last in
 * each place, the notes written in last. An app that fails is left out.
 */
export async function recentAll(ctx: Context, user: User): Promise<RecentResults> {
  const out: RecentResults = { photos: [], files: [], notes: [] };
  const tasks: Promise<void>[] = [];
  const libs = ctx.state.librariesFor(user.id);
  for (const lib of libs) {
    const library = { id: lib.id, name: lib.name };
    if (lib.app === "photos") {
      tasks.push(
        (async () => {
          const photos = await ctx.photoLibrary(lib);
          const hits = photos.items({ area: "library", primaryOnly: true, limit: 16 });
          if (hits.length) out.photos.push({ library, hits });
        })(),
      );
    } else if (lib.app === "files") {
      tasks.push(
        (async () => {
          // What the index has: it is brought up to date behind, the home page doesn't wait.
          const { index, reading } = await freshIndex(ctx, lib, { wait: false });
          const hits = index.recent(8);
          if (hits.length || reading) out.files.push({ library, hits, reading });
        })(),
      );
    } else if (lib.app === "notes") {
      tasks.push(
        (async () => {
          const notes = await ctx.notesLibrary(lib).list();
          const hits = notes
            .sort((a, b) => b.updated.localeCompare(a.updated))
            .slice(0, 6)
            .map(({ path, title, snippet, updated }) => ({ path, title, snippet, updated }));
          if (hits.length) out.notes.push({ library, hits });
        })(),
      );
    }
  }
  await Promise.all(tasks.map((t) => t.catch(() => {})));
  // Each app's libraries in the usual order (one's own first), whichever answered first.
  const rank = new Map(libs.map((l, i) => [l.id, i]));
  for (const list of [out.photos, out.files, out.notes])
    list.sort((a, b) => (rank.get(a.library.id) ?? 0) - (rank.get(b.library.id) ?? 0));
  return out;
}

export function searchRoutes(
  router: Router,
  ctx: Context,
  userOf: (req: Request) => User,
  sessionOf: (req: Request) => string | undefined = () => undefined,
): void {
  router.get("/api/search", async (req) => {
    const q = (req.query.get("q") ?? "").trim().slice(0, 200);
    if (!q)
      return {
        q,
        photos: [],
        mail: [],
        messages: [],
        files: [],
        notes: [],
        calendar: [],
        contacts: [],
      };
    const user = userOf(req);
    return searchAll(ctx, user, q, ctx.keys.sessionIdentity(user, sessionOf(req)));
  });

  router.get("/api/recent", (req) => recentAll(ctx, userOf(req)));
}
