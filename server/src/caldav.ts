// CalDAV and CardDAV (RFC 4791, RFC 6352) on Allod's WebDAV: phones (iOS, DAVx5) and Thunderbird
// sync calendars and contacts with the same files the web app shows. Every calendar and
// address book a user may see is a collection below their home:
//
//   /dav/principals/<user>/             who they are, where their homes are
//   /dav/calendars/<lib>~<calendar>/    a calendar: an .ics file per event or task
//   /dav/contacts/<lib>~<book>/         an address book: a .vcf file per contact
//
// Clients find out what changed by the collection's ctag and each item's etag (no sync tokens).
// Signing in is WebDAV's: a username and an app password. See spec/calendar.md.

import { CollectionError, type Collections } from "@allod/collections";
import type { Context } from "./context.ts";
import { HttpError, type Request } from "./http.ts";
import type { Library, User } from "./state.ts";

const NS = {
  D: "DAV:",
  C: "urn:ietf:params:xml:ns:caldav",
  CR: "urn:ietf:params:xml:ns:carddav",
  CS: "http://calendarserver.org/ns/",
  A: "http://apple.com/ns/ical/",
} as const;
const XMLNS = Object.entries(NS)
  .map(([k, v]) => `xmlns:${k}="${v}"`)
  .join(" ");
/** Sync tokens are URIs (RFC 6578); the number after this is the collection's change count. */
const SYNC_PREFIX = "urn:allod:sync:";
export const GROUPWARE_ROOTS = new Set(["principals", "calendars", "contacts"]);

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const href = (parts: string[], dir: boolean) =>
  `/dav/${parts.map(encodeURIComponent).join("/")}${dir ? "/" : ""}`;

/** A property asked for: its namespace and name. */
interface Prop {
  ns: string;
  name: string;
}

/** The properties a PROPFIND or REPORT asks for; undefined for allprop (or no body). */
function askedProps(xml: string): Prop[] | undefined {
  if (!xml.trim() || /<(?:[\w.-]+:)?allprop\b/.test(xml)) return undefined;
  const ns = new Map<string, string>();
  for (const m of xml.matchAll(/xmlns(?::([\w.-]+))?\s*=\s*"([^"]*)"/g))
    ns.set(m[1] ?? "", m[2] ?? "");
  const inner = /<(?:[\w.-]+:)?prop\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?prop>/.exec(xml)?.[1] ?? "";
  const out: Prop[] = [];
  for (const m of inner.matchAll(/<(?:([\w.-]+):)?([\w.-]+)[^>]*?\/?>/g)) {
    if (m[0].startsWith("</")) continue;
    out.push({ ns: ns.get(m[1] ?? "") ?? "", name: m[2] as string });
  }
  return out;
}

const key = (p: Prop) => `${p.ns}|${p.name}`;
const prefixOf = (ns: string) => Object.entries(NS).find(([, v]) => v === ns)?.[0];

/** A resource's properties: a value (XML inside the element) per namespace|name. */
type Props = Map<string, string>;

function propsXml(href: string, props: Props, asked: Prop[] | undefined): string {
  let found = "";
  let missing = "";
  const write = (p: Prop, value: string | undefined) => {
    const prefix = prefixOf(p.ns);
    const tag = prefix ? `${prefix}:${p.name}` : p.name;
    const attr = prefix ? "" : ` xmlns="${esc(p.ns)}"`;
    const el =
      value === undefined || value === "" ? `<${tag}${attr}/>` : `<${tag}${attr}>${value}</${tag}>`;
    if (value === undefined) missing += el;
    else found += el;
  };
  if (asked) for (const p of asked) write(p, props.get(key(p)));
  else
    for (const [k, v] of props) {
      const [ns, name] = k.split("|") as [string, string];
      write({ ns, name }, v);
    }
  return `<D:response><D:href>${esc(href)}</D:href>${
    found
      ? `<D:propstat><D:prop>${found}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`
      : ""
  }${missing ? `<D:propstat><D:prop>${missing}</D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>` : ""}</D:response>`;
}

