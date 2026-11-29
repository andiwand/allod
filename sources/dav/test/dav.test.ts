// The DAV source against a real CalDAV and CardDAV server (Allod's own, standing in for
// iCloud): calendars and address books found, copied in, kept in step with sync tokens and
// etags, deletions followed or kept, and nothing changed here by hand.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CalendarLibrary } from "@allod/calendar-server";
import { ContactsLibrary } from "@allod/contacts-server";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serve } from "../../../server/src/serve.ts";
import { basicAuth, type DavAccount, discover, syncAccount } from "../src/index.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];
let cookie = "";
let password = "";

const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(method !== "GET" ? { "x-allod": "1" } : {}),
      ...(cookie ? { cookie } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0] ?? "";
  // biome-ignore lint/suspicious/noExplicitAny: test data
  return { status: res.status, data: (await res.json().catch(() => ({}))) as any };
};
const put = (path: string, text: string) =>
  fetch(base + path, {
    method: "PUT",
    headers: { authorization: `Basic ${Buffer.from(`anna:${password}`).toString("base64")}` },
    body: text,
  });
const del = (path: string) =>
  fetch(base + path, {
    method: "DELETE",
    headers: { authorization: `Basic ${Buffer.from(`anna:${password}`).toString("base64")}` },
  });

const event = (uid: string, summary: string) =>
  `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART:20240603T080000Z\r\nDTEND:20240603T090000Z\r\nSUMMARY:${summary}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-dav-source-"));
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
  const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
  await call("POST", "/api/setup", { code, username: "anna", password: "long enough" });
  password = (await call("POST", "/api/me/app-passwords", { name: "Allod elsewhere" })).data
    .password;
});
afterAll(async () => {
  await server.close();
  await rm(work, { recursive: true, force: true });
});

it("finds an account's calendars, copies them in, and keeps them in step", async () => {
  const me = (await call("GET", "/api/me")).data;
  const lib = me.libraries.find((l: { app: string }) => l.app === "calendar").id;
  const cals = (await call("GET", `/api/calendar/${lib}`)).data.calendars as { id: string }[];
  const there = `/dav/calendars/${lib}~${encodeURIComponent(cals[0]?.id as string)}/`;
  for (const n of [1, 2, 3])
    expect((await put(`${there}e${n}.ics`, event(`e${n}`, `Meeting ${n}`))).status).toBe(201);

  const auth = basicAuth("anna", password);
  const found = await discover({ kind: "caldav", url: `${base}/` }, auth);
  expect(found.map((c) => c.name)).toEqual(["Calendar"]);
  expect(found[0]?.syncToken).toMatch(/^urn:allod:sync:/);

  const here = new CalendarLibrary(join(work, "here-calendar"));
  const account: DavAccount = {
    name: "Work",
    kind: "caldav",
    url: `${base}/`,
    username: "anna",
    every: 30,
    deletes: "follow",
  };
  const first = await syncAccount(here.store, account, auth);
  expect(first).toEqual({ collections: 1, added: 3, changed: 0, deleted: 0 });
  const local = (await here.store.list()).find((c) => c.source === "Work");
  expect(local).toMatchObject({ name: "Calendar", count: 3 });
  // Nothing changed: nothing done.
  expect(await syncAccount(here.store, account, auth)).toEqual({
    collections: 1,
    added: 0,
    changed: 0,
    deleted: 0,
  });
  // Changed there, added, deleted: the next sync follows (by sync token).
  await put(`${there}e1.ics`, event("e1", "Meeting 1, moved"));
  await put(`${there}e4.ics`, event("e4", "Meeting 4"));
  await del(`${there}e2.ics`);
  expect(await syncAccount(here.store, account, auth)).toEqual({
    collections: 1,
    added: 1,
    changed: 1,
    deleted: 1,
  });
  const items = (await here.store.items(local?.id as string)).map((i) => i.name).sort();
  expect(items).toEqual(["e1.ics", "e3.ics", "e4.ics"]);
  expect((await here.store.item(local?.id as string, "e1.ics")).text).toContain("Meeting 1, moved");
  // Kept in step: not changed here by hand.
  await expect(here.store.put(local?.id as string, "x.ics", event("x", "mine"))).rejects.toThrow(
    /kept in step with Work/,
  );
  // Deletions kept, when the account says so.
  await del(`${there}e3.ics`);
  expect(await syncAccount(here.store, { ...account, deletes: "keep" }, auth)).toMatchObject({
    deleted: 0,
  });
  expect((await here.store.items(local?.id as string)).map((i) => i.name).sort()).toEqual([
    "e1.ics",
    "e3.ics",
    "e4.ics",
  ]);
});

it("does address books the same way", async () => {
  const me = (await call("GET", "/api/me")).data;
  const lib = me.libraries.find((l: { app: string }) => l.app === "contacts").id;
  const books = (await call("GET", `/api/contacts/${lib}`)).data.books as { id: string }[];
  const there = `/dav/contacts/${lib}~${encodeURIComponent(books[0]?.id as string)}/`;
  await put(
    `${there}mara.vcf`,
    "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:mara\r\nFN:Mara\r\nEND:VCARD\r\n",
  );
  const here = new ContactsLibrary(join(work, "here-contacts"));
  const r = await syncAccount(
    here.store,
    {
      name: "iCloud",
      kind: "carddav",
      url: `${base}/`,
      username: "anna",
      every: 30,
      deletes: "follow",
    },
    basicAuth("anna", password),
  );
  expect(r).toMatchObject({ collections: 1, added: 1 });
  expect((await here.store.list()).find((c) => c.source === "iCloud")?.count).toBe(1);
});

it("says plainly when the password is wrong", async () => {
  const here = new CalendarLibrary(join(work, "here-wrong"));
  await expect(
    syncAccount(
      here.store,
      { name: "Bad", kind: "caldav", url: `${base}/`, username: "anna", every: 0, deletes: "keep" },
      basicAuth("anna", "wrong"),
    ),
  ).rejects.toThrow(/app password/);
});

it("goes only to public HTTPS servers, unless an admin set up a plain one", async () => {
  const { allowedUrl } = await import("../src/index.ts");
  expect(allowedUrl("https://caldav.icloud.com/")).toBe(true);
  expect(allowedUrl("https://p42-caldav.icloud.com:443/123/calendars/")).toBe(true);
  for (const bad of [
    "http://caldav.example.org/",
    "https://localhost/",
    "https://127.0.0.1/",
    "https://10.0.0.5/",
    "https://192.168.1.2/",
    "https://172.20.0.1/",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/",
    "https://[fd00::1]/",
    "https://printer.local/",
    "file:///etc/passwd",
  ])
    expect(allowedUrl(bad), bad).toBe(false);
  expect(allowedUrl("http://10.0.0.5/", true)).toBe(true);
  expect(allowedUrl("file:///etc/passwd", true)).toBe(false);
});
