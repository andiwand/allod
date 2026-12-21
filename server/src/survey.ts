// What a folder on the server holds, for an admin adding it (Admin → Libraries → Add folder):
// which apps can show it as it is. Looks at names only, never inside files, and stops after a
// set number of them, so a big disk is read once, briefly, and only when an admin asks.

import type { Dirent } from "node:fs";
import { access, constants, readdir } from "node:fs/promises";
import { basename, dirname, join, parse, sep } from "node:path";
import { isMediaName } from "@allod/photos-server";
import type { App } from "./state.ts";

/** A library there is: `inPlace`, the folder a Photos library reads in place. */
export interface Known {
  id: number;
  app: App;
  name: string;
  path: string;
  inPlace?: string | undefined;
}

export interface Suggestion {
  app: App;
  /** The library's folder; for Photos read in place, where Allod keeps its own data. */
  path: string;
  /** Photos only: the folder read in place (the folder itself). */
  inPlace?: string;
  /** What was found, for people: "1,240 photos and videos". */
  found: string;
  /** Photos read in place: the apps found inside the folder, which can't be added with it. */
  clashes?: App[];
  /** A library that already is this one: it is not added again. */
  existing?: { id: number; name: string };
}

export interface Survey {
  path: string;
  /** False for a folder that isn't there yet (a library Allod lays out makes it). */
  exists: boolean;
  /** Whether Allod can write there (or, for a folder not there yet, make it). */
  writable: boolean;
  /** Where a Photos library reading this folder in place would keep its own data. */
  spare: string;
  /** Whether Allod can write to that one. */
  spareWritable: boolean;
  /** A name for the libraries: the folder's own. */
  name: string;
  apps: Suggestion[];
  /** Not every name was looked at (a very big folder): counts are "at least". */
  partial: boolean;
  /** Why something that is there isn't offered. */
  notes: string[];
}

/** Names looked at, at most; deeper than this many folders isn't looked into. */
const LIMIT = 50_000;
const DEPTH = 8;

interface Dir {
  path: string;
  depth: number;
  files: string[];
  dirs: string[];
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

/**
 * Walks the folder (hidden names and links left out) and says what each app would find.
 * `libraries`: those there are, to mark what is added already; `spare`: where a Photos
 * library reading the folder in place keeps its own data (outside the folder, see photos.md).
 */
export async function survey(root: string, libraries: Known[], spare: string): Promise<Survey> {
  const checks = {
    spare,
    writable: await writable(root),
    spareWritable: await writable(spare),
  };
  if (
    !(await access(root).then(
      () => true,
      () => false,
    ))
  )
    return {
      path: root,
      name: basename(root) || root,
      exists: false,
      ...checks,
      apps: [],
      partial: false,
      notes: [],
    };
  const dirs: Dir[] = [];
  let seen = 0;
  let partial = false;
  const queue: { path: string; depth: number }[] = [{ path: root, depth: 0 }];
  while (queue.length) {
    const { path, depth } = queue.shift() as { path: string; depth: number };
    let entries: Dirent[];
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch (error) {
      if (path === root) throw error;
      continue;
    }
    const dir: Dir = { path, depth, files: [], dirs: [] };
    dirs.push(dir);
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "__MACOSX") continue;
      if (++seen > LIMIT) {
        partial = true;
        break;
      }
      if (e.isDirectory()) {
        dir.dirs.push(e.name);
        if (depth < DEPTH) queue.push({ path: join(path, e.name), depth: depth + 1 });
        else partial = true;
      } else if (e.isFile()) dir.files.push(e.name);
    }
    if (seen > LIMIT) break;
  }

  const has = (d: Dir, name: string) => d.files.includes(name);
  const below = (path: string, top: string) => path === top || path.startsWith(top + sep);
  const count = (top: string, test: (name: string) => boolean) =>
    dirs.filter((d) => below(d.path, top)).reduce((n, d) => n + d.files.filter(test).length, 0);
  /** The shallowest of some folders: one library each, none inside another. */
  const shallowest = (paths: string[]) =>
    [...new Set(paths)]
      .sort((a, b) => a.length - b.length)
      .filter((p, i, all) => !all.slice(0, i).some((q) => below(p, q)));

  const found: Suggestion[] = [];
  const claimed: string[] = [];
  const add = (app: App, paths: string[], what: (path: string) => string) => {
    for (const path of shallowest(paths)) {
      if (claimed.some((c) => below(path, c) || below(c, path))) continue;
      claimed.push(path);
      found.push({ app, path, found: what(path) });
    }
  };

  // Allod's own layouts, wherever they are (a former server's data, users/<name>/…).
  add(
    "photos",
    dirs.filter((d) => has(d, "allod.toml") && d.dirs.includes("library")).map((d) => d.path),
    (p) =>
      `Allod's layout, ${plural(count(p, isMediaName), "photo or video", "photos and videos")}`,
  );
  add(
    "messages",
    dirs.filter((d) => has(d, "chat.toml") && d.depth >= 2).map((d) => dirname(dirname(d.path))),
    (p) => plural(dirs.filter((d) => below(d.path, p) && has(d, "chat.toml")).length, "chat"),
  );
  // Mail: an account is a folder with account.toml, or one holding an INBOX Maildir.
  const maildir = (path: string) =>
    dirs.some((d) => d.path === path && d.dirs.includes("cur") && d.dirs.includes("new"));
  add(
    "mail",
    dirs
      .filter(
        (d) =>
          d.depth >= 1 &&
          (has(d, "account.toml") ||
            d.dirs.some((n) => n.toUpperCase() === "INBOX" && maildir(join(d.path, n)))),
      )
      .map((d) => dirname(d.path)),
    (p) =>
      plural(
        count(p, (n) => /:2,[A-Za-z]*$/.test(n)),
        "message",
      ),
  );
  add(
    "calendar",
    dirs.filter((d) => has(d, "calendar.toml") && d.depth >= 1).map((d) => dirname(d.path)),
    (p) =>
      plural(
        count(p, (n) => n.endsWith(".ics")),
        "event or task",
        "events and tasks",
      ),
  );
  add(
    "contacts",
    dirs.filter((d) => has(d, "addressbook.toml") && d.depth >= 1).map((d) => dirname(d.path)),
    (p) =>
      plural(
        count(p, (n) => n.endsWith(".vcf")),
        "contact",
      ),
  );
  // Notes: a folder called Notes with Markdown in it (Markdown elsewhere is just files).
  add(
    "notes",
    dirs
      .filter((d) => /^notes$/i.test(basename(d.path)) && count(d.path, (n) => /\.md$/i.test(n)))
      .map((d) => d.path),
    (p) =>
      plural(
        count(p, (n) => /\.md$/i.test(n)),
        "note",
      ),
  );

  const notes: string[] = [];
  // Photos and videos anywhere else: read in place, the folder as it is. Such a folder can't
  // hold another library but a Files one (see "A folder read in place" in photos.md): the
  // apps found inside are either-or with it, and a library added there already rules it out.
  const media = dirs
    .filter((d) => !claimed.some((c) => below(d.path, c)))
    .reduce((n, d) => n + d.files.filter(isMediaName).length, 0);
  const blocking = libraries.find(
    (l) => l.app !== "files" && l.inPlace !== root && (below(l.path, root) || below(root, l.path)),
  );
  if (media && blocking)
    notes.push(
      `${plural(media, "photo or video", "photos and videos")} could show in Photos, but the ${blocking.app} library “${blocking.name}” is in this folder.`,
    );
  else if (media && !claimed.includes(root))
    found.push({
      app: "photos",
      path: spare,
      inPlace: root,
      found: `${plural(media, "photo or video", "photos and videos")}${partial ? " or more" : ""}, read in place`,
      ...(found.length ? { clashes: found.map((s) => s.app) } : {}),
    });
  // Files: the folder itself, unless an app's library is the folder.
  if (!claimed.includes(root)) {
    const all = dirs.reduce((n, d) => n + d.files.length, 0);
    found.unshift({
      app: "files",
      path: root,
      found: `${plural(all, "file")}${partial ? " or more" : ""}${dirs.length > 1 ? ` in ${plural(dirs.length - 1, "folder")}` : ""}`,
    });
  }

  for (const s of found) {
    const there = libraries.find(
      (l) =>
        l.app === s.app && (s.inPlace !== undefined ? l.inPlace === s.inPlace : l.path === s.path),
    );
    if (there) s.existing = { id: there.id, name: there.name };
  }
  const order: App[] = ["files", "photos", "mail", "messages", "notes", "calendar", "contacts"];
  found.sort((a, b) => order.indexOf(a.app) - order.indexOf(b.app));
  return {
    path: root,
    name: basename(root) || root,
    exists: true,
    ...checks,
    apps: found,
    partial,
    notes,
  };
}

