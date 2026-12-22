// WebDAV at /dav/, for phone backup apps (PhotoSync, FolderSync, …), the Files app, Finder and
// Windows. The root lists the user's places as Files shows them, and an upload collection for
// each Photos library they may add to: what is put there goes through the Photos intake. Basic
// auth with app passwords only; cookies and the X-Allod header play no part here. A POST asks
// a Photos library which files it has, so an app sends only the rest. See "WebDAV" in
// spec/files.md.

import { randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { dirname, extname, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  type Entry,
  FileBin,
  type FileSpace,
  FileSpaceError,
  validName,
} from "@allod/files-server";
import { isMediaName, JUNK, type PhotoLibrary } from "@allod/photos-server";
import { encryptionRule } from "@allod/seal/node";
import { type FilesSummary, importFiles } from "@allod/source-files";
import { clientAddressOf, LoginGuard } from "./api.ts";
import { normalAppPassword } from "./app-passwords.ts";
import { buildGroupware, GROUPWARE_ROOTS } from "./caldav.ts";
import { AccessError, type Context, formatBytes, QuotaError } from "./context.ts";
import { contentType, HttpError, type Request, sendFile } from "./http.ts";
import { type ImportRun, importKinds } from "./imports.ts";
import { freshIndex, hasLabels } from "./search.ts";
import { type LibraryAccess, StateError, type User } from "./state.ts";
import { diskSpace } from "./usage.ts";

export const DAV_PREFIX = "/dav";
const METHODS =
  "OPTIONS, GET, HEAD, PUT, POST, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK";
const XML_TYPE = 'application/xml; charset="utf-8"';
const MAX_XML = 1024 * 1024;
const INTAKE_KIND = "webdav";
/** Uploads into a Photos upload collection: remembered for listings, this many per collection. */
const RECEIPTS = 20_000;
/** A file sent under a temporary name and then renamed waits this long for its rename. */
const HELD_MS = 86_400_000;

// ---------- the Photos intake: uploads wait in a spool, a job takes them in ----------

/** When something was last put into a library's spool (by its folder), to wait for pairs. */
const lastPut = new Map<string, number>();
let quietMs = 2000;

const spoolOf = (libraryPath: string) => join(libraryPath, ".allod", "sources", "webdav", "spool");

async function filesBelow(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesBelow(path)));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** Takes in what is waiting in a library's spool, with the folders it was sent in (albums). */
async function runIntake({ library, onProgress }: ImportRun): Promise<Record<string, unknown>> {
  const photos = library as PhotoLibrary;
  const spool = spoolOf(photos.root);
  // A Live Photo's picture and video come one after the other: wait until the sending pauses.
  const began = Date.now();
  while (Date.now() - (lastPut.get(photos.root) ?? 0) < quietMs && Date.now() - began < 30_000)
    await new Promise((r) => setTimeout(r, Math.min(quietMs, 250)));
  const items: { dir: string; files: { path: string; folder: string }[] }[] = [];
  for (const entry of await readdir(spool, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = join(spool, entry.name);
    const files = (await filesBelow(dir)).map((path) => ({
      path,
      folder: relative(dir, dirname(path)).split(sep).join("/"),
    }));
    items.push({ dir, files });
  }
  const total: FilesSummary = {
    files: 0,
    added: 0,
    duplicates: 0,
    deleted: 0,
    replaced: 0,
    worse: 0,
    ignored: 0,
    albums: 0,
    errors: [],
  };
  const add = (s: FilesSummary) => {
    for (const key of Object.keys(total) as (keyof FilesSummary)[]) {
      if (key === "errors") total.errors.push(...s.errors);
      else total[key] += s[key];
    }
  };
  const take = (list: typeof items) => {
    const files = list.flatMap((i) => i.files);
    return importFiles(
      photos,
      files.map((f) => f.path),
      {
        folders: Object.fromEntries(files.map((f) => [f.path, f.folder])),
        sourceId: INTAKE_KIND,
        onProgress: (done, count, name) =>
          onProgress({ phase: "Importing", done, total: count, message: name }),
      },
    );
  };
  try {
    add(await take(items));
  } catch {
    // One bad file shouldn't hold up the rest: one by one, and what fails is kept aside.
    for (const item of items) {
      try {
        add(await take([item]));
      } catch (error) {
        total.errors.push({
          path: item.files.map((f) => f.path.slice(item.dir.length + 1)).join(", "),
          message: (error as Error).message,
        });
        const failed = join(spool, ".failed");
        await mkdir(failed, { recursive: true });
        await rename(item.dir, join(failed, randomBytes(8).toString("hex"))).catch(() => {});
      }
    }
  }
  for (const item of items) await rm(item.dir, { recursive: true, force: true });
  return total as unknown as Record<string, unknown>;
}

if (!importKinds.some((k) => k.id === INTAKE_KIND)) {
  importKinds.push({
    id: INTAKE_KIND,
    app: "photos",
    hidden: true,
    label: "Phone backup (WebDAV)",
    hint: "Photos and videos sent over WebDAV, by a backup app or a file manager.",
    accept: "",
    run: runIntake,
  });
}

// ---------- what a user sees: places and upload collections ----------

type Collection =
  | { kind: "place"; name: string; id: number }
  | { kind: "labels"; name: string; id: number }
  | { kind: "intake"; name: string; lib: LibraryAccess };

/** A name that works as a path segment everywhere: no slashes, not hidden. */
function segmentName(name: string, id: number): string {
  const clean = name
    .replace(/[/\\\0]/g, "-")
    .replace(/^[.\s]+/, "")
    .trim();
  return clean || `Library ${id}`;
}

/** Uploads into an upload collection, remembered (in memory) so clients see what they sent. */
interface Receipt {
  dir: boolean;
  size: number;
  modified: Date;
  /** A file sent under a temporary name, waiting to be renamed to a photo's name. */
  held?: string;
}

class Receipts {
  private readonly by = new Map<string, Map<string, Receipt>>();

  private of(key: string): Map<string, Receipt> {
    let map = this.by.get(key);
    if (!map) {
      map = new Map();
      this.by.set(key, map);
    }
    return map;
  }

  get(key: string, rel: string[]): Receipt | undefined {
    return this.by.get(key)?.get(rel.join("/"));
  }

  set(key: string, rel: string[], receipt: Receipt): void {
    const map = this.of(key);
    for (let i = 1; i < rel.length; i++) {
      const parent = rel.slice(0, i).join("/");
      if (!map.get(parent)?.dir)
        map.set(parent, { dir: true, size: 0, modified: receipt.modified });
    }
    map.delete(rel.join("/"));
    map.set(rel.join("/"), receipt);
    while (map.size > RECEIPTS) {
      const oldest = map.keys().next().value as string;
      map.delete(oldest);
    }
  }

  delete(key: string, rel: string[]): Receipt[] {
    const map = this.by.get(key);
    if (!map) return [];
    const path = rel.join("/");
    const gone: Receipt[] = [];
    for (const [k, r] of map) {
      if (k === path || k.startsWith(`${path}/`)) {
        gone.push(r);
        map.delete(k);
      }
    }
    return gone;
  }

  children(key: string, rel: string[]): [string, Receipt][] {
    const map = this.by.get(key);
    if (!map) return [];
    const prefix = rel.length ? `${rel.join("/")}/` : "";
    const out: [string, Receipt][] = [];
    for (const [k, r] of map) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (rest && !rest.includes("/")) out.push([rest, r]);
    }
    return out.sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
  }
}

// ---------- XML ----------

