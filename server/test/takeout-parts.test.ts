// Takeout parts on the import page: one part with several things goes into each import (and the
// upload stays until all ran), Drive goes into Files, a part with nothing to import says so.

import { createHash } from "node:crypto";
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
  // Out of the batch once both ran (kept a week to import again).
  expect((await call("GET", "/api/uploads")).data.uploads).toMatchObject([
    { id, doneAt: expect.any(String), expiresAt: expect.any(String) },
  ]);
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

  // A file moved and renamed since is known, one deleted comes back; all get a label.
  await call("POST", `/api/files/${files}/move`, {
    path: "Google Drive/Thesis.pdf",
    to: "",
    name: "My thesis.pdf",
  });
  await rm(join(root, "Trips", "Italy", "IMG_1.jpg"));
  const third = await upload("takeout-4-001.zip", part);
  await call("POST", "/api/jobs/batch", {
    jobs: [
      { libraryId: files, kind: "google-drive", uploads: [third], options: { label: "drive" } },
    ],
  });
  await server.context.idle();
  expect((await readdir(root)).sort()).toEqual(["Notes", "Trips"]);
  expect(await readdir(join(root, "Trips", "Italy"))).toEqual(["IMG_1.jpg"]);
  const all = (await call("GET", `/api/files/${files}/all?label=drive&sort=name`)).data;
  expect((all.entries as { path: string }[]).map((e) => e.path)).toEqual([
    "Google Drive/Trips/Italy/IMG_1.jpg",
    "Google Drive/Notes/todo (2).txt",
    "Google Drive/Notes/todo.txt",
  ]);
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

it("keeps uploads to import again, knows a file chosen again, and lets them go in time", async () => {
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 17, 1);
  bytes.write("something Allod can't tell", 0);
  const id = await upload("notes.bin", bytes);
  // Not recognised: set aside, kept until removed.
  await call("POST", "/api/uploads/aside", { uploads: [id] });
  const view = async () =>
    ((await call("GET", "/api/uploads")).data.uploads as { id: string }[]).find(
      (u) => u.id === id,
    ) as unknown as { doneAt: string | null; expiresAt: string | null };
  expect(await view()).toMatchObject({ doneAt: expect.any(String), expiresAt: null });

  // The same file chosen again: told by pieces of it, not sent again.
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const piece = (offset: number, length: number) => ({
    offset,
    length,
    sha256: sha(bytes.subarray(offset, offset + length)),
  });
  const mb = 1024 * 1024;
  const samples = [
    piece(0, mb),
    piece(Math.floor(bytes.length / 2), mb),
    piece(bytes.length - mb, mb),
  ];
  expect((await call("POST", `/api/uploads/${id}/same`, { samples })).data.same).toBe(true);
  const other = [{ ...piece(0, mb), sha256: sha(Buffer.alloc(mb, 2)) }];
  expect((await call("POST", `/api/uploads/${id}/same`, { samples: other })).data.same).toBe(false);
  const outside = [{ offset: bytes.length - 10, length: mb, sha256: "x" }];
  expect((await call("POST", `/api/uploads/${id}/same`, { samples: outside })).data.same).toBe(
    false,
  );
  const again = await call("POST", "/api/uploads/again", { uploads: [id] });
  expect(again.data.uploads).toMatchObject([{ id, doneAt: null, expiresAt: null }]);

  // Imported ones go after a week; ones set aside stay until removed.
  await call("POST", "/api/uploads/aside", { uploads: [id] });
  const week = new Date(Date.now() + 8 * 86_400_000);
  const all = (await call("GET", "/api/uploads")).data.uploads as {
    id: string;
    expiresAt: string | null;
  }[];
  const removed = await server.context.purgeUploads(week);
  const after = (await call("GET", "/api/uploads")).data.uploads as { id: string }[];
  expect(removed).toBe(all.filter((u) => u.expiresAt).length);
  expect(removed).toBeGreaterThan(0);
  // What is set aside or still in the batch stays.
  expect(after.map((u) => u.id).sort()).toEqual(
    all
      .filter((u) => !u.expiresAt)
      .map((u) => u.id)
      .sort(),
  );
  expect(after.map((u) => u.id)).toContain(id);
});