function multistatus(req: Request, responses: string[], after = ""): void {
  const body = `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus ${XMLNS}>${responses.join("")}${after}</D:multistatus>\n`;
  req.res.writeHead(207, {
    "content-type": "application/xml; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  req.res.end(req.method === "HEAD" ? undefined : body);
}

function send(req: Request, status: number, body = "", headers: Record<string, string> = {}) {
  req.res.writeHead(status, {
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...headers,
  });
  req.res.end(req.method === "HEAD" ? undefined : body);
}

const P = (ns: string, name: string) => `${ns}|${name}`;

interface Kind {
  root: "calendars" | "contacts";
  app: "calendar" | "contacts";
  ext: string;
  type: string;
  /** resourcetype child for a collection. */
  marker: string;
  data: string;
  multiget: string;
}

const CAL: Kind = {
  root: "calendars",
  app: "calendar",
  ext: ".ics",
  type: "text/calendar; charset=utf-8",
  marker: "<C:calendar/>",
  data: P(NS.C, "calendar-data"),
  multiget: "calendar-multiget",
};
const CARD: Kind = {
  root: "contacts",
  app: "contacts",
  ext: ".vcf",
  type: "text/vcard; charset=utf-8",
  marker: "<CR:addressbook/>",
  data: P(NS.CR, "address-data"),
  multiget: "addressbook-multiget",
};

export function buildGroupware(ctx: Context) {
  const storeOf = (lib: Library): Collections =>
    lib.app === "calendar" ? ctx.calendarLibrary(lib).store : ctx.contactsLibrary(lib).store;

  /** The libraries of a kind the user may see. */
  const libsOf = (user: User, kind: Kind) =>
    ctx.state.librariesFor(user.id).filter((l) => l.app === kind.app);

  /** "<lib>~<collection>" → the library and collection. */
  const collectionOf = (user: User, kind: Kind, segment: string) => {
    const m = /^(\d+)~(.+)$/.exec(segment);
    if (!m) throw new HttpError(404, "no such collection");
    const lib = libsOf(user, kind).find((l) => l.id === Number(m[1]));
    if (!lib) throw new HttpError(404, "no such collection");
    return { lib, store: storeOf(lib), id: m[2] as string, writable: lib.role !== "read" };
  };

  const principalProps = (user: User): Props =>
    new Map([
      [P(NS.D, "resourcetype"), "<D:collection/><D:principal/>"],
      [P(NS.D, "displayname"), esc(user.displayName)],
      [
        P(NS.D, "current-user-principal"),
        `<D:href>${href(["principals", user.username], true)}</D:href>`,
      ],
      [P(NS.D, "principal-URL"), `<D:href>${href(["principals", user.username], true)}</D:href>`],
      [P(NS.C, "calendar-home-set"), `<D:href>${href(["calendars"], true)}</D:href>`],
      [P(NS.CR, "addressbook-home-set"), `<D:href>${href(["contacts"], true)}</D:href>`],
    ]);

  const privileges = (writable: boolean) =>
    `<D:privilege><D:read/></D:privilege><D:privilege><D:read-current-user-privilege-set/></D:privilege>${
      writable
        ? "<D:privilege><D:write/></D:privilege><D:privilege><D:write-content/></D:privilege><D:privilege><D:write-properties/></D:privilege><D:privilege><D:bind/></D:privilege><D:privilege><D:unbind/></D:privilege>"
        : ""
    }`;

  async function collectionProps(
    user: User,
    kind: Kind,
    c: { lib: Library; store: Collections; id: string; writable: boolean },
  ): Promise<Props> {
    const info = await c.store.info(c.id);
    const shared = c.lib.ownerId !== user.id;
    const props: Props = new Map([
      [P(NS.D, "resourcetype"), `<D:collection/>${kind.marker}`],
      [P(NS.D, "displayname"), esc(shared ? `${info.name} (${c.lib.name})` : info.name)],
      [P(NS.CS, "getctag"), esc(info.ctag)],
      [
        P(NS.D, "current-user-principal"),
        `<D:href>${href(["principals", user.username], true)}</D:href>`,
      ],
      // Kept in step with an account elsewhere: read only here (change it there).
      [P(NS.D, "current-user-privilege-set"), privileges(c.writable && !info.source)],
      [
        P(NS.D, "supported-report-set"),
        `<D:supported-report><D:report>${kind === CAL ? "<C:calendar-multiget/>" : "<CR:addressbook-multiget/>"}</D:report></D:supported-report><D:supported-report><D:report>${kind === CAL ? "<C:calendar-query/>" : "<CR:addressbook-query/>"}</D:report></D:supported-report><D:supported-report><D:report><D:sync-collection/></D:report></D:supported-report>`,
      ],
      [P(NS.D, "sync-token"), esc(`${SYNC_PREFIX}${await c.store.syncToken(c.id)}`)],
    ]);
    if (kind === CAL) {
      props.set(
        P(NS.C, "supported-calendar-component-set"),
        '<C:comp name="VEVENT"/><C:comp name="VTODO"/>',
      );
      if (info.color) props.set(P(NS.A, "calendar-color"), esc(info.color));
      if (info.description) props.set(P(NS.C, "calendar-description"), esc(info.description));
    } else if (info.description)
      props.set(P(NS.CR, "addressbook-description"), esc(info.description));
    return props;
  }

  const itemProps = (kind: Kind, item: { etag: string; size: number; modified: Date }): Props =>
    new Map([
      [P(NS.D, "resourcetype"), ""],
      [P(NS.D, "getetag"), esc(item.etag)],
      [P(NS.D, "getcontenttype"), kind.type],
      [P(NS.D, "getcontentlength"), String(item.size)],
      [P(NS.D, "getlastmodified"), item.modified.toUTCString()],
    ]);

  async function readBody(req: Request): Promise<string> {
    const cached = (req as Request & { davBody?: string }).davBody;
    if (cached !== undefined) return cached;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req.raw) {
      size += (c as Buffer).length;
      if (size > 16 * 1024 * 1024) throw new HttpError(413, "too large");
      chunks.push(c as Buffer);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    (req as Request & { davBody?: string }).davBody = text;
    return text;
  }

  const depthOf = (req: Request) => (String(req.raw.headers.depth ?? "1") === "0" ? 0 : 1);

  /** The principal's properties at the WebDAV root (how clients find their way). */
  async function root(req: Request, user: User): Promise<boolean> {
    if (req.method !== "PROPFIND") return false;
    const body = await readBody(req);
    if (!/current-user-principal|calendar-home-set|addressbook-home-set|principal-URL/.test(body))
      return false;
    const props = principalProps(user);
    props.set(P(NS.D, "resourcetype"), "<D:collection/>");
    multistatus(req, [propsXml("/dav/", props, askedProps(body))]);
    return true;
  }

  async function handle(req: Request, user: User, segments: string[]): Promise<void> {
    const [top, second, third] = segments;
    if (req.method === "OPTIONS") {
      send(req, 200, "", {
        dav: "1, 2, 3, calendar-access, addressbook",
        allow: "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCALENDAR, MKCOL",
      });
      return;
    }
    if (top === "principals") {
      if (req.method !== "PROPFIND") throw new HttpError(405, "PROPFIND here");
      if (second && second !== user.username) throw new HttpError(404, "no such principal");
      const body = await readBody(req);
      multistatus(req, [
        propsXml(href(["principals", user.username], true), principalProps(user), askedProps(body)),
      ]);
      return;
    }
    const kind = top === "calendars" ? CAL : CARD;
    if (!second) {
      // The home: every calendar (or address book) the user may see.
      if (req.method === "MKCALENDAR" || req.method === "MKCOL")
        throw new HttpError(403, "make it inside the home");
      if (req.method !== "PROPFIND") throw new HttpError(405, "PROPFIND here");
      const body = await readBody(req);
      const asked = askedProps(body);
      const home: Props = new Map([
        [P(NS.D, "resourcetype"), "<D:collection/>"],
        [P(NS.D, "displayname"), kind === CAL ? "Calendars" : "Contacts"],
        [
          P(NS.D, "current-user-principal"),
          `<D:href>${href(["principals", user.username], true)}</D:href>`,
        ],
        [P(NS.D, "current-user-privilege-set"), privileges(true)],
      ]);
      const out = [propsXml(href([kind.root], true), home, asked)];
      if (depthOf(req) === 1) {
        for (const lib of libsOf(user, kind)) {
          const store = storeOf(lib);
          for (const info of await store.list()) {
            const c = { lib, store, id: info.id, writable: lib.role !== "read" };
            out.push(
              propsXml(
                href([kind.root, `${lib.id}~${info.id}`], true),
                await collectionProps(user, kind, c),
                asked,
              ),
            );
          }
        }
      }
      multistatus(req, out);
      return;
    }
    if (!third && (req.method === "MKCALENDAR" || req.method === "MKCOL")) {
      // A new calendar: in the user's own library, named by its displayname.
      const lib = libsOf(user, kind).find((l) => l.ownerId === user.id);
      if (!lib) throw new HttpError(403, "you have no library of your own for it");
      const body = await readBody(req);
      const name =
        /<(?:[\w.-]+:)?displayname[^>]*>([^<]*)</.exec(body)?.[1]?.trim() ||
        decodeURIComponent(second).replace(/^\d+~/, "");
      await storeOf(lib).create(name, {});
      send(req, 201);
      return;
    }
    const c = collectionOf(user, kind, second);
    if (!third) {
      if (req.method === "PROPFIND") {
        const body = await readBody(req);
        const asked = askedProps(body);
        const out = [
          propsXml(href([kind.root, second], true), await collectionProps(user, kind, c), asked),
        ];
        if (depthOf(req) === 1)
          for (const item of await c.store.items(c.id))
            out.push(
              propsXml(href([kind.root, second, item.name], false), itemProps(kind, item), asked),
            );
        multistatus(req, out);
        return;
      }
      if (req.method === "REPORT" && /<(?:[\w.-]+:)?sync-collection\b/.test(await readBody(req))) {
        // What changed since a token (RFC 6578): written items with what was asked, deleted
        // ones as 404; no token: everything.
        const body = await readBody(req);
        const asked = askedProps(body) ?? [];
        const wantsData = asked.some((p) => key(p) === kind.data);
        const given = /<(?:[\w.-]+:)?sync-token[^>]*>([^<]*)</.exec(body)?.[1]?.trim() ?? "";
        let token: string;
        let changed: string[];
        let deleted: string[] = [];
        if (!given) {
          token = await c.store.syncToken(c.id);
          changed = (await c.store.items(c.id)).map((i) => i.name);
        } else {
          try {
            ({ token, changed, deleted } = await c.store.changesSince(
              c.id,
              given.startsWith(SYNC_PREFIX) ? given.slice(SYNC_PREFIX.length) : "x",
            ));
          } catch {
            const error = `<?xml version="1.0" encoding="utf-8"?>\n<D:error xmlns:D="DAV:"><D:valid-sync-token/></D:error>\n`;
            send(req, 403, error, { "content-type": "application/xml; charset=utf-8" });
            return;
          }
        }
        const out: string[] = [];
        for (const name of changed) {
          const item = await c.store.item(c.id, name).catch(() => undefined);
          if (!item) continue;
          const props = itemProps(kind, item);
          if (wantsData) props.set(kind.data, esc(item.text));
          out.push(
            propsXml(
              href([kind.root, second, name], false),
              props,
              asked.length ? asked : undefined,
            ),
          );
        }
        for (const name of deleted)
          out.push(
            `<D:response><D:href>${esc(href([kind.root, second, name], false))}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`,
          );
        multistatus(req, out, `<D:sync-token>${esc(`${SYNC_PREFIX}${token}`)}</D:sync-token>`);
        return;
      }
      if (req.method === "REPORT") {
        const body = await readBody(req);
        const asked = askedProps(body) ?? [];
        const wantsData = asked.some((p) => key(p) === kind.data);
        let names: string[];
        if (new RegExp(`<(?:[\\w.-]+:)?${kind.multiget}\\b`).test(body)) {
          names = [...body.matchAll(/<(?:[\w.-]+:)?href[^>]*>([^<]+)</g)].map((m) =>
            decodeURIComponent((m[1] as string).trim().replace(/\/$/, "").split("/").at(-1) ?? ""),
          );
        } else names = (await c.store.items(c.id)).map((i) => i.name);
        // A query for tasks only (or events only) gets those.
        const comp =
          kind === CAL
            ? /<(?:[\w.-]+:)?comp-filter[^>]*name="(VEVENT|VTODO)"/i.exec(body)?.[1]
            : undefined;
        const out: string[] = [];
        for (const name of names) {
          const item = await c.store.item(c.id, name).catch(() => undefined);
          const at = href([kind.root, second, name], false);
          if (!item) {
            out.push(
              `<D:response><D:href>${esc(at)}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`,
            );
            continue;
          }
          if (comp && !item.text.toUpperCase().includes(`BEGIN:${comp.toUpperCase()}`)) continue;
          const props = itemProps(kind, item);
          if (wantsData) props.set(kind.data, esc(item.text));
          out.push(propsXml(at, props, asked.length ? asked : undefined));
        }
        multistatus(req, out);
        return;
      }
      if (req.method === "PROPPATCH") {
        if (!c.writable) throw new HttpError(403, "you can only look at this");
        const body = await readBody(req);
        const name = /<(?:[\w.-]+:)?displayname[^>]*>([^<]*)</.exec(body)?.[1];
        const color = /<(?:[\w.-]+:)?calendar-color[^>]*>([^<]*)</.exec(body)?.[1];
        await c.store.setInfo(c.id, {
          ...(name !== undefined ? { name: name.trim() } : {}),
          ...(color !== undefined ? { color: color.trim() } : {}),
        });
        multistatus(req, [propsXml(href([kind.root, second], true), new Map(), [])]);
        return;
      }
      if (req.method === "DELETE") {
        if (!c.writable || c.lib.ownerId !== user.id)
          throw new HttpError(403, "not yours to remove");
        await c.store.remove(c.id);
        send(req, 204);
        return;
      }
      throw new HttpError(405, "not here");
    }
    // An item.
    const name = third;
    if (!name.endsWith(kind.ext)) throw new HttpError(404, "no such item");
    try {
      if (req.method === "GET" || req.method === "HEAD") {
        const item = await c.store.item(c.id, name);
        send(req, 200, item.text, { "content-type": kind.type, etag: item.etag });
        return;
      }
      if (req.method === "PROPFIND") {
        const item = await c.store.item(c.id, name);
        const body = await readBody(req);
        multistatus(req, [
          propsXml(href([kind.root, second, name], false), itemProps(kind, item), askedProps(body)),
        ]);
        return;
      }
      if (!c.writable) throw new HttpError(403, "you can only look at this");
      if (req.method === "PUT") {
        const text = await readBody(req);
        const begin = kind === CAL ? "BEGIN:VCALENDAR" : "BEGIN:VCARD";
        if (!text.toUpperCase().includes(begin))
          throw new HttpError(415, `not ${kind === CAL ? "iCalendar" : "a vCard"}`);
        await ctx.checkLibraryQuota(c.lib, Buffer.byteLength(text));
        const ifMatch = String(req.raw.headers["if-match"] ?? "") || undefined;
        const ifNoneMatch = String(req.raw.headers["if-none-match"] ?? "") === "*";
        const r = await c.store.put(c.id, name, text, {
          ...(ifMatch ? { ifMatch } : {}),
          ...(ifNoneMatch ? { ifNoneMatch } : {}),
        });
        send(req, r.created ? 201 : 204, "", { etag: r.etag });
        return;
      }
      if (req.method === "DELETE") {
        const ifMatch = String(req.raw.headers["if-match"] ?? "") || undefined;
        await c.store.delete(c.id, name, ifMatch ? { ifMatch } : {});
        send(req, 204);
        return;
      }
    } catch (error) {
      if (error instanceof CollectionError) throw new HttpError(error.status, error.message);
      throw error;
    }
    throw new HttpError(405, "not here");
  }

  return { handle, root };
}