const esc = (text: string) =>
  text.replace(
    /[<>&"']/g,
    (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c] as string,
  );

/** A path segment in an href: everything but unreserved characters percent-encoded. */
const hrefSegment = (s: string) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

interface PropName {
  ns: string;
  name: string;
  value?: string;
}

type PropRequest = { kind: "all" } | { kind: "names" } | { kind: "props"; props: PropName[] };

/** Namespace prefixes declared in a document (the first declaration of each wins). */
function namespaces(xml: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of xml.matchAll(/xmlns(?::([\w.-]+))?\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const prefix = m[1] ?? "";
    if (!map.has(prefix)) map.set(prefix, m[2] ?? m[3] ?? "");
  }
  return map;
}

/** The elements directly in a <prop>: names with their namespaces, and text values. */
function elementsOf(inner: string, ns: Map<string, string>): PropName[] {
  const out: PropName[] = [];
  const re = /<([\w.-]+:)?([\w.-]+)(\s[^>]*?)?\s*(?:\/>|>([\s\S]*?)<\/\1\2\s*>)/g;
  for (const m of inner.matchAll(re)) {
    const prefix = (m[1] ?? "").replace(/:$/, "");
    const own = /xmlns(?::([\w.-]+))?\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(m[3] ?? "");
    const uri =
      own && (own[1] ?? "") === prefix ? (own[2] ?? own[3] ?? "") : (ns.get(prefix) ?? "");
    const value = m[4]
      ?.replace(/<[^>]*>/g, "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&")
      .trim();
    out.push({ ns: uri, name: m[2] as string, ...(value !== undefined ? { value } : {}) });
  }
  return out;
}

const PROP_BLOCK = /<((?:[\w.-]+:)?)prop\b[^>]*>([\s\S]*?)<\/\1prop\s*>/g;

function propRequest(xml: string): PropRequest {
  if (!xml.trim() || /<(?:[\w.-]+:)?allprop\b/.test(xml)) return { kind: "all" };
  if (/<(?:[\w.-]+:)?propname\b/.test(xml)) return { kind: "names" };
  const ns = namespaces(xml);
  const props = [...xml.matchAll(PROP_BLOCK)].flatMap((m) => elementsOf(m[2] ?? "", ns));
  return props.length ? { kind: "props", props } : { kind: "all" };
}

/** What a PROPFIND tells about one file or folder. */
interface Resource {
  href: string;
  name: string;
  dir: boolean;
  size: number;
  modified: Date;
  etag?: string;
  writable: boolean;
  quota?: { used?: number; available?: number };
}

const LIVE = [
  "displayname",
  "resourcetype",
  "getcontentlength",
  "getlastmodified",
  "creationdate",
  "getetag",
  "getcontenttype",
  "supportedlock",
  "lockdiscovery",
  "quota-available-bytes",
  "quota-used-bytes",
] as const;

const LOCK_ENTRY =
  "<D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>";

/** A property's XML inside its element ("" for an empty one), or undefined if it has none. */
function propValue(r: Resource, name: string): string | undefined {
  switch (name) {
    case "displayname":
      return esc(r.name);
    case "resourcetype":
      return r.dir ? "<D:collection/>" : "";
    case "getcontentlength":
      return r.dir ? undefined : String(r.size);
    case "getlastmodified":
      return r.modified.toUTCString();
    case "creationdate":
      return r.modified.toISOString().replace(/\.\d{3}Z$/, "Z");
    case "getetag":
      return r.etag ? esc(r.etag) : undefined;
    case "getcontenttype":
      return r.dir ? undefined : esc(contentType(r.name));
    case "supportedlock":
      return r.writable ? LOCK_ENTRY : "";
    case "lockdiscovery":
      return "";
    case "quota-available-bytes":
      return r.quota?.available === undefined ? undefined : String(r.quota.available);
    case "quota-used-bytes":
      return r.quota?.used === undefined ? undefined : String(r.quota.used);
    default:
      return undefined;
  }
}

const propstat = (props: string, status: string) =>
  `<D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 ${status}</D:status></D:propstat>`;
const element = (name: string, value: string) =>
  value === "" ? `<D:${name}/>` : `<D:${name}>${value}</D:${name}>`;

function responseXml(r: Resource, request: PropRequest): string {
  let found = "";
  let missing = "";
  if (request.kind === "props") {
    request.props.forEach((p, i) => {
      const value = p.ns === "DAV:" ? propValue(r, p.name) : undefined;
      if (value !== undefined) found += element(p.name, value);
      else if (p.ns) missing += `<x${i}:${p.name} xmlns:x${i}="${esc(p.ns)}"/>`;
      else missing += `<${p.name} xmlns=""/>`;
    });
  } else {
    for (const name of LIVE) {
      // Quotas are only sent when asked for (RFC 4331).
      if (request.kind === "all" && name.startsWith("quota-")) continue;
      const value = propValue(r, name);
      if (value !== undefined)
        found += request.kind === "names" ? `<D:${name}/>` : element(name, value);
    }
  }
  return `<D:response><D:href>${esc(r.href)}</D:href>${found ? propstat(found, "200 OK") : ""}${
    missing ? propstat(missing, "404 Not Found") : ""
  }</D:response>`;
}

const etagOf = (e: { size: number; modified: string | Date }) =>
  `"${e.size.toString(36)}-${new Date(e.modified).getTime().toString(36)}"`;

// ---------- requests ----------

function send(
  req: Request,
  status: number,
  body = "",
  headers: Record<string, string | number> = {},
): void {
  req.res.writeHead(status, {
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    ...(body ? { "content-type": "text/plain; charset=utf-8" } : {}),
    ...headers,
  });
  req.res.end(req.method === "HEAD" ? undefined : body);
}

function multistatus(req: Request, responses: string[]): void {
  send(
    req,
    207,
    `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${responses.join("")}</D:multistatus>\n`,
    { "content-type": XML_TYPE },
  );
}

async function readText(req: Request): Promise<string> {
  // Read already (the root's request, looked at for CalDAV first).
  const read = (req as Request & { davBody?: string }).davBody;
  if (read !== undefined) return read;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.raw) {
    size += (chunk as Buffer).length;
    if (size > MAX_XML) throw new HttpError(413, "request too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function drain(req: Request): Promise<void> {
  for await (const _ of req.raw) {
    // Thrown away: hidden files (Finder's ._ files, .DS_Store) aren't kept.
  }
}

/** The path segments below /dav, decoded and checked. */
function segmentsOf(pathname: string): string[] {
  const parts = pathname.slice(DAV_PREFIX.length).split("/").filter(Boolean);
  let decoded: string[];
  try {
    decoded = parts.map((p) => decodeURIComponent(p));
  } catch {
    throw new HttpError(400, "malformed path");
  }
  if (decoded.some((p) => p === "." || p === ".." || /[/\\\0]/.test(p)))
    throw new HttpError(400, "not a path here");
  return decoded;
}

const hrefOf = (segments: string[], dir: boolean) =>
  `${DAV_PREFIX}/${segments.map(hrefSegment).join("/")}${dir && segments.length ? "/" : ""}`;

const hidden = (segments: string[]) => segments.some((s) => s.startsWith("."));

/** The client's own date for a file: X-OC-Mtime (seconds, Nextcloud clients) or Last-Modified. */
function modifiedHint(req: Request): Date | undefined {
  const oc = String(req.raw.headers["x-oc-mtime"] ?? "");
  if (/^\d{1,12}(\.\d+)?$/.test(oc) && Number(oc) > 0) return new Date(Number(oc) * 1000);
  const lm = Date.parse(String(req.raw.headers["last-modified"] ?? ""));
  return Number.isFinite(lm) && lm > 0 ? new Date(lm) : undefined;
}

function etagList(header: string | string[] | undefined): string[] {
  return String(header ?? "")
    .split(",")
    .map((t) => t.trim().replace(/^W\//, ""))
    .filter(Boolean);
}

/** If-Match and If-None-Match against what is there (its ETag, or undefined if nothing is). */
function preconditions(req: Request, etag: string | undefined): void {
  const match = req.raw.headers["if-match"];
  if (match !== undefined) {
    const tags = etagList(match);
    if (!etag || (!tags.includes("*") && !tags.includes(etag)))
      throw new HttpError(412, "the file is not the one you expected");
  }
  const none = req.raw.headers["if-none-match"];
  if (none !== undefined && etag) {
    const tags = etagList(none);
    if (tags.includes("*") || tags.includes(etag))
      throw new HttpError(412, "the file is there already");
  }
}

/** Where a path a client asks for really is, in a place whose folders show things of others too. */
interface Followed {
  /** The real path (as asked for, where nothing is there). */
  path: string;
  /** It is something the folder only shows. */
  extra?: { folder: string; id: string };
  /** It is in a folder that is only shown where the client looks. */
  inside: boolean;
  /** The real folders on the way, for `namedExtras`. */
  way: string[];
}

/** Names as they are, a taken one with " (2)": the same names for the same things each time. */
function distinctNames<T extends { name: string; dir: boolean }>(
  list: readonly T[],
  taken: Iterable<string> = [],
): (T & { shown: string })[] {
  const used = new Set([...taken].map((n) => n.toLowerCase()));
  return list.map((e) => {
    const ext = e.dir ? "" : extname(e.name);
    const stem = e.name.slice(0, e.name.length - ext.length);
    let shown = e.name;
    for (let n = 2; used.has(shown.toLowerCase()); n++) shown = `${stem} (${n})${ext}`;
    used.add(shown.toLowerCase());
    return { ...e, shown };
  });
}

/**
 * What a folder shows of other folders, each under a name free in it. Not a folder the client came
 * through: one that reads everything below would never end.
 */
async function namedExtras(space: FileSpace, folder: string, way: readonly string[]) {
  const extras = (await space.extras(folder)).filter(
    (e) => !e.dir || ![...way, folder].some((w) => w === e.path || w.startsWith(`${e.path}/`)),
  );
  if (!extras.length) return [];
  // In the order they were added: a name goes on meaning the same file when one is moved.
  return distinctNames(
    extras,
    (await space.list(folder)).map((e) => e.name),
  );
}

async function follow(space: FileSpace, rel: readonly string[]): Promise<Followed> {
  const there = (path: string) =>
    space.info(path).then(
      () => true,
      () => false,
    );
  const asked = rel.join("/");
  if (!rel.length || (await there(asked))) return { path: asked, inside: false, way: [] };
  let at = "";
  let inside = false;
  const way: string[] = [];
  for (const [i, name] of rel.entries()) {
    const next = at ? `${at}/${name}` : name;
    if (await there(next)) {
      at = next;
      continue;
    }
    const found = (await namedExtras(space, at, way).catch(() => [])).find((e) => e.shown === name);
    // Nothing there: a new name, maybe, in the folder come to.
    if (!found) return { path: [next, ...rel.slice(i + 1)].join("/"), inside, way };
    if (i === rel.length - 1)
      return {
        path: found.path,
        extra: { folder: at, id: found.id ?? "" },
        inside,
        way: [...way, at],
      };
    way.push(at);
    at = found.path;
    inside = true;
  }
  return { path: at, inside, way };
}

/**
 * Shown things just taken out of a folder, by the folder and their name there: a program that
 * saves by deleting and writing anew still means the same file.
 */
const takenOut = new Map<string, { path: string; at: number }>();
/** Short: another file of that name put there later must not go over the real one. */
const TAKEN_MS = 10_000;
const takenKey = (space: FileSpace, folder: string, name: string) =>
  `${space.root}\0${folder}\0${name}`;

async function takeOut(space: FileSpace, rel: string[], to: Followed): Promise<void> {
  if (!to.extra) return;
  const now = Date.now();
  for (const [key, t] of takenOut) if (now - t.at > TAKEN_MS) takenOut.delete(key);
  await space.removePlace(to.extra.folder, to.extra.id);
  takenOut.set(takenKey(space, to.extra.folder, rel.at(-1) as string), { path: to.path, at: now });
}

/** Where something new at this path goes: to the shown file that was taken out there just now. */
async function putAnew(space: FileSpace, to: Followed): Promise<Followed> {
  const parts = to.path.split("/");
  const name = parts.pop() as string;
  const folder = parts.join("/");
  const key = takenKey(space, folder, name);
  const taken = takenOut.get(key);
  takenOut.delete(key);
  if (!taken || Date.now() - taken.at > TAKEN_MS) return to;
  const back = await space.addPlace(taken.path, folder).then(
    () => true,
    () => false,
  );
  return back ? { ...to, path: taken.path } : to;
}

const notFound = (error: unknown) => {
  if (error instanceof FileSpaceError && error.status === 404) return undefined;
  throw error;
};

/** The WebDAV handler; call it for /dav and everything below. */
export function buildDav(ctx: Context, options: { quietMs?: number } = {}) {
  if (options.quietMs !== undefined) quietMs = options.quietMs;
  const guard = new LoginGuard();
  const groupware = buildGroupware(ctx);
  const receipts = new Receipts();

  // Uploads that waited in a spool when the server stopped are taken in now.
  (async () => {
    const admin = ctx.state.users().find((u) => u.isAdmin);
    for (const lib of ctx.state.libraries().filter((l) => l.app === "photos")) {
      const spool = spoolOf(lib.path);
      const names = await readdir(spool).catch(() => [] as string[]);
      for (const name of names) {
        const path = join(spool, name);
        const old =
          Date.now() - ((await stat(path).catch(() => undefined))?.mtimeMs ?? 0) > HELD_MS;
        if (name.startsWith(".incoming-") || (name.startsWith(".held-") && old))
          await rm(path, { recursive: true, force: true });
      }
      const userId = lib.ownerId ?? admin?.id;
      if (names.some((n) => !n.startsWith(".")) && userId !== undefined)
        ctx.queueJob(INTAKE_KIND, userId, lib.id);
    }
  })().catch((e: Error) => ctx.log(`webdav uploads: ${e.message}`));

  const authenticate = (req: Request): User => {
    const header = String(req.raw.headers.authorization ?? "");
    const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
    const decoded = m ? Buffer.from(m[1] as string, "base64").toString("utf8") : "";
    const colon = decoded.indexOf(":");
    if (colon < 0) throw new HttpError(401, "sign in with your username and an app password");
    const username = decoded.slice(0, colon).trim().toLowerCase();
    const address = `a:${clientAddressOf(req, ctx.trustProxy)}`;
    const keys = [`u:${username}`, address];
    // Guessing is slowed down like logins. The user's own devices keep working while someone
    // else guesses their name: an app password is too long to guess, so the right one passes.
    guard.check([address]);
    const user = ctx.state.appPasswordUser(username, normalAppPassword(decoded.slice(colon + 1)));
    if (!user) {
      guard.check(keys);
      guard.fail(keys);
      throw new HttpError(
        401,
        "wrong username or app password (create one under Account → Devices and apps)",
      );
    }
    guard.succeed(keys);
    return user;
  };

  async function collections(user: User): Promise<Collection[]> {
    const wanted: { name: string; id: number; make: (name: string) => Collection }[] = [];
    for (const place of await ctx.places(user)) {
      // What others share opens in the web app; here are the places themselves.
      if (place.kind === "shared") continue;
      wanted.push({
        name: segmentName(place.name, place.id),
        id: place.id,
        make: (name) => ({ kind: "place", name, id: place.id }),
      });
      const lib = place.kind === "files" ? ctx.state.libraryById(place.id) : undefined;
      if (lib && (await hasLabels(ctx, lib)))
        wanted.push({
          name: `${segmentName(place.name, place.id)} by label`,
          id: place.id + 0.25,
          make: (name) => ({ kind: "labels", name, id: place.id }),
        });
    }
    for (const lib of ctx.state.librariesFor(user.id)) {
      if (lib.app !== "photos" || lib.role === "read") continue;
      wanted.push({
        name: `${segmentName(lib.name, lib.id)} upload`,
        // Apart from the places' ids, for the order below.
        id: lib.id + 0.5,
        make: (name) => ({ kind: "intake", name, lib }),
      });
    }
    // Names are unique (also ignoring case); of two the same, the older keeps its name.
    const taken = new Set<string>();
    const names = new Map<(typeof wanted)[number], string>();
    for (const w of [...wanted].sort((a, b) => a.id - b.id)) {
      let name = w.name;
      if (taken.has(name.toLowerCase())) name = `${w.name} (${Math.floor(w.id)})`;
      taken.add(name.toLowerCase());
      names.set(w, name);
    }
    return wanted.map((w) => w.make(names.get(w) as string));
  }

  async function collectionOf(user: User, name: string | undefined) {
    if (name === undefined) return undefined;
    const all = await collections(user);
    return (
      all.find((c) => c.name === name) ??
      all.find((c) => c.name.toLowerCase() === name.toLowerCase())
    );
  }

  /** Room left for `owner` (the place's or library's), counting what replacing frees. */
  async function room(owner: User | undefined, freed = 0): Promise<number> {
    if (!owner || owner.quotaBytes === null) return Number.POSITIVE_INFINITY;
    return Math.max(0, owner.quotaBytes - (await ctx.usedBytes(owner)) + freed);
  }

  function checkLength(req: Request, room: number): void {
    const length = Number(req.raw.headers["content-length"]);
    if (Number.isFinite(length) && length > room)
      throw new QuotaError(
        `this needs ${formatBytes(length)}, but only ${formatBytes(room)} of the quota is left`,
      );
  }

  /** For showing (clients ask in every sync): the last usage walked, no new walk to wait for. */
  async function quotaOf(owner: User | undefined, folder: string) {
    if (owner && owner.quotaBytes !== null) {
      const used = await ctx.usedBytes(owner, { stale: true });
      return { used, available: Math.max(0, owner.quotaBytes - used) };
    }
    const disk = await diskSpace(folder);
    return {
      ...(owner ? { used: await ctx.usedBytes(owner, { stale: true }) } : {}),
      ...(disk.total ? { available: disk.free } : {}),
    };
  }

  // ---------- the root ----------

  async function root(req: Request, user: User): Promise<void> {
    const method = req.method;
    if (method === "PROPFIND") {
      const request = propRequest(await readText(req));
      const depth = depthOf(req);
      const self: Resource = {
        href: `${DAV_PREFIX}/`,
        name: "Allod",
        dir: true,
        size: 0,
        modified: new Date(),
        writable: false,
        quota: await quotaOf(user, ctx.dataDir),
      };
      const out = [responseXml(self, request)];
      if (depth !== "0") {
        for (const c of await collections(user)) {
          const folder =
            c.kind === "intake" ? c.lib.path : (ctx.state.libraryById(c.id)?.path ?? ctx.dataDir);
          const info = await stat(folder).catch(() => undefined);
          out.push(
            responseXml(
              {
                href: hrefOf([c.name], true),
                name: c.name,
                dir: true,
                size: 0,
                modified: info?.mtime ?? new Date(),
                writable:
                  c.kind === "intake" || (c.kind === "place" && (await placeWritable(user, c.id))),
              },
              request,
            ),
          );
        }
      }
      multistatus(req, out);
      return;
    }
    if (method === "GET" || method === "HEAD") {
      const names = (await collections(user)).map((c) => `${c.name}/`);
      send(req, 200, `Allod WebDAV. Places:\n${names.join("\n")}\n`);
      return;
    }
    if (method === "LOCK" || method === "UNLOCK" || method === "PROPPATCH")
      throw new HttpError(403, "the list of places can't be changed");
    throw new HttpError(
      403,
      "places come from Allod (My files, folders an admin gives you, Photos); add inside them",
    );
  }

  async function placeWritable(user: User, id: number): Promise<boolean> {
    return (await ctx.space(user, id)).space.writable;
  }

  function depthOf(req: Request): "0" | "1" {
    const depth = String(req.raw.headers.depth ?? "1").toLowerCase();
    if (depth === "infinity") throw new HttpError(403, "<D:propfind-finite-depth/>");
    return depth === "0" ? "0" : "1";
  }

  // ---------- a place: a folder as Files shows it ----------

  async function place(
    req: Request,
    user: User,
    c: Extract<Collection, { kind: "place" }>,
    rel: string[],
  ): Promise<void> {
    const { space, changed, owner, kind } = await ctx.space(user, c.id);
    const method = req.method;
    const resource = (e: Entry, segments: string[], shown = false): Resource => ({
      href: hrefOf(segments, e.dir),
      name: segments.at(-1) ?? c.name,
      dir: e.dir,
      size: e.size,
      modified: new Date(e.modified),
      ...(e.dir ? {} : { etag: etagOf(e) }),
      writable: space.writable && !to.inside && !shown,
    });
    const mustWrite = () => {
      if (!space.writable) throw new HttpError(403, "you can only look at this folder");
      // Deleting a folder, many clients delete what is in it first: the real things.
      if (to.inside)
        throw new HttpError(403, "this folder is really in another one; change it there");
    };
    let to: Followed = { path: rel.join("/"), inside: false, way: [] };

    if (hidden(rel)) {
      // Hidden files can't be reached; what clients write there anyway (._ files) is let go.
      if (["PUT", "DELETE", "LOCK", "UNLOCK", "PROPPATCH", "MOVE", "COPY"].includes(method))
        mustWrite();
      if (method === "PUT") {
        await drain(req);
        send(req, 201);
      } else if (method === "DELETE" || method === "UNLOCK") send(req, 204);
      else if (method === "LOCK") await lock(req, rel, c.name);
      else if (method === "PROPPATCH") await proppatch(req, [c.name, ...rel], async () => {});
      else if ((method === "MOVE" || method === "COPY") && hidden(destinationOf(req)))
        send(req, 201);
      else throw new HttpError(404, "no such file");
      return;
    }

    if (kind === "files") to = await follow(space, rel);
    // Where it really is: the same as asked for, but for what a folder only shows.
    const path = to.path;
    const real = path.split("/").filter(Boolean);

    switch (method) {
      case "PROPFIND": {
        const request = propRequest(await readText(req));
        const depth = depthOf(req);
        const just = await space.info(path).then(
          () => undefined,
          () => ctx.arrivals.get(space.root, path),
        );
        if (just) {
          // Encrypted on arrival (its name on disk is its id): a backup app that checks what it
          // sent sees it under the name it sent.
          multistatus(req, [
            responseXml(
              {
                href: hrefOf([c.name, ...rel], false),
                name: rel.at(-1) ?? c.name,
                dir: false,
                size: just.size,
                modified: just.modified,
                etag: just.etag,
                writable: space.writable,
              },
              request,
            ),
          ]);
          return;
        }
        const self = await space.info(path);
        const segments = [c.name, ...rel];
        const top = resource(self, segments);
        if (self.dir) top.quota = await quotaOf(owner, space.root);
        const out = [responseXml(top, request)];
        if (self.dir && depth === "1") {
          // What backup apps sent here encrypted: under the names they sent, in place of the
          // encrypted files those became.
          const arrived = kind === "files" ? await ctx.arrivals.list(space.root, path) : [];
          const shown = new Set(arrived.map((a) => a.file));
          const listed = await space.list(path);
          for (const e of listed) {
            if (shown.has(path ? `${path}/${e.name}` : e.name)) continue;
            out.push(responseXml(resource(e, [...segments, e.name]), request));
          }
          for (const e of await namedExtras(space, path, to.way))
            out.push(responseXml(resource(e, [...segments, e.shown], e.dir), request));
          const taken = new Set(listed.map((e) => e.name));
          for (const a of arrived) {
            if (taken.has(a.name)) continue;
            out.push(
              responseXml(
                {
                  href: hrefOf([...segments, a.name], false),
                  name: a.name,
                  dir: false,
                  size: a.size,
                  modified: a.modified,
                  etag: a.etag,
                  writable: space.writable,
                },
                request,
              ),
            );
          }
        }
        multistatus(req, out);
        return;
      }
      case "GET":
      case "HEAD": {
        const just = await space.info(path).then(
          () => undefined,
          () => (kind === "files" ? ctx.arrivals.get(space.root, path) : undefined),
        );
        if (just && method === "GET")
          throw new HttpError(403, "this file is kept encrypted; open it in Allod");
        if (just) {
          send(req, 200, "", {
            etag: just.etag,
            "content-length": String(just.size),
            "last-modified": just.modified.toUTCString(),
          });
          return;
        }
        const self = await space.info(path);
        if (self.dir) {
          const shown = await namedExtras(space, path, to.way);
          const names = [
            ...(await space.list(path)),
            ...shown.map((e) => ({ ...e, name: e.shown })),
          ].map((e) => (e.dir ? `${e.name}/` : e.name));
          send(req, 200, `${names.join("\n")}\n`);
          return;
        }
        await sendFile(req, await space.file(path), {
          cache: "private, no-cache",
          untrusted: true,
        });
        return;
      }
      case "PUT": {
        mustWrite();
        if (rel.length === 0) throw new HttpError(405, "this is a folder");
        if (req.raw.headers["content-range"])
          throw new HttpError(400, "send the whole file; partial PUT isn't supported");
        let existing = await space.info(path).catch(notFound);
        if (existing?.dir) throw new HttpError(405, "this is a folder");
        const target = existing || kind !== "files" ? path : (await putAnew(space, to)).path;
        if (target !== path) existing = await space.info(target).catch(notFound);
        // Sent again under a name that arrived encrypted: the new one takes its place.
        const before =
          existing || kind !== "files" ? undefined : await ctx.arrivals.get(space.root, path);
        preconditions(req, existing ? etagOf(existing) : before?.etag);
        const left = await room(owner, existing?.size ?? 0);
        checkLength(req, left);
        const modified = modifiedHint(req);
        const folder = await space.resolve(real.slice(0, -1).join("/"));
        if (!existing && kind === "files" && (await encryptionRule(space.root, folder))) {
          // Into a folder that encrypts: encrypted as it streams in; never plain on disk.
          let received = 0;
          const counted = async function* (source: AsyncIterable<Uint8Array>) {
            for await (const chunk of source) {
              received += chunk.length;
              if (received > left) throw new HttpError(507, "there is not enough room for this");
              yield chunk;
            }
          };
          const name = rel.at(-1) as string;
          const sealed = await ctx.sealerFor(space.root).seal(folder, {
            name,
            type: contentType(name).split(";")[0] ?? "",
            modified: modified ?? new Date(),
            content: counted(req.raw),
          });
          await space.adopt(sealed.path);
          if (before) await space.remove(before.file).catch(() => {});
          changed();
          const etag = `"${sealed.id}"`;
          ctx.arrivals.note(
            space.root,
            path,
            relative(space.root, sealed.path).split(sep).join("/"),
            {
              size: sealed.size,
              modified: modified ?? new Date(),
              etag,
            },
          );
          send(req, 201, "", { etag, ...(modified ? { "x-oc-mtime": "accepted" } : {}) });
          return;
        }
        const written = await space.write(target, req.raw, {
          overwrite: req.raw.headers["if-none-match"] !== "*",
          ...(Number.isFinite(left) ? { limit: left } : {}),
          ...(modified ? { modified } : {}),
        });
        changed();
        const now = await space.info(written.path);
        send(req, written.created ? 201 : 204, "", {
          etag: etagOf(now),
          ...(modified ? { "x-oc-mtime": "accepted" } : {}),
        });
        return;
      }
      case "MKCOL": {
        mustWrite();
        if (rel.length === 0) throw new HttpError(405, "this folder is there already");
        const body =
          Number(req.raw.headers["content-length"] ?? 0) > 0 ||
          req.raw.headers["transfer-encoding"];
        if (body) throw new HttpError(415, "MKCOL takes no body");
        if (await space.info(path).catch(notFound))
          throw new HttpError(405, "this is there already");
        const parent = await space.info(real.slice(0, -1).join("/")).catch(notFound);
        if (!parent?.dir) throw new HttpError(409, "the folder it goes into is not there");
        await space.mkdir(real.slice(0, -1).join("/"), real.at(-1) as string);
        changed();
        send(req, 201);
        return;
      }
      case "DELETE": {
        mustWrite();
        if (rel.length === 0) throw new HttpError(403, "a place itself can't be deleted");
        const arrived = await space.info(path).then(
          () => undefined,
          () => (kind === "files" ? ctx.arrivals.get(space.root, path) : undefined),
        );
        if (arrived) {
          // A file sent encrypted, deleted by the name it was sent under.
          preconditions(req, arrived.etag);
          await new FileBin(space).trash(arrived.file, user.username);
          ctx.arrivals.forget(space.root, path);
          changed();
          send(req, 204);
          return;
        }
        const existing = await space.info(path);
        if (!existing.dir) preconditions(req, etagOf(existing));
        if (to.extra) {
          // Only shown here: this folder doesn't any more, and the thing stays where it is.
          await takeOut(space, rel, to);
          changed();
          send(req, 204);
          return;
        }
        // Into the place's bin, as in Files.
        await new FileBin(space).trash(path, user.username);
        changed();
        send(req, 204);
        return;
      }
      case "COPY":
      case "MOVE": {
        await copyOrMove(req, user, { space, changed, kind }, c, rel, to);
        return;
      }
      case "PROPPATCH": {
        mustWrite();
        await space.info(path);
        await proppatch(req, [c.name, ...rel], async (modified) => {
          if (rel.length) await space.touch(path, modified);
        });
        return;
      }
      case "LOCK": {
        mustWrite();
        await lock(req, rel, c.name);
        return;
      }
      case "UNLOCK":
        send(req, 204);
        return;
      default:
        throw new HttpError(405, "method not allowed");
    }
  }

  function destinationOf(req: Request): string[] {
    const header = req.raw.headers.destination;
    if (!header) throw new HttpError(400, "Destination is missing");
    let url: URL;
    try {
      url = new URL(String(header), "http://localhost");
    } catch {
      throw new HttpError(400, "Destination is not a URL");
    }
    if (url.pathname !== DAV_PREFIX && !url.pathname.startsWith(`${DAV_PREFIX}/`))
      throw new HttpError(502, "the destination is not in this server's WebDAV");
    return segmentsOf(url.pathname);
  }

  async function copyOrMove(
    req: Request,
    user: User,
    from: { space: FileSpace; changed: () => void; kind: string },
    c: Extract<Collection, { kind: "place" }>,
    asked: string[],
    found: Followed,
  ): Promise<void> {
    const rel = found.path.split("/").filter(Boolean);
    const move = req.method === "MOVE";
    if (rel.length === 0) throw new HttpError(403, "a place itself can't be moved or copied");
    if (move && (!from.space.writable || found.inside))
      throw new HttpError(403, "you can only look at this folder");
    const dest = destinationOf(req);
    const target = await collectionOf(user, dest[0]);
    if (!target) throw new HttpError(409, "the folder it goes into is not there");
    if (target.kind === "labels")
      throw new HttpError(403, "these folders come from the labels, which are changed in Allod");
    if (target.kind !== "place")
      throw new HttpError(403, "Photos upload takes new files only (PUT them there)");
    const wanted = dest.slice(1);
    if (wanted.length === 0) throw new HttpError(403, "a place itself can't be replaced");
    const overwrite = String(req.raw.headers.overwrite ?? "T").toUpperCase() !== "F";
    const deep = String(req.raw.headers.depth ?? "infinity").toLowerCase() !== "0";
    const same = target.id === c.id;
    if (same && wanted.join("/") === asked.join("/"))
      throw new HttpError(403, "the source and the destination are the same");
    const dst = same
      ? { ...from, owner: undefined as User | undefined }
      : await ctx.space(user, target.id);
    if (!dst.space.writable) throw new HttpError(403, "you can only look at that folder");
    let there: Followed = { path: wanted.join("/"), inside: false, way: [] };
    if (dst.kind === "files") {
      there = await follow(dst.space, wanted);
      if (there.inside)
        throw new HttpError(403, "that folder is really in another one; change it there");
      if (move && found.extra) {
        await moveShown(from, dst, found, asked, there, same);
        send(req, 201);
        return;
      }
      const fresh = !(await dst.space.info(there.path).catch(notFound));
      if (fresh && !(await from.space.info(rel.join("/"))).dir)
        there = await putAnew(dst.space, there);
      if (same && there.extra && there.path === found.path) {
        if (!move) throw new HttpError(403, "that folder shows it already");
        // Into a folder that showed it: it is there for real now, once.
        there = { ...there, path: [there.extra.folder, wanted.at(-1)].filter(Boolean).join("/") };
        delete there.extra;
      }
    }
    const to = there.path.split("/");
    const source = await from.space.info(rel.join("/"));
    const parent = await dst.space.info(to.slice(0, -1).join("/")).catch(notFound);
    if (!parent?.dir) throw new HttpError(409, "the folder it goes into is not there");
    const existing = await dst.space.info(to.join("/")).catch(notFound);
    // Replaced is only a shown file's content: never a folder that is really somewhere else.
    if (there.extra && (existing?.dir || source.dir))
      throw new HttpError(403, "this is really in another folder; change it there");
    if (existing && !overwrite) throw new HttpError(412, `${to.at(-1)} is there already`);
    const name = to.at(-1) as string;
    const parentPath = to.slice(0, -1).join("/");
    if (same) {
      if (move) {
        await from.space.move(rel.join("/"), parentPath, name, { overwrite, saving: true });
        ctx.state.moveShares(c.id, rel.join("/"), to.join("/"));
      } else if (source.dir && !deep) {
        if (existing) await from.space.remove(to.join("/"));
        await from.space.mkdir(parentPath, name);
      } else await from.space.copy(rel.join("/"), parentPath, name, { overwrite });
      from.changed();
    } else {
      // An encrypted item's name is in its folder's names file, for its place's recipients:
      // it stays in its place (Files moves it within).
      if (await from.space.encryptedAt(await from.space.resolve(rel.join("/"))))
        throw new HttpError(403, "an encrypted item stays in its place");
      // Between two places: copied over (and then deleted, for a move).
      const bytes = source.dir ? await treeBytes(from.space, source.path) : source.size;
      const left = await room(dst.owner, existing?.size ?? 0);
      if (bytes > left)
        throw new QuotaError(
          `this needs ${formatBytes(bytes)}, but only ${formatBytes(left)} of the quota is left`,
        );
      if (existing) await dst.space.remove(to.join("/"));
      await copyAcross(from.space, source, dst.space, to.join("/"), deep || move);
      dst.changed();
      if (move) {
        await from.space.remove(rel.join("/"));
        from.changed();
      }
    }
    send(req, existing ? 204 : 201);
  }

  /** Another folder shows it instead: the thing itself stays where it is. */
  async function moveShown(
    from: { space: FileSpace; changed: () => void },
    dst: { space: FileSpace },
    source: Followed,
    asked: string[],
    to: Followed,
    same: boolean,
  ): Promise<void> {
    const parts = to.path.split("/");
    const name = parts.pop();
    if (!same || name !== asked.at(-1))
      throw new HttpError(403, "this is really in another folder; rename or move it there");
    if (await dst.space.info(to.path).catch(notFound))
      throw new HttpError(412, `${name} is there already`);
    await from.space.addPlace(source.path, parts.join("/"));
    await from.space.removePlace(source.extra?.folder ?? "", source.extra?.id ?? "");
    from.changed();
  }

  async function treeBytes(space: FileSpace, path: string): Promise<number> {
    let n = 0;
    for (const e of await space.list(path)) n += e.dir ? await treeBytes(space, e.path) : e.size;
    return n;
  }

  async function copyAcross(
    from: FileSpace,
    entry: Entry,
    to: FileSpace,
    path: string,
    deep: boolean,
  ): Promise<void> {
    const parts = path.split("/");
    if (entry.dir) {
      await to.mkdir(parts.slice(0, -1).join("/"), parts.at(-1) as string);
      if (!deep) return;
      for (const e of await from.list(entry.path))
        await copyAcross(from, e, to, `${path}/${e.name}`, true);
      return;
    }
    await to.write(path, createReadStream(await from.file(entry.path)), {
      modified: new Date(entry.modified),
    });
  }

  async function proppatch(
    req: Request,
    segments: string[],
    setModified: (date: Date) => Promise<void>,
  ): Promise<void> {
    const xml = await readText(req);
    const ns = namespaces(xml);
    const props = [...xml.matchAll(PROP_BLOCK)].flatMap((m) => elementsOf(m[2] ?? "", ns));
    // Accepted, not stored; only a file's date is kept (as its modification time).
    for (const p of props) {
      const isDate =
        (p.ns === "DAV:" && p.name === "getlastmodified") ||
        (p.ns === "urn:schemas-microsoft-com:" && p.name === "Win32LastModifiedTime");
      const at = Date.parse(p.value ?? "");
      if (isDate && Number.isFinite(at) && at > 0) await setModified(new Date(at));
    }
    const names = props
      .map((p, i) =>
        p.ns ? `<x${i}:${p.name} xmlns:x${i}="${esc(p.ns)}"/>` : `<${p.name} xmlns=""/>`,
      )
      .join("");
    multistatus(req, [
      `<D:response><D:href>${esc(hrefOf(segments, false))}</D:href>${names ? propstat(names, "200 OK") : ""}</D:response>`,
    ]);
  }

  /** LOCK, enough for Finder and Windows to write: a token, but nothing is really locked. */
  async function lock(req: Request, rel: string[], collection: string): Promise<void> {
    const xml = await readText(req);
    const refresh = /<(opaquelocktoken:[^>]+)>/.exec(String(req.raw.headers.if ?? ""));
    const token =
      !xml.trim() && refresh ? (refresh[1] as string) : `opaquelocktoken:${randomUUID()}`;
    const owner = /<(?:[\w.-]+:)?owner\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?owner\s*>/.exec(xml);
    const ownerText = owner ? (owner[1] ?? "").replace(/<[^>]*>/g, "").trim() : "";
    const seconds = /Second-(\d+)/i.exec(String(req.raw.headers.timeout ?? ""));
    const timeout = `Second-${Math.min(Number(seconds?.[1] ?? 3600), 86400)}`;
    const depth =
      String(req.raw.headers.depth ?? "infinity").toLowerCase() === "0" ? "0" : "infinity";
    const body = `<?xml version="1.0" encoding="utf-8"?>\n<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>${depth}</D:depth>${
      ownerText ? `<D:owner>${esc(ownerText)}</D:owner>` : ""
    }<D:timeout>${timeout}</D:timeout><D:locktoken><D:href>${esc(token)}</D:href></D:locktoken><D:lockroot><D:href>${esc(
      hrefOf([collection, ...rel], false),
    )}</D:href></D:lockroot></D:activelock></D:lockdiscovery></D:prop>\n`;
    send(req, 200, body, { "content-type": XML_TYPE, "lock-token": `<${token}>` });
  }

  // ---------- a place by label: a folder per label, with the files that have it ----------

  /**
   * Made from the labels, not folders on disk: to look at, and to save in the files that are
   * there. Labels are given and taken in Allod; deleting a folder here would else take them from
   * everything in it.
   */
  async function byLabel(
    req: Request,
    user: User,
    c: Extract<Collection, { kind: "labels" }>,
    rel: string[],
  ): Promise<void> {
    const { space, changed, owner } = await ctx.space(user, c.id);
    const lib = ctx.access(user, c.id);
    const { index } = await freshIndex(ctx, lib);
    const method = req.method;
    const refuse = () => {
      throw new HttpError(403, "these folders come from the labels, which are changed in Allod");
    };
    const labels = distinctNames(
      index
        .labels()
        .filter((l) => l.count > 0)
        .map((l) => ({ label: l.name, name: segmentName(l.name, c.id), dir: true }))
        .sort((a, b) => (a.label < b.label ? -1 : 1)),
    );
    const [folder, name, ...more] = rel;
    const label = labels.find((l) => l.shown === folder)?.label;
    const files =
      label === undefined
        ? []
        : distinctNames(
            index.all({ labels: [label], limit: 1_000_000 }).entries.sort((a, b) =>
              // The one known longest keeps the plain name when another comes.
              (a.added ?? "") === (b.added ?? "")
                ? a.path < b.path
                  ? -1
                  : 1
                : (a.added ?? "") < (b.added ?? "")
                  ? -1
                  : 1,
            ),
          );
    const file = name === undefined ? undefined : files.find((f) => f.shown === name);
    const there = more.length === 0 && (name !== undefined ? file : folder === undefined || label);
    if (!there) {
      if (["GET", "HEAD", "PROPFIND"].includes(method)) throw new HttpError(404, "no such file");
      refuse();
    }
    const dirAt = (segments: string[]): Resource => ({
      href: hrefOf([c.name, ...segments], true),
      name: segments.at(-1) ?? c.name,
      dir: true,
      size: 0,
      modified: new Date(index.lastRefresh || Date.now()),
      writable: false,
    });
    const fileAt = (f: Entry & { shown: string }): Resource => ({
      href: hrefOf([c.name, folder as string, f.shown], false),
      name: f.shown,
      dir: false,
      size: f.size,
      modified: new Date(f.modified),
      etag: etagOf(f),
      writable: space.writable,
    });

    switch (method) {
      case "PROPFIND": {
        const request = propRequest(await readText(req));
        const deep = depthOf(req) === "1";
        // As it is now, not as the index knew it.
        if (file) {
          const now = { ...(await space.info(file.path)), shown: file.shown };
          multistatus(req, [responseXml(fileAt(now), request)]);
          return;
        }
        const below = !deep
          ? []
          : folder === undefined
            ? labels.map((l) => dirAt([l.shown]))
            : files.map(fileAt);
        multistatus(
          req,
          [dirAt(folder === undefined ? [] : [folder]), ...below].map((r) =>
            responseXml(r, request),
          ),
        );
        return;
      }
      case "GET":
      case "HEAD": {
        if (file) {
          await sendFile(req, await space.file(file.path), {
            cache: "private, no-cache",
            untrusted: true,
          });
          return;
        }
        const names =
          folder === undefined ? labels.map((l) => `${l.shown}/`) : files.map((f) => f.shown);
        send(req, 200, `${names.join("\n")}\n`);
        return;
      }
      case "PUT": {
        if (!file) return refuse();
        if (!space.writable) throw new HttpError(403, "you can only look at this folder");
        if (req.raw.headers["content-range"])
          throw new HttpError(400, "send the whole file; partial PUT isn't supported");
        const existing = await space.info(file.path);
        preconditions(req, etagOf(existing));
        const left = await room(owner, existing.size);
        checkLength(req, left);
        const modified = modifiedHint(req);
        await space.write(file.path, req.raw, {
          overwrite: true,
          ...(Number.isFinite(left) ? { limit: left } : {}),
          ...(modified ? { modified } : {}),
        });
        changed();
        send(req, 204, "", {
          etag: etagOf(await space.info(file.path)),
          ...(modified ? { "x-oc-mtime": "accepted" } : {}),
        });
        return;
      }
      case "LOCK":
        if (!file || !space.writable) return refuse();
        await lock(req, rel, c.name);
        return;
      case "UNLOCK":
        send(req, 204);
        return;
      default:
        refuse();
    }
  }

  // ---------- an upload collection: into Photos ----------

  async function intake(
    req: Request,
    user: User,
    c: Extract<Collection, { kind: "intake" }>,
    rel: string[],
  ): Promise<void> {
    const key = `${user.id}:${c.lib.id}`;
    const method = req.method;
    const receipt = receipts.get(key, rel);
    const resource = (r: Receipt, segments: string[]): Resource => ({
      href: hrefOf(segments, r.dir),
      name: segments.at(-1) ?? c.name,
      dir: r.dir,
      size: r.size,
      modified: r.modified,
      ...(r.dir ? {} : { etag: etagOf(r) }),
      writable: true,
    });
    const owner = c.lib.ownerId === null ? undefined : ctx.state.userById(c.lib.ownerId);

    if (hidden(rel)) {
      if (method === "PUT") {
        await drain(req);
        send(req, 201);
      } else if (method === "DELETE" || method === "UNLOCK") send(req, 204);
      else if (method === "LOCK") await lock(req, rel, c.name);
      else if (method === "PROPPATCH") await proppatch(req, [c.name, ...rel], async () => {});
      else if ((method === "MOVE" || method === "COPY") && hidden(destinationOf(req)))
        send(req, 201);
      else throw new HttpError(404, "no such file");
      return;
    }

    switch (method) {
      case "PROPFIND": {
        const request = propRequest(await readText(req));
        const depth = depthOf(req);
        const segments = [c.name, ...rel];
        const self: Receipt | undefined =
          rel.length === 0
            ? {
                dir: true,
                size: 0,
                modified: (await stat(c.lib.path).catch(() => undefined))?.mtime ?? new Date(),
              }
            : receipt;
        if (!self) throw new HttpError(404, "nothing was sent here (Photos keeps what was)");
        const top = resource(self, segments);
        if (self.dir) top.quota = await quotaOf(owner, c.lib.path);
        const out = [responseXml(top, request)];
        if (self.dir && depth === "1")
          for (const [name, r] of receipts.children(key, rel))
            out.push(responseXml(resource(r, [...segments, name]), request));
        multistatus(req, out);
        return;
      }
      case "GET":
      case "HEAD": {
        if (rel.length === 0 || receipt?.dir) {
          send(req, 200, "Photos and videos put here go into Photos.\n");
          return;
        }
        if (!receipt) throw new HttpError(404, "no such file");
        if (method === "HEAD") {
          req.res.writeHead(200, {
            "content-length": receipt.size,
            "content-type": contentType(rel.at(-1) as string),
            etag: etagOf(receipt),
            "last-modified": receipt.modified.toUTCString(),
            "cache-control": "no-store",
          });
          req.res.end();
          return;
        }
        throw new HttpError(403, "what is sent here goes into Photos; open it there");
      }
      case "PUT": {
        if (rel.length === 0 || receipt?.dir) throw new HttpError(405, "this is a folder");
        if (req.raw.headers["content-range"])
          throw new HttpError(400, "send the whole file; partial PUT isn't supported");
        for (const part of rel)
          if (!validName(part)) throw new HttpError(400, `${part} is not a name a file can have`);
        if (JUNK.test(rel.join("/"))) {
          await drain(req);
          send(req, 201);
          return;
        }
        const name = rel.at(-1) as string;
        const held = !isMediaName(name);
        if (held && !isMediaName(withoutTempSuffix(name)))
          throw new HttpError(415, `${name} is not a photo or video; only those go into Photos`);
        preconditions(req, receipt ? etagOf(receipt) : undefined);
        const left = await room(owner);
        checkLength(req, left);
        const modified = modifiedHint(req) ?? new Date();
        const length = Number(req.raw.headers["content-length"]);
        if (length === 0) {
          // An empty file first (Finder, Windows), the real one after: nothing to take in yet.
          await drain(req);
          receipts.set(key, rel, { dir: false, size: 0, modified });
          send(req, receipt ? 204 : 201, "", { etag: etagOf({ size: 0, modified }) });
          return;
        }
        const { spool, root } = await spoolFor(c.lib);
        const id = randomBytes(8).toString("hex");
        const incoming = join(spool, `.incoming-${id}`);
        const file = join(incoming, ...rel);
        await mkdir(dirname(file), { recursive: true });
        let size = 0;
        const counter = async function* (source: AsyncIterable<Uint8Array>) {
          for await (const chunk of source) {
            size += chunk.length;
            if (size > left) throw new QuotaError("there is not enough room in the quota for this");
            yield chunk;
          }
        };
        try {
          await pipeline(req.raw, counter, createWriteStream(file, { flags: "wx" }));
          await utimes(file, modified, modified);
          await rename(incoming, join(spool, `${held ? ".held-" : ""}${id}`));
        } catch (error) {
          await rm(incoming, { recursive: true, force: true });
          throw error;
        }
        if (receipt?.held) await rm(receipt.held, { recursive: true, force: true });
        receipts.set(key, rel, {
          dir: false,
          size,
          modified,
          ...(held ? { held: join(spool, `.held-${id}`) } : {}),
        });
        if (!held) taken(c.lib, user, root);
        send(req, receipt ? 204 : 201, "", {
          etag: etagOf({ size, modified }),
          "x-oc-mtime": "accepted",
        });
        return;
      }
      case "MKCOL": {
        if (rel.length === 0 || receipt) throw new HttpError(405, "this is there already");
        for (const part of rel)
          if (!validName(part)) throw new HttpError(400, `${part} is not a name a folder can have`);
        receipts.set(key, rel, { dir: true, size: 0, modified: new Date() });
        send(req, 201);
        return;
      }
      case "DELETE": {
        // Only forgotten here: a backup app tidying up must not delete photos.
        if (rel.length === 0) throw new HttpError(403, "a place itself can't be deleted");
        if (!receipt) throw new HttpError(404, "no such file");
        for (const r of receipts.delete(key, rel))
          if (r.held) await rm(r.held, { recursive: true, force: true });
        send(req, 204);
        return;
      }
      case "MOVE": {
        // A file sent under a temporary name, now given its own: that is when it goes in.
        if (!receipt || receipt.dir) throw new HttpError(404, "no such file");
        const dest = destinationOf(req);
        const target = await collectionOf(user, dest[0]);
        if (target?.kind !== "intake" || target.lib.id !== c.lib.id)
          throw new HttpError(403, "what is sent to Photos stays there");
        const to = dest.slice(1);
        if (to.length === 0) throw new HttpError(403, "a place itself can't be replaced");
        for (const part of to)
          if (!validName(part)) throw new HttpError(400, `${part} is not a name a file can have`);
        const existing = receipts.get(key, to);
        if (existing && String(req.raw.headers.overwrite ?? "T").toUpperCase() === "F")
          throw new HttpError(412, `${to.at(-1)} is there already`);
        if (receipt.held) {
          if (!isMediaName(to.at(-1) as string))
            throw new HttpError(415, `${to.at(-1)} is not a photo or video`);
          const { spool, root } = await spoolFor(c.lib);
          const id = randomBytes(8).toString("hex");
          const incoming = join(spool, `.incoming-${id}`);
          const [file] = await filesBelow(receipt.held);
          if (!file) throw new HttpError(404, "no such file");
          await mkdir(dirname(join(incoming, ...to)), { recursive: true });
          await rename(file, join(incoming, ...to));
          await utimes(join(incoming, ...to), receipt.modified, receipt.modified).catch(() => {});
          await rename(incoming, join(spool, id));
          await rm(receipt.held, { recursive: true, force: true });
          taken(c.lib, user, root);
        }
        receipts.delete(key, rel);
        receipts.set(key, to, { dir: false, size: receipt.size, modified: receipt.modified });
        send(req, existing ? 204 : 201);
        return;
      }
      case "COPY":
        throw new HttpError(403, "what is sent to Photos can't be copied here");
      case "PROPPATCH":
        if (rel.length && !receipt) throw new HttpError(404, "no such file");
        await proppatch(req, [c.name, ...rel], async () => {});
        return;
      case "LOCK":
        await lock(req, rel, c.name);
        return;
      case "UNLOCK":
        send(req, 204);
        return;
      default:
        throw new HttpError(405, "method not allowed");
    }
  }

  /**
   * POST {"sha256": [...]} on an upload collection or in a Photos library's folder: answers
   * {"known": [...]}, those the library has or let go (an import would leave them out).
   */
  async function known(req: Request, user: User, c: Collection): Promise<void> {
    const lib =
      c.kind === "intake"
        ? c.lib
        : ctx.state.librariesFor(user.id).find((l) => l.id === c.id && l.app === "photos");
    if (!lib) throw new HttpError(405, "only a Photos library tells what it has");
    // JSON only: a form on another site can't send it without asking first.
    if (!String(req.raw.headers["content-type"] ?? "").startsWith("application/json"))
      throw new HttpError(415, "send JSON");
    let asked: unknown;
    try {
      asked = (JSON.parse(await readText(req)) as { sha256?: unknown }).sha256;
    } catch {
      asked = undefined;
    }
    if (
      !Array.isArray(asked) ||
      asked.length > 10_000 ||
      !asked.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))
    )
      throw new HttpError(400, 'send {"sha256": [...]}: up to 10,000 hashes, lower-case hex');
    const photos = await ctx.photoLibrary(lib);
    const out: string[] = [];
    for (const sha of asked as string[]) if (photos.has(sha)) out.push(sha);
    send(req, 200, JSON.stringify({ known: out }), { "content-type": "application/json" });
  }

  async function spoolFor(lib: LibraryAccess): Promise<{ spool: string; root: string }> {
    const library = await ctx.photoLibrary(lib);
    const spool = spoolOf(library.root);
    await mkdir(spool, { recursive: true });
    return { spool, root: library.root };
  }

  /** A file is in the spool: Photos takes it in soon (one job waiting per library is enough). */
  function taken(lib: LibraryAccess, user: User, root: string): void {
    lastPut.set(root, Date.now());
    ctx.queueJob(INTAKE_KIND, user.id, lib.id);
    ctx.usage.invalidate();
  }

  return async function handle(req: Request): Promise<void> {
    try {
      if (req.method === "OPTIONS") {
        send(req, 200, "", {
          dav: "1, 2, 3, calendar-access, addressbook",
          "ms-author-via": "DAV",
          allow: METHODS,
        });
        return;
      }
      const user = authenticate(req);
      const segments = segmentsOf(req.path);
      // Calendars and contacts (CalDAV, CardDAV); the root also says where they are.
      if (segments[0] && GROUPWARE_ROOTS.has(segments[0])) {
        await groupware.handle(req, user, segments);
        return;
      }
      if (segments.length === 0) {
        if (await groupware.root(req, user)) return;
        await root(req, user);
        return;
      }
      const c = await collectionOf(user, segments[0]);
      if (!c) throw new HttpError(404, "no such place");
      if (req.method === "POST") await known(req, user, c);
      else if (c.kind === "intake") await intake(req, user, c, segments.slice(1));
      else if (c.kind === "labels") await byLabel(req, user, c, segments.slice(1));
      else await place(req, user, c, segments.slice(1));
    } catch (error) {
      if (req.res.headersSent) {
        req.res.destroy();
        return;
      }
      let status = 500;
      let message = "something went wrong on the server";
      if (error instanceof HttpError || error instanceof FileSpaceError) {
        status = error.status;
        message = error.message;
      } else if (error instanceof QuotaError) {
        status = 507;
        message = error.message;
      } else if (error instanceof AccessError) {
        status = 404;
        message = error.message;
      } else if (error instanceof StateError) {
        status = 400;
        message = error.message;
      } else ctx.log(`webdav ${req.method} ${req.path}: ${(error as Error).stack ?? error}`);
      const headers: Record<string, string> = {};
      if (status === 401) headers["www-authenticate"] = 'Basic realm="Allod", charset="UTF-8"';
      if (status === 429) headers["retry-after"] = "60";
      // A body not read (a refused upload) isn't waited for.
      if (!req.raw.complete) headers.connection = "close";
      if (message.startsWith("<D:")) {
        send(
          req,
          status,
          `<?xml version="1.0" encoding="utf-8"?>\n<D:error xmlns:D="DAV:">${message}</D:error>\n`,
          { ...headers, "content-type": XML_TYPE },
        );
      } else send(req, status, `${message}\n`, headers);
    }
  };
}

/** "IMG_1.jpg.part" → "IMG_1.jpg": names apps upload under before renaming the file. */
function withoutTempSuffix(name: string): string {
  return name.replace(/(\.(part|partial|tmp|temp|filepart|upload|crdownload)|~)$/i, "");
}
