// Calendar and Contacts: CalDAV and CardDAV as phones and Thunderbird use them (finding the
// principal, the homes, the collections; writing with etags; multiget), the web's routes, and
// imports of .ics and .vcf files.

import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serve } from "../src/serve.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];
let cookie = "";
let auth = "";

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-groupware-"));
  server = await serve({
    port: 0,
    host: "127.0.0.1",
    dataDir: join(work, "data"),
    vision: {
      model: "fake",
      look: async () => ({ scores: {}, vector: new Float32Array(8) }),
      text: async () => new Float32Array(8),
    },
    webDir: join(work, "no-web"),
    log: (line) => logs.push(line),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  await server.close();
  await rm(work, { recursive: true, force: true });
});

async function call(
  method: string,
  path: string,
  body?: unknown,
  raw?: Uint8Array | string,
  headers = {},
) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(method !== "GET" ? { "x-allod": "1" } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    ...(body !== undefined
      ? { body: JSON.stringify(body) }
      : raw !== undefined
        ? { body: raw }
        : {}),
    redirect: "manual",
  });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0] ?? "";
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: test data
  let data: any = {};
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, data, text, headers: res.headers };
}

const dav = (method: string, path: string, body = "", headers: Record<string, string> = {}) =>
  fetch(base + path, {
    method,
    headers: {
      authorization: auth,
      ...(body ? { "content-type": "application/xml" } : {}),
      ...headers,
    },
    ...(body ? { body } : {}),
    redirect: "manual",
  }).then(async (r) => ({ status: r.status, text: await r.text(), headers: r.headers }));

const EVENT = (summary: string) => `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test//EN
BEGIN:VEVENT
UID:phone-1
DTSTART:20240603T080000Z
DTEND:20240603T090000Z
SUMMARY:${summary}
END:VEVENT
END:VCALENDAR
`;

it("sets up a user with an app password", async () => {
  const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
  await call("POST", "/api/setup", {
    code,
    username: "anna",
    password: "long enough",
    displayName: "Anna",
  });
  const made = await call("POST", "/api/me/app-passwords", { name: "Phone" });
  auth = `Basic ${Buffer.from(`anna:${made.data.password}`).toString("base64")}`;
});

it("is found the way phones look for it, and syncs a calendar with etags", async () => {
  const wk = await dav("GET", "/.well-known/caldav");
  expect(wk.status).toBe(301);
  expect(wk.headers.get("location")).toBe("/dav/");
  const principal = await dav(
    "PROPFIND",
    "/dav/",
    '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>',
    { depth: "0" },
  );
  expect(principal.status).toBe(207);
  expect(principal.text).toContain("<D:href>/dav/principals/anna/</D:href>");
  const homes = await dav(
    "PROPFIND",
    "/dav/principals/anna/",
    '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cr="urn:ietf:params:xml:ns:carddav"><d:prop><c:calendar-home-set/><cr:addressbook-home-set/></d:prop></d:propfind>',
    { depth: "0" },
  );
  expect(homes.text).toContain("<C:calendar-home-set><D:href>/dav/calendars/</D:href>");
  expect(homes.text).toContain("<CR:addressbook-home-set><D:href>/dav/contacts/</D:href>");
  const list = await dav(
    "PROPFIND",
    "/dav/calendars/",
    '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/"><d:prop><d:resourcetype/><d:displayname/><cs:getctag/></d:prop></d:propfind>',
    { depth: "1" },
  );
  const calHref =
    /<D:href>(\/dav\/calendars\/[^<]+\/)<\/D:href><D:propstat><D:prop><D:resourcetype><D:collection\/><C:calendar\/>/.exec(
      list.text,
    )?.[1] as string;
  expect(calHref).toMatch(/^\/dav\/calendars\/\d+~Calendar\/$/);
  const ctag = () =>
    dav(
      "PROPFIND",
      calHref,
      '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/"><d:prop><cs:getctag/></d:prop></d:propfind>',
      { depth: "0" },
    ).then((r) => /<CS:getctag>([^<]+)</.exec(r.text)?.[1]);
  const before = await ctag();
  // The phone writes an event.
  const put = await dav("PUT", `${calHref}phone-1.ics`, EVENT("Dentist"), {
    "content-type": "text/calendar",
    "if-none-match": "*",
  });
  expect(put.status).toBe(201);
  const etag = put.headers.get("etag") as string;
  expect(await ctag()).not.toBe(before);
  // Again with If-None-Match: refused; with an old etag: refused.
  expect(
    (await dav("PUT", `${calHref}phone-1.ics`, EVENT("x"), { "if-none-match": "*" })).status,
  ).toBe(412);
  expect(
    (await dav("PUT", `${calHref}phone-1.ics`, EVENT("x"), { "if-match": '"old"' })).status,
  ).toBe(412);
  // The web shows it, and changes it; the phone sees a new etag.
  const events = await call("GET", "/api/me");
  const lib = events.data.libraries.find((l: { app: string }) => l.app === "calendar").id;
  const shown = await call(
    "GET",
    `/api/calendar/${lib}/events?from=2024-06-01T00:00:00Z&to=2024-07-01T00:00:00Z`,
  );
  expect(shown.data.events).toMatchObject([
    { summary: "Dentist", start: "2024-06-03T08:00:00.000Z" },
  ]);
  const ev = shown.data.events[0];
  const changed = await call("POST", `/api/calendar/${lib}/event`, {
    calendar: ev.calendar,
    name: ev.name,
    etag: ev.etag,
    summary: "Dentist (moved)",
    start: "2024-06-04T08:00:00.000Z",
    end: "2024-06-04T09:00:00.000Z",
  });
  expect(changed.status).toBe(200);
  const items = await dav(
    "PROPFIND",
    calHref,
    '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>',
    { depth: "1" },
  );
  expect(items.text).toContain("phone-1.ics");
  expect(items.text).not.toContain(etag);
  // Multiget: the new data.
  const got = await dav(
    "REPORT",
    calHref,
    `<?xml version="1.0"?><c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><d:href>${calHref}phone-1.ics</d:href></c:calendar-multiget>`,
  );
  expect(got.status).toBe(207);
  expect(got.text).toContain("SUMMARY:Dentist (moved)");
  // A stale web change is refused (409), and the phone deletes it.
  expect(
    (
      await call("POST", `/api/calendar/${lib}/event`, {
        calendar: ev.calendar,
        name: ev.name,
        etag: ev.etag,
        summary: "x",
        start: ev.start,
      })
    ).status,
  ).toBe(409);
  expect((await dav("DELETE", `${calHref}phone-1.ics`)).status).toBe(204);
  expect((await dav("GET", `${calHref}phone-1.ics`)).status).toBe(404);
  // Without the app password: nothing.
  const anon = await fetch(`${base}/dav/calendars/`, { method: "PROPFIND" });
  expect(anon.status).toBe(401);
});

