// Takeout parts on the import page: one part with several things goes into each import (and the
// upload stays until all ran), Drive goes into Files, a part with nothing to import says so.

import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import yazl from "yazl";
import { serve } from "../src/serve.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];
let cookie = "";

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-takeout-parts-"));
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
});

afterAll(async () => {
  await server.close();
  await rm(work, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: unknown, raw?: Uint8Array, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(method !== "GET" ? { "x-allod": "1" } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : raw ? { body: raw } : {}),
  });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0] ?? "";
  // biome-ignore lint/suspicious/noExplicitAny: test data
  const data: any = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function zipOf(entries: Record<string, string>): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const [name, text] of Object.entries(entries)) zip.addBuffer(Buffer.from(text), name);
  zip.end();
  const chunks: Buffer[] = [];
  for await (const c of zip.outputStream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/** Uploads bytes as the browser does; returns the upload's id. */
async function upload(name: string, bytes: Buffer): Promise<string> {
  const made = await call("POST", "/api/uploads", { name, size: bytes.length });
  const id = made.data.upload.id as string;
  await call("PUT", `/api/uploads/${id}`, undefined, new Uint8Array(bytes), {
    "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
  });
  return id;
}

const library = async (app: string) =>
  (await call("GET", "/api/me")).data.libraries.find((l: { app: string }) => l.app === app)
    .id as number;

const VCARD = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:ben\r\nFN:Ben\r\nEND:VCARD\r\n";
const ICS =
  "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//t//EN\r\nBEGIN:VEVENT\r\nUID:e1\r\nDTSTAMP:20240101T000000Z\r\nDTSTART:20240501T100000Z\r\nDTEND:20240501T110000Z\r\nSUMMARY:Dentist\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";

it("imports Contacts and Calendar from one part, and keeps it until both ran", async () => {
  const id = await upload(
    "takeout-1-001.zip",
    await zipOf({
      "Takeout/Contacts/All Contacts/All Contacts.vcf": VCARD,
      "Takeout/Calendar/anna@gmail.com.ics": ICS,
    }),
  );
  const found = await call("POST", "/api/imports/detect", { uploads: [id] });
  const groups = found.data.groups as { kind: string; uploads: string[] }[];
  expect(groups.map((g) => g.kind).sort()).toEqual(["ics", "vcf"]);
  const started = await call("POST", "/api/jobs/batch", {
    jobs: [
      { libraryId: await library("contacts"), kind: "vcf", uploads: [id] },
      { libraryId: await library("calendar"), kind: "ics", uploads: [id] },
    ],
  });
  expect(started.status).toBe(200);
  await server.context.idle();
  const jobs = (await call("GET", "/api/jobs")).data.jobs as { kind: string; status: string }[];
  expect(jobs.filter((j) => j.kind === "vcf" || j.kind === "ics").map((j) => j.status)).toEqual([
    "done",
    "done",
  ]);
  const summaries = (await call("GET", "/api/jobs")).data.jobs.map(
    (j: { summary: unknown }) => j.summary,
  );
  expect(summaries).toContainEqual(expect.objectContaining({ calendars: 1, added: 1 }));
  expect(summaries).toContainEqual(expect.objectContaining({ added: 1 }));
  expect((await call("GET", "/api/uploads")).data.uploads).toEqual([]);
});

it("puts Google Drive into Files, with its folders, and adds nothing twice", async () => {
  const part = await zipOf({
    "Takeout/Drive/Thesis.pdf": "%PDF-1.4 thesis",
    "Takeout/Drive/Trips/Italy/IMG_1.jpg": "jpeg bytes",
    "Takeout/Drive/Notes/todo.txt": "milk",
  });
  const files = await library("files");
  const first = await upload("takeout-4-001.zip", part);
  const found = await call("POST", "/api/imports/detect", { uploads: [first] });
  expect(found.data.groups).toMatchObject([{ kind: "google-drive", media: 0 }]);
  await call("POST", "/api/jobs/batch", {
    jobs: [{ libraryId: files, kind: "google-drive", uploads: [first] }],
  });
  await server.context.idle();
  const root = join(work, "data", "users", "anna", "files", "Google Drive");
  expect((await readdir(root)).sort()).toEqual(["Notes", "Thesis.pdf", "Trips"]);
  expect(await readFile(join(root, "Trips", "Italy", "IMG_1.jpg"), "utf8")).toBe("jpeg bytes");

  // Again, with one file changed: only that one comes, next to the old one.
  const again = await upload(
    "takeout-4-001.zip",
    await zipOf({
      "Takeout/Drive/Thesis.pdf": "%PDF-1.4 thesis",
      "Takeout/Drive/Trips/Italy/IMG_1.jpg": "jpeg bytes",
      "Takeout/Drive/Notes/todo.txt": "milk, bread",
    }),
  );
  await call("POST", "/api/jobs/batch", {
    jobs: [{ libraryId: files, kind: "google-drive", uploads: [again] }],
  });
  await server.context.idle();
  const jobs = (await call("GET", "/api/jobs")).data.jobs as {
    kind: string;
    summary: Record<string, unknown>;
  }[];
  expect(jobs.find((j) => j.kind === "google-drive")?.summary).toMatchObject({
    files: 3,
    added: 1,
    existing: 2,
    failed: 0,
  });
  expect((await readdir(join(root, "Notes"))).sort()).toEqual(["todo (2).txt", "todo.txt"]);
});

it("says what a part with nothing to import holds", async () => {
  const id = await upload(
    "takeout-3-001.zip",
    await zipOf({
      "Takeout/Mail/User Settings/Filters.json": "[]",
      "Takeout/Mail/User Settings/Blocked Addresses.json": "[]",
    }),
  );
  const found = await call("POST", "/api/imports/detect", { uploads: [id] });
  expect(found.data).toMatchObject({
    groups: [],
    unknown: [],
    takeout: [{ name: "takeout-3-001.zip", holds: ["Mail/User Settings"] }],
  });
});
