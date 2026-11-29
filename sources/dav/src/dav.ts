// Keeps calendars (CalDAV) or address books (CardDAV) of an account elsewhere in step with a
// library: each one there becomes a collection here, marked as kept in step with the account,
// and what changed there is copied in. One way: changes are made there (on the phone, in
// iCloud). Sync tokens (RFC 6578) when the server has them, else etags. What was deleted there
// is deleted here, or kept, as the account says. See "Calendar and contacts accounts" in
// spec/sources.md.

import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { CollectionError, type Collections, itemName } from "@allod/collections";
import { kid, kids, parseXml, type XmlNode } from "./xml.ts";

export type DavKind = "caldav" | "carddav";

export interface DavAccount {
  /** Its name in the library ("iCloud"); also the collections' `source`. */
  name: string;
  kind: DavKind;
  /** The server ("https://caldav.icloud.com/"), or a calendar home. */
  url: string;
  username: string;
  /** Minutes between syncs; 0: only by hand. */
  every: number;
  /** What was deleted there: deleted here too ("follow"), or kept ("keep"). */
  deletes: "follow" | "keep";
}

/**
 * How requests sign in: an Authorization header (Basic with an app password, or Bearer).
 * `plainOk`: plain HTTP and addresses on the server's own network allowed (an account an admin
 * set up with an http:// address); else every request must go to a public HTTPS server.
 */
export type DavAuth = (() => Promise<string>) & { plainOk?: boolean };

/** At most this much of one answer is read (a server sending without end is stopped). */
const MAX_ANSWER = 32 * 1024 * 1024;

/** An address requests may go to: HTTPS to a public host, unless `plainOk`. */
export function allowedUrl(url: string, plainOk = false): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (plainOk) return u.protocol === "https:" || u.protocol === "http:";
  if (u.protocol !== "https:") return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return false;
  // IP addresses of this machine, the local network, link-local (cloud metadata) and the like.
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
  }
  if (host.includes(":")) {
    if (
      host === "::" ||
      host === "::1" ||
      /^(fc|fd|fe8|fe9|fea|feb)/.test(host) ||
      host.startsWith("::ffff:")
    )
      return false;
  }
  return true;
}