it("syncs contacts over CardDAV, and the web edits them", async () => {
  const list = await dav(
    "PROPFIND",
    "/dav/contacts/",
    '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
    { depth: "1" },
  );
  const bookHref =
    /<D:href>(\/dav\/contacts\/[^<]+\/)<\/D:href><D:propstat><D:prop><D:resourcetype><D:collection\/><CR:addressbook\/>/.exec(
      list.text,
    )?.[1] as string;
  expect(bookHref).toMatch(/~Contacts\/$/);
  const card =
    "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:ben-1\r\nFN:Ben Maier\r\nN:Maier;Ben;;;\r\nTEL;TYPE=CELL:+43 1\r\nEND:VCARD\r\n";
  expect(
    (await dav("PUT", `${bookHref}ben-1.vcf`, card, { "content-type": "text/vcard" })).status,
  ).toBe(201);
  const lib = (await call("GET", "/api/me")).data.libraries.find(
    (l: { app: string }) => l.app === "contacts",
  ).id;
  const shown = await call("GET", `/api/contacts/${lib}`);
  const ben = shown.data.contacts[0];
  expect(ben).toMatchObject({ fullName: "Ben Maier", phones: [{ value: "+43 1", type: "cell" }] });
  const saved = await call("POST", `/api/contacts/${lib}/contact`, {
    ...ben,
    emails: [{ value: "ben@example.org", type: "home" }],
  });
  expect(saved.data.contact.emails).toEqual([{ value: "ben@example.org", type: "home" }]);
  const query = await dav(
    "REPORT",
    bookHref,
    '<?xml version="1.0"?><cr:addressbook-query xmlns:d="DAV:" xmlns:cr="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/><cr:address-data/></d:prop></cr:addressbook-query>',
  );
  expect(query.text).toContain("ben@example.org");
  // A contact made on the web; deleted.
  const dora = await call("POST", `/api/contacts/${lib}/contact`, {
    book: ben.book,
    fullName: "Dora",
    emails: [],
    phones: [],
    addresses: [],
  });
  expect(dora.status).toBe(200);
  const del = await call(
    "DELETE",
    `/api/contacts/${lib}/contact?book=${encodeURIComponent(ben.book)}&name=${encodeURIComponent(dora.data.contact.name)}`,
  );
  expect(del.status).toBe(200);
});