it("lets kept uploads go when the space is needed, never ones set aside", async () => {
  const keptId = await upload("old-part.zip", Buffer.alloc(40_000, 3));
  const asideId = await upload("unknown.bin", Buffer.alloc(10_000, 4));
  await call("POST", "/api/uploads/aside", { uploads: [asideId] });
  // As if imported: kept a week.
  server.context.state.setUploadDone(
    keptId,
    new Date().toISOString(),
    new Date(Date.now() + 7 * 864e5).toISOString(),
  );
  const user = server.context.state.userByName("anna");
  if (!user) throw new Error("no anna");
  const used = await server.context.usedBytes(user);
  const tight = { ...user, quotaBytes: used + 5_000 };
  // 30 KB more only fit when the kept 40 KB go.
  await server.context.checkQuota(tight, 30_000);
  const ids = ((await call("GET", "/api/uploads")).data.uploads as { id: string }[]).map(
    (u) => u.id,
  );
  expect(ids).not.toContain(keptId);
  expect(ids).toContain(asideId);
  // Beyond that, the quota says no.
  await expect(server.context.checkQuota(tight, 60_000)).rejects.toThrow(/quota/);
  expect(ids).toContain(asideId);
});

it("starts all imports of the page, or none", async () => {
  const id = await upload("chat.zip", await zipOf({ "_chat.txt": "[01.05.24, 14:30:15] Ben: Hi" }));
  const before = ((await call("GET", "/api/jobs")).data.jobs as unknown[]).length;
  const res = await call("POST", "/api/jobs/batch", {
    jobs: [
      { libraryId: await library("messages"), kind: "whatsapp", uploads: [id] },
      { libraryId: await library("messages"), kind: "no-such-import", uploads: [id] },
    ],
  });
  expect(res.status).toBe(400);
  expect(((await call("GET", "/api/jobs")).data.jobs as unknown[]).length).toBe(before);
});

it("keeps contacts' pictures and Drive's files out of Photos", async () => {
  const sharp = (await import("sharp")).default;
  const jpeg = (color: string) =>
    sharp({ create: { width: 20, height: 20, channels: 3, background: color } })
      .jpeg()
      .toBuffer();
  const zip = new yazl.ZipFile();
  zip.addBuffer(await jpeg("#a33"), "Takeout/Google Photos/Photos from 2024/IMG_1.jpg");
  zip.addBuffer(VCARD as unknown as Buffer, "Takeout/Contacts/All Contacts/All Contacts.vcf");
  zip.addBuffer(await jpeg("#3a3"), "Takeout/Contacts/All Contacts/ben@example.com.jpg");
  zip.addBuffer(await jpeg("#33a"), "Takeout/Drive/Scans/receipt.jpg");
  zip.end();
  const chunks: Buffer[] = [];
  for await (const c of zip.outputStream) chunks.push(c as Buffer);
  const id = await upload("takeout-mixed.zip", Buffer.concat(chunks));
  const found = await call("POST", "/api/imports/detect", { uploads: [id] });
  expect((found.data.groups as { kind: string }[]).map((g) => g.kind).sort()).toEqual([
    "google-drive",
    "google-takeout",
    "vcf",
  ]);
  const photos = await library("photos");
  await call("POST", "/api/jobs/batch", {
    jobs: [{ libraryId: photos, kind: "google-takeout", uploads: [id] }],
  });
  await server.context.idle();
  const job = (
    (await call("GET", "/api/jobs")).data.jobs as {
      kind: string;
      status: string;
      summary: Record<string, unknown>;
    }[]
  ).find((j) => j.kind === "google-takeout");
  expect(job?.status).toBe("done");
  // The one photo of Google Photos; not Ben's picture, not the scanned receipt.
  expect(job?.summary).toMatchObject({ mediaFiles: 1 });
});