/** Reads an answer, at most MAX_ANSWER of it. */
async function readText(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_ANSWER) {
      await reader.cancel().catch(() => {});
      throw new DavError("the server's answer is too big");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The auth with the account's rule for addresses. */
const forAccount = (auth: DavAuth, account: Pick<DavAccount, "url">): DavAuth =>
  Object.assign(() => auth(), {
    plainOk: account.url.startsWith("http:") || auth.plainOk === true,
  });

export const basicAuth =
  (username: string, password: string): DavAuth =>
  async () =>
    `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

export class DavError extends Error {
  readonly status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

export interface RemoteCollection {
  /** Absolute URL. */
  href: string;
  name: string;
  color?: string;
  ctag?: string;
  syncToken?: string;
}

interface Answer {
  href: string;
  /** A status of the response itself (sync-collection: 404 for deleted). */
  status?: number;
  props: Map<string, XmlNode>;
}

const DAV_NS =
  'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ic="http://apple.com/ns/ical/"';

/** One request; redirects followed by hand (keeping the method and body), at most five. */
async function request(
  method: string,
  url: string,
  auth: DavAuth,
  body?: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; url: string }> {
  let at = url;
  for (let hop = 0; hop < 6; hop++) {
    if (!allowedUrl(at, auth.plainOk))
      throw new DavError(
        `the server pointed to an address Allod doesn't go to (${new URL(at).host})`,
      );
    let res: Response;
    try {
      res = await fetch(at, {
        method,
        redirect: "manual",
        headers: {
          authorization: await auth(),
          ...(body !== undefined ? { "content-type": "application/xml; charset=utf-8" } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      throw new DavError(`the server can't be reached (${(error as Error).message})`);
    }
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      at = new URL(location, at).href;
      continue;
    }
    const text = await readText(res);
    if (res.status === 401 || res.status === 403)
      throw new DavError(
        "the server didn't take the username and password (an app password?)",
        res.status,
      );
    return { status: res.status, text, url: at };
  }
  throw new DavError("the server sent us around in circles");
}

/** A 207 Multi-Status, as responses with the props that came with 200. */
function multistatus(text: string, base: string): Answer[] {
  let root: XmlNode;
  try {
    root = parseXml(text);
  } catch {
    throw new DavError("the server's answer isn't WebDAV");
  }
  return kids(root, "response").map((r) => {
    const props = new Map<string, XmlNode>();
    for (const ps of kids(r, "propstat")) {
      const ok = /\s2\d\d\s/.test(` ${kid(ps, "status")?.text ?? ""} `);
      if (!ok) continue;
      for (const p of kid(ps, "prop")?.children ?? []) props.set(p.name, p);
    }
    const status = /\s(\d{3})\s/.exec(` ${kid(r, "status")?.text ?? ""} `)?.[1];
    return {
      href: new URL((kid(r, "href")?.text ?? "").trim(), base).href,
      ...(status ? { status: Number(status) } : {}),
      props,
    };
  });
}

async function propfind(url: string, auth: DavAuth, depth: "0" | "1", props: string) {
  const r = await request(
    "PROPFIND",
    url,
    auth,
    `<?xml version="1.0" encoding="utf-8"?><d:propfind ${DAV_NS}><d:prop>${props}</d:prop></d:propfind>`,
    { depth },
  );
  if (r.status !== 207)
    throw new DavError(`the server answered ${r.status} to a look at ${url}`, r.status);
  return { answers: multistatus(r.text, r.url), url: r.url };
}

const hrefIn = (n: XmlNode | undefined, base: string) => {
  const h = kid(n, "href")?.text.trim();
  return h ? new URL(h, base).href : undefined;
};

/** The calendars or address books of an account. */
export async function discover(
  account: Pick<DavAccount, "kind" | "url">,
  given: DavAuth,
): Promise<RemoteCollection[]> {
  const auth = forAccount(given, account);
  const start = new URL(account.url);
  if (start.pathname === "/" || start.pathname === "")
    start.pathname = `/.well-known/${account.kind}`;
  // Who the user is, then where their calendars or address books live.
  let home: string | undefined;
  const homeProp = account.kind === "caldav" ? "calendar-home-set" : "addressbook-home-set";
  const me = await propfind(start.href, auth, "0", "<d:current-user-principal/>");
  const principal = hrefIn(me.answers[0]?.props.get("current-user-principal"), me.url) ?? me.url;
  const p = await propfind(
    principal,
    auth,
    "0",
    account.kind === "caldav" ? "<c:calendar-home-set/>" : "<card:addressbook-home-set/>",
  );
  home = hrefIn(p.answers[0]?.props.get(homeProp), p.url);
  home ??= me.url;
  const list = await propfind(
    home,
    auth,
    "1",
    "<d:resourcetype/><d:displayname/><ic:calendar-color/><cs:getctag/><d:sync-token/><c:supported-calendar-component-set/>",
  );
  const want = account.kind === "caldav" ? "calendar" : "addressbook";
  const out: RemoteCollection[] = [];
  for (const a of list.answers) {
    const type = a.props.get("resourcetype");
    if (!type || !kid(type, want)) continue;
    if (account.kind === "caldav") {
      // Without the set, a calendar of events is assumed; with it, events or tasks are wanted.
      const comps = kids(a.props.get("supported-calendar-component-set"), "comp").map((c) =>
        (c.attrs.name ?? "").toUpperCase(),
      );
      if (comps.length && !comps.includes("VEVENT") && !comps.includes("VTODO")) continue;
    }
    const color = a.props.get("calendar-color")?.text.trim();
    const ctag = a.props.get("getctag")?.text.trim();
    const token = a.props.get("sync-token")?.text.trim();
    out.push({
      href: a.href,
      name:
        a.props.get("displayname")?.text.trim() ||
        decodeURIComponent(a.href.replace(/\/$/, "").split("/").at(-1) ?? "") ||
        want,
      ...(color ? { color: color.slice(0, 7) } : {}),
      ...(ctag ? { ctag } : {}),
      ...(token ? { syncToken: token } : {}),
    });
  }
  return out;
}

/** What is known of an account's collections from the last sync. */
export interface DavState {
  collections: Record<
    string,
    {
      id: string;
      ctag?: string;
      token?: string;
      items: Record<string, { etag: string; name: string }>;
    }
  >;
  lastSync?: string;
  lastError?: string | null;
}

export interface DavSummary {
  collections: number;
  added: number;
  changed: number;
  deleted: number;
}

const ext = (kind: DavKind) => (kind === "caldav" ? ".ics" : ".vcf");

/** The file name an item gets here: its name there if it is a fine one, else from its UID. */
function nameFor(href: string, text: string, kind: DavKind, taken: Set<string>): string {
  const last = decodeURIComponent(href.split("/").at(-1) ?? "");
  let name =
    last.endsWith(ext(kind)) && /^[^\\/:*?"<>|\0]{1,200}$/.test(last) && !last.startsWith(".")
      ? last
      : undefined;
  if (!name) {
    const uid = /^UID:(.+)$/m.exec(text.replace(/\r\n[ \t]/g, ""))?.[1]?.trim();
    name = itemName(uid || createHash("sha256").update(href).digest("hex").slice(0, 24), ext(kind));
  }
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = name.replace(/(\.\w+)$/, `-${n}$1`);
  return name;
}

/** Fetches items (multiget, else one by one): their text and etag, by href. */
async function fetchItems(
  collection: string,
  hrefs: string[],
  kind: DavKind,
  auth: DavAuth,
): Promise<Map<string, { text: string; etag: string }>> {
  const out = new Map<string, { text: string; etag: string }>();
  const report = kind === "caldav" ? "c:calendar-multiget" : "card:addressbook-multiget";
  const data = kind === "caldav" ? "c:calendar-data" : "card:address-data";
  for (let i = 0; i < hrefs.length; i += 50) {
    const batch = hrefs.slice(i, i + 50);
    const body = `<?xml version="1.0" encoding="utf-8"?><${report} ${DAV_NS}><d:prop><d:getetag/><${data}/></d:prop>${batch
      .map((h) => `<d:href>${escapeXml(new URL(h).pathname)}</d:href>`)
      .join("")}</${report}>`;
    const r = await request("REPORT", collection, auth, body, { depth: "1" });
    if (r.status === 207) {
      for (const a of multistatus(r.text, r.url)) {
        const text = (a.props.get("calendar-data") ?? a.props.get("address-data"))?.text;
        if (text) out.set(a.href, { text, etag: a.props.get("getetag")?.text.trim() ?? "" });
      }
    }
    // Servers without multiget, or items it left out: one by one.
    for (const h of batch) {
      if (out.has(h)) continue;
      const g = await request("GET", h, auth);
      if (g.status === 200) out.set(h, { text: g.text, etag: "" });
    }
  }
  return out;
}

const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** What changed in a collection since the last sync: by its sync token, else by etags. */
async function changes(
  remote: RemoteCollection,
  known: DavState["collections"][string],
  auth: DavAuth,
): Promise<{ changed: Map<string, string>; deleted: string[]; token?: string }> {
  if (known.token && remote.syncToken) {
    const r = await request(
      "REPORT",
      remote.href,
      auth,
      `<?xml version="1.0" encoding="utf-8"?><d:sync-collection ${DAV_NS}><d:sync-token>${escapeXml(known.token)}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`,
    );
    if (r.status === 207) {
      const root = parseXml(r.text);
      const changed = new Map<string, string>();
      const deleted: string[] = [];
      for (const a of multistatus(r.text, r.url)) {
        if (a.href === remote.href) continue;
        if (a.status === 404) deleted.push(a.href);
        else changed.set(a.href, a.props.get("getetag")?.text.trim() ?? "");
      }
      const token = kid(root, "sync-token")?.text.trim();
      return { changed, deleted, ...(token ? { token } : {}) };
    }
    // A token it no longer knows: from the start, by etags.
  }
  const list = await propfind(remote.href, auth, "1", "<d:getetag/><d:resourcetype/>");
  const now = new Map<string, string>();
  for (const a of list.answers) {
    if (
      a.href === remote.href ||
      a.href === list.url ||
      kid(a.props.get("resourcetype"), "collection")
    )
      continue;
    now.set(a.href, a.props.get("getetag")?.text.trim() ?? "");
  }
  const changed = new Map([...now].filter(([h, e]) => !e || known.items[h]?.etag !== e));
  const deleted = Object.keys(known.items).filter((h) => !now.has(h));
  return { changed, deleted, ...(remote.syncToken ? { token: remote.syncToken } : {}) };
}

/** Where an account's sync state is kept (a cache: without it, the next sync starts over). */
export const statePath = (store: Collections, account: string) =>
  join(
    store.root,
    ".allod",
    "sources",
    "dav",
    `${createHash("sha256").update(account).digest("hex").slice(0, 16)}.json`,
  );

export async function readState(store: Collections, account: string): Promise<DavState> {
  try {
    return JSON.parse(await readFile(statePath(store, account), "utf8")) as DavState;
  } catch {
    return { collections: {} };
  }
}

async function writeState(store: Collections, account: string, state: DavState): Promise<void> {
  const { writeFile, rename } = await import("node:fs/promises");
  const path = statePath(store, account);
  await mkdir(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(state));
  await rename(tmp, path);
}

/**
 * Brings the library in step with the account: its collections found (new ones made here,
 * renamed and recoloured ones followed), then in each what changed copied in.
 */
export async function syncAccount(
  store: Collections,
  account: DavAccount,
  given: DavAuth,
  onProgress: (done: number, total: number, name: string) => void = () => {},
): Promise<DavSummary> {
  const auth = forAccount(given, account);
  const state = await readState(store, account.name);
  const summary: DavSummary = { collections: 0, added: 0, changed: 0, deleted: 0 };
  try {
    const remotes = await discover(account, auth);
    const here = new Map((await store.list()).map((c) => [c.id, c]));
    let done = 0;
    for (const remote of remotes) {
      onProgress(done++, remotes.length, remote.name);
      let known = state.collections[remote.href];
      const local = known ? here.get(known.id) : undefined;
      if (!known || !local) {
        // New there (or removed here): made again, empty, and read from the start.
        const id = await store.create(remote.name, remote.color ? { color: remote.color } : {});
        await store.setInfo(id, { source: account.name });
        known = { id, items: {} };
        state.collections[remote.href] = known;
      } else if (local.name !== remote.name || (remote.color && local.color !== remote.color)) {
        await store.setInfo(known.id, {
          name: remote.name,
          ...(remote.color ? { color: remote.color } : {}),
        });
      }
      summary.collections++;
      if (remote.ctag && known.ctag === remote.ctag && Object.keys(known.items).length) continue;
      const { changed: all, deleted, token } = await changes(remote, known, auth);
      // Items live on the collection's server: an address elsewhere is not followed.
      const origin = new URL(remote.href).origin;
      const changed = new Map([...all].filter(([h]) => new URL(h).origin === origin));
      const fetched = await fetchItems(remote.href, [...changed.keys()], account.kind, auth);
      const taken = new Set(Object.values(known.items).map((i) => i.name.toLowerCase()));
      for (const [href, item] of fetched) {
        const before = known.items[href];
        const name = before?.name ?? nameFor(href, item.text, account.kind, taken);
        taken.add(name.toLowerCase());
        const old = before ? await store.item(known.id, name).catch(() => undefined) : undefined;
        if (!old || old.text !== item.text) {
          await store.put(known.id, name, item.text, { fromSource: true });
          if (before) summary.changed++;
          else summary.added++;
        }
        known.items[href] = { etag: item.etag || changed.get(href) || "", name };
      }
      for (const href of deleted) {
        const was = known.items[href];
        if (!was) continue;
        if (account.deletes === "follow") {
          await store.delete(known.id, was.name, { fromSource: true }).catch((e) => {
            if (!(e instanceof CollectionError && e.status === 404)) throw e;
          });
          summary.deleted++;
        }
        delete known.items[href];
      }
      if (token) known.token = token;
      if (remote.ctag) known.ctag = remote.ctag;
      await writeState(store, account.name, state);
    }
    // Gone there: kept here as an ordinary collection (it can be changed, or deleted, here).
    for (const [href, known] of Object.entries(state.collections)) {
      if (remotes.some((r) => r.href === href)) continue;
      if (here.has(known.id)) await store.setInfo(known.id, { source: null });
      delete state.collections[href];
    }
    state.lastSync = new Date().toISOString();
    state.lastError = null;
    await writeState(store, account.name, state);
    return summary;
  } catch (error) {
    state.lastError = (error as Error).message;
    await writeState(store, account.name, state).catch(() => {});
    throw error;
  }
}

// ---------- the accounts of a library (accounts.toml, never a password) ----------

export const ACCOUNTS_FILE = "accounts.toml";

/** Where to start for well-known services (CalDAV, CardDAV). */
export const PRESETS: Record<string, { label: string; caldav: string; carddav: string }> = {
  icloud: {
    label: "iCloud",
    caldav: "https://caldav.icloud.com/",
    carddav: "https://contacts.icloud.com/",
  },
  fastmail: {
    label: "Fastmail",
    caldav: "https://caldav.fastmail.com/",
    carddav: "https://carddav.fastmail.com/",
  },
};

export async function readAccounts(root: string, kind: DavKind): Promise<DavAccount[]> {
  const { parse } = await import("smol-toml");
  let raw: { account?: unknown[] };
  try {
    raw = parse(await readFile(join(root, ACCOUNTS_FILE), "utf8")) as { account?: unknown[] };
  } catch {
    return [];
  }
  const out: DavAccount[] = [];
  for (const a of raw.account ?? []) {
    const r = a as Record<string, unknown>;
    if (typeof r.name !== "string" || typeof r.url !== "string" || typeof r.username !== "string")
      continue;
    out.push({
      name: r.name,
      kind,
      url: r.url,
      username: r.username,
      every: typeof r.every === "number" ? r.every : 30,
      deletes: r.deletes === "keep" ? "keep" : "follow",
    });
  }
  return out;
}

export async function writeAccounts(root: string, accounts: DavAccount[]): Promise<void> {
  const { stringify } = await import("smol-toml");
  const { writeFile, rename } = await import("node:fs/promises");
  await mkdir(root, { recursive: true });
  const text = `# Accounts this library is kept in step with (passwords are kept by the server, encrypted).\n# See spec/sources.md.\n\n${stringify(
    {
      account: accounts.map(({ kind: _kind, ...a }) => a),
    },
  )}\n`;
  const tmp = join(root, `.${ACCOUNTS_FILE}.${process.pid}.tmp`);
  await writeFile(tmp, text);
  await rename(tmp, join(root, ACCOUNTS_FILE));
}