it("imports .ics and .vcf files, a calendar per file", async () => {
  const me = (await call("GET", "/api/me")).data;
  const calLib = me.libraries.find((l: { app: string }) => l.app === "calendar").id;
  const ics = new TextEncoder().encode(
    "BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nUID:a@g\nDTSTART;VALUE=DATE:20240801\nSUMMARY:Holiday\nEND:VEVENT\nEND:VCALENDAR\n",
  );
  const made = await call("POST", "/api/uploads", { name: "anna@gmail.com.ics", size: ics.length });
  const id = made.data.upload.id;
  await call("PUT", `/api/uploads/${id}`, undefined, ics, {
    "content-range": `bytes 0-${ics.length - 1}/${ics.length}`,
  });
  expect((await call("POST", "/api/imports/detect", { uploads: [id] })).data.groups[0].kind).toBe(
    "ics",
  );
  await call("POST", "/api/jobs", { libraryId: calLib, kind: "ics", uploads: [id] });
  await server.context.idle();
  const cals = (await call("GET", `/api/calendar/${calLib}`)).data.calendars;
  expect(cals.map((c: { name: string }) => c.name)).toContain("anna@gmail.com");
  const folder = join(work, "data", "users", "anna", "calendar", "anna@gmail.com");
  expect(await readdir(folder)).toContain("a@g.ics");
});

it("keeps writes within the owner's quota, and shows no pictures from the web", async () => {
  const me = (await call("GET", "/api/me")).data;
  await call("PATCH", `/api/admin/users/${me.user.id}`, { quotaBytes: 4000 });
  const list = await dav(
    "PROPFIND",
    "/dav/calendars/",
    '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
    { depth: "1" },
  );
  const calHref = /<D:href>(\/dav\/calendars\/\d+~Calendar\/)<\/D:href>/.exec(
    list.text,
  )?.[1] as string;
  const big = EVENT("x".repeat(8000));
  expect(
    (await dav("PUT", `${calHref}big.ics`, big, { "content-type": "text/calendar" })).status,
  ).toBe(507);
  const notes = me.libraries.find((l: { app: string }) => l.app === "notes").id;
  const made = await call("POST", `/api/notes/${notes}/note`, { title: "Small", body: "ok" });
  expect(made.status).toBe(200);
  const att = await call(
    "POST",
    `/api/notes/${notes}/attach?path=Small.md&name=big.bin`,
    undefined,
    new Uint8Array(10_000),
  );
  expect(att.status).toBe(507);
  await call("PATCH", `/api/admin/users/${me.user.id}`, { quotaBytes: null });
  // A contact's picture at a web address isn't loaded (it would tell its host).
  const contacts = me.libraries.find((l: { app: string }) => l.app === "contacts").id;
  const books = (await call("GET", `/api/contacts/${contacts}`)).data.books;
  const lb = await dav(
    "PROPFIND",
    "/dav/contacts/",
    '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
    { depth: "1" },
  );
  const bookHref = /<D:href>(\/dav\/contacts\/\d+~[^<]+\/)<\/D:href>/.exec(lb.text)?.[1] as string;
  await dav(
    "PUT",
    `${bookHref}tracked.vcf`,
    "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:tracked\r\nFN:Tracked\r\nPHOTO:https://tracker.example/p.jpg\r\nEND:VCARD\r\n",
  );
  await dav(
    "PUT",
    `${bookHref}inline.vcf`,
    "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:inline\r\nFN:Inline\r\nPHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQ\r\nEND:VCARD\r\n",
  );
  const all = (await call("GET", `/api/contacts/${contacts}`)).data.contacts as {
    fullName: string;
    photo?: string;
  }[];
  expect(all.find((c) => c.fullName === "Tracked")?.photo).toBeUndefined();
  expect(all.find((c) => c.fullName === "Inline")?.photo).toBe("data:image/jpeg;base64,/9j/4AAQ");
  expect(books.length).toBeGreaterThan(0);
});

it("tells phones what changed since their last sync (sync tokens)", async () => {
  const list = await dav(
    "PROPFIND",
    "/dav/calendars/",
    '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:sync-token/></d:prop></d:propfind>',
    { depth: "1" },
  );
  const calHref = /<D:href>(\/dav\/calendars\/\d+~Calendar\/)<\/D:href>/.exec(
    list.text,
  )?.[1] as string;
  const sync = (token: string) =>
    dav(
      "REPORT",
      calHref,
      `<?xml version="1.0"?><d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`,
    );
  const first = await sync("");
  expect(first.status).toBe(207);
  const token1 = /<D:sync-token>([^<]+)</.exec(first.text)?.[1] as string;
  expect(token1).toMatch(/^urn:allod:sync:\d+$/);
  await dav("PUT", `${calHref}s1.ics`, EVENT("One").replace("phone-1", "s1"));
  await dav("PUT", `${calHref}s2.ics`, EVENT("Two").replace("phone-1", "s2"));
  const second = await sync(token1);
  expect(second.text).toContain("s1.ics");
  expect(second.text).toContain("s2.ics");
  const token2 = /<D:sync-token>([^<]+)</.exec(second.text)?.[1] as string;
  await dav("DELETE", `${calHref}s1.ics`);
  const third = await sync(token2);
  expect(third.text).toMatch(/s1\.ics<\/D:href><D:status>HTTP\/1\.1 404/);
  expect(third.text).not.toContain("s2.ics");
  const bad = await sync("urn:allod:sync:999999");
  expect(bad.status).toBe(403);
  expect(bad.text).toContain("valid-sync-token");
});