/**
 * Whether Allod can write to a folder, or make it: the nearest folder of it that is there must
 * take writing (a read-only mount doesn't, for root neither).
 */
export async function writable(path: string): Promise<boolean> {
  let at = path;
  for (;;) {
    const there = await access(at).then(
      () => true,
      () => false,
    );
    if (there)
      return access(at, constants.W_OK).then(
        () => true,
        () => false,
      );
    if (at === parse(at).root) return false;
    at = dirname(at);
  }
}

/** Allod's own files, which a library has before anything is in it. */
const OWN = new Set([
  "allod.toml",
  "deleted.jsonl",
  "albums.toml",
  "calendar.toml",
  "addressbook.toml",
  "account.toml",
  "labels.jsonl",
]);

/**
 * Whether a library's folder holds anything yet: a file that isn't hidden or Allod's own.
 * Stops at the first one, and after `limit` names (then it says yes).
 */
export async function hasContent(root: string, limit = 2000): Promise<boolean> {
  const queue = [root];
  let seen = 0;
  while (queue.length) {
    const dir = queue.shift() as string;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[]);
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      if (++seen > limit) return true;
      if (e.isDirectory()) queue.push(join(dir, e.name));
      else if (e.isFile() && !OWN.has(e.name)) return true;
    }
  }
  return false;
}

/** Answers of hasContent: something stays found a while, nothing is asked again soon. */
const fills = new Map<string, { at: number; filled: boolean }>();

/** hasContent, remembered (10 minutes when filled, 20 seconds when empty) for pages that ask often. */
export async function filledOf(path: string, now = Date.now()): Promise<boolean> {
  const known = fills.get(path);
  if (known && now - known.at < (known.filled ? 600_000 : 20_000)) return known.filled;
  const filled = await hasContent(path);
  fills.set(path, { at: now, filled });
  return filled;
}

/**
 * Where Allod keeps the own data of a Photos library reading a folder in place: `<base>/<the
 * folder's name>/photos` (base: <data>/shared, or <data>/users/<name>/folders for one user's).
 */
export function spareFolder(base: string, root: string, taken: (path: string) => boolean): string {
  const safe = (basename(root) || "folder").replace(/[^\p{L}\p{N}._ -]+/gu, "_").slice(0, 60);
  for (let i = 1; ; i++) {
    const path = join(base, i === 1 ? safe : `${safe}-${i}`, "photos");
    if (!taken(path)) return path;
  }
}
