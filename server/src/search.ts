// One search across the apps: photos (by what is in them, and album names), mail, messages, and
// files (names and the text of documents). Each app answers a few of its best; the web app shows
// them together and leads into each app's own search for more. See "Search and AI" in PLAN.md.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDocument, TextReader } from "@allod/documents-server";
import { type FileHit, FileIndex } from "@allod/files-server";
import type { GalleryItem } from "@allod/photos-server";
import type { Context } from "./context.ts";
import type { Request, Router } from "./http.ts";
import type { Library, User } from "./state.ts";

/** Text files are read as they are; other documents through the renderer. */
const PLAIN = /\.(txt|text|md|markdown|csv)$/i;
const MAX_DOCUMENT = 50 * 1024 * 1024;

const indexes = new Map<number, FileIndex>();

/** A Files place's search index (a cache in the data folder's .cache). */
export function fileIndex(ctx: Context, libraryId: number): FileIndex {
  let index = indexes.get(libraryId);
  if (!index) {
    index = new FileIndex(join(ctx.dataDir, ".cache", "search", `files-${libraryId}.sqlite`));
    indexes.set(libraryId, index);
  }
  return index;
}

/** Something changed in a place: its index is read again at the next search. */
export function staleFileIndex(libraryId: number): void {
  const index = indexes.get(libraryId);
  if (index && index.lastRefresh > 1) index.lastRefresh = 1;
}

export function closeFileIndexes(): void {
  for (const i of indexes.values()) i.close();
  indexes.clear();
  void textReader?.close();
  textReader = undefined;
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
const REFRESH_AFTER = 2 * 60_000;

/**
 * A place's index, brought up to date: read again in the background when it is older than two
 * minutes; the first time, waited for a few seconds (a big folder is still being read after).
 */
async function freshIndex(
  ctx: Context,
  lib: Library,
  wait = true,
): Promise<{ index: FileIndex; reading: boolean }> {
  const index = fileIndex(ctx, lib.id);
  if (Date.now() - index.lastRefresh < REFRESH_AFTER) return { index, reading: false };
  const run = index.refresh(lib.path, textFor(ctx)).catch(() => 0);
  // Never read before: a big folder takes long; asked not to wait, it goes on behind.
  if (!wait && index.lastRefresh === 0) return { index, reading: true };
  // Never read, or changed through Allod since: waited for (reading again is quick).
  if (index.lastRefresh <= 1) {
    const done = await Promise.race([run.then(() => true), sleep(4000).then(() => false)]);
    return { index, reading: !done };
  }
  return { index, reading: false };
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
          const { index, reading } = await freshIndex(ctx, lib);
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
          const { index, reading } = await freshIndex(ctx, lib, false);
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
