// One search across the apps: files by name and document text, photo albums by name.

import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serve } from "../src/serve.ts";
import { pdf } from "./pdf.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];
let cookie = "";

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-search-"));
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
  return { status: res.status, data: (await res.json()) as any };
}

async function upload(name: string, bytes: Uint8Array, folder?: string): Promise<string> {
  const made = await call("POST", "/api/uploads", {
    name,
    size: bytes.length,
    ...(folder ? { folder } : {}),
  });
  const id = made.data.upload.id as string;
  await call("PUT", `/api/uploads/${id}`, undefined, bytes, {
    "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
  });
  return id;
}

it("finds files by name and by what documents say, and albums by name", async () => {
  const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
  await call("POST", "/api/setup", {
    code,
    username: "anna",
    password: "long enough",
    displayName: "Anna",
  });
  const me = (await call("GET", "/api/me")).data;
  const files = me.libraries.find((l: { app: string }) => l.app === "files").id;
  const photos = me.libraries.find((l: { app: string }) => l.app === "photos").id;
  const enc = new TextEncoder();
  for (const [name, text] of [
    ["Tax return 2024.txt", "Deductions for the home office"],
    ["notes.md", "Call the plumber about the boiler"],
  ] as const) {
    const id = await upload(name, enc.encode(text));
    await call("POST", `/api/files/${files}/upload`, { path: "", uploads: [id] });
  }
  const sharp = (await import("sharp")).default;
  const jpeg = new Uint8Array(
    await sharp({ create: { width: 20, height: 20, channels: 3, background: "#456" } })
      .jpeg()
      .toBuffer(),
  );
  const job = await call("POST", "/api/jobs", {
    libraryId: photos,
    kind: "files",
    uploads: [await upload("a.jpg", jpeg, "Boiler room")],
  });
  expect(job.status).toBe(200);
  await server.context.idle();

  const r = (await call("GET", `/api/search?q=${encodeURIComponent("boiler")}`)).data;
  expect(r.files[0].hits.map((h: { name: string }) => h.name)).toEqual(["notes.md"]);
  expect(r.files[0].hits[0].snippet).toContain("«boiler»");
  expect(r.photos[0].albums.map((a: { title: string }) => a.title)).toEqual(["Boiler room"]);
  const tax = (await call("GET", "/api/search?q=tax")).data;
  expect(tax.files[0].hits.map((h: { name: string }) => h.name)).toEqual(["Tax return 2024.txt"]);
  // A new file shows at once: Files tells the index.
  const id = await upload("taxi receipts.txt", enc.encode("Fare"));
  await call("POST", `/api/files/${files}/upload`, { path: "", uploads: [id] });
  const again = (await call("GET", "/api/search?q=tax")).data;
  expect(again.files[0].hits.map((h: { name: string }) => h.name).sort()).toEqual([
    "Tax return 2024.txt",
    "taxi receipts.txt",
  ]);
  expect((await call("GET", "/api/search?q=")).data).toEqual({
    q: "",
    photos: [],
    mail: [],
    messages: [],
    files: [],
    notes: [],
    calendar: [],
    contacts: [],
  });
});

it("saves changes made in a document's page, only where the file may be changed", async () => {
  const me = (await call("GET", "/api/me")).data;
  const files = me.libraries.find((l: { app: string }) => l.app === "files").id;
  const none = JSON.stringify({ version: 3, ops: [] });
  // Not a document; no changes; no such file.
  expect(
    (await call("POST", `/api/files/${files}/doc/save`, { path: "taxi receipts.txt" })).status,
  ).toBe(400);
  expect(
    (await call("POST", `/api/files/${files}/doc/save`, { path: "nope.odt", operations: none }))
      .status,
  ).toBe(404);
  const saved = await call("POST", `/api/files/${files}/doc/save`, {
    path: "taxi receipts.txt",
    operations: none,
  });
  expect(saved.status).toBe(200);
  // The page in edit mode says it is editing.
  const page = await fetch(
    `${base}/api/files/${files}/doc?path=${encodeURIComponent("Tax return 2024.txt")}&edit=1`,
    {
      headers: { cookie },
    },
  );
  expect(await page.text()).toContain(`"editing":true`);
});

it("writes marks made in a pdf's page into it", async () => {
  const me = (await call("GET", "/api/me")).data;
  const files = me.libraries.find((l: { app: string }) => l.app === "files").id;
  const id = await upload("form.pdf", pdf("Marked"));
  await call("POST", `/api/files/${files}/upload`, { path: "", uploads: [id] });
  const page = await fetch(`${base}/api/files/${files}/doc?path=form.pdf`, { headers: { cookie } });
  expect(await page.text()).toContain(`"annotatable":true`);
  const marks = JSON.stringify({ version: 1, annotations: [] });
  const saved = await call("POST", `/api/files/${files}/doc/save`, {
    path: "form.pdf",
    annotations: marks,
  });
  expect(saved.status).toBe(200);
  const broken = await call("POST", `/api/files/${files}/doc/save`, {
    path: "form.pdf",
    annotations: "not json",
  });
  expect(broken.status).toBe(400);
});

it("lists all files whatever their folder, with labels, and sees changes made outside", async () => {
  const me = (await call("GET", "/api/me")).data;
  const files = me.libraries.find((l: { app: string }) => l.app === "files").id;
  const photos = me.libraries.find((l: { app: string }) => l.app === "photos").id;
  const all = async (query = "") => {
    const { data } = await call("GET", `/api/files/${files}/all${query}`);
    return { ...data, paths: data.entries.map((e: { path: string }) => e.path) };
  };
  const id = await upload("scan.pdf", new Uint8Array([1, 2, 3]));
  await call("POST", `/api/files/${files}/folder`, { path: "", name: "Papers" });
  await call("POST", `/api/files/${files}/upload`, {
    path: "Papers",
    uploads: [id],
    labels: ["tax"],
  });
  expect((await all("?label=tax")).paths).toEqual(["Papers/scan.pdf"]);
  expect((await all()).labels).toEqual([{ name: "tax", count: 1 }]);
  const listed = (await call("GET", `/api/files/${files}/list?path=Papers`)).data;
  expect(listed.entries[0].labels).toEqual(["tax"]);
  await call("POST", `/api/files/${files}/labels`, {
    paths: ["Papers/scan.pdf"],
    add: ["2024"],
    remove: ["tax"],
  });
  expect((await all("?label=tax")).paths).toEqual([]);
  expect((await all("?label=2024&kind=document&q=sca")).paths).toEqual(["Papers/scan.pdf"]);
  await call("POST", `/api/files/${files}/hidden`, { path: "Papers", hidden: true });
  expect((await all()).paths).not.toContain("Papers/scan.pdf");
  // Written by something else: the watch tells.
  await writeFile(join(work, "data", "users", "anna", "files", "outside.txt"), "hello");
  await expect.poll(async () => (await all()).paths, { timeout: 5000 }).toContain("outside.txt");
  // Not where only folders make sense, nor for who isn't asked.
  expect((await call("GET", `/api/files/${photos}/all`)).status).toBe(400);
  expect((await call("GET", "/api/files/9999/all")).status).toBe(404);
  await rm(join(work, "data", "users", "anna", "files", "outside.txt"));
});

it("releases files from their folders and puts them back, asking where they are shared", async () => {
  const me = (await call("GET", "/api/me")).data;
  const files = me.libraries.find((l: { app: string }) => l.app === "files").id;
  const photos = me.libraries.find((l: { app: string }) => l.app === "photos").id;
  const api = `/api/files/${files}`;
  const text = new TextEncoder().encode("A loose one");
  const modified = Date.parse("2025-03-04T10:00:00Z");
  const loose = async () =>
    (await call("GET", `${api}/loose`)).data.entries.map((e: { path: string }) => e.path);

  // Added into no folder: by its own date, out of the way of the folders.
  const id = await upload("loose.txt", text);
  await call("POST", `${api}/upload`, { path: "", uploads: [id], loose: true });
  expect(await loose()).toContainEqual(
    expect.stringMatching(/^Unsorted\/\d{4}\/\d{4}-\d{2}\/loose\.txt$/),
  );
  const top = (await call("GET", `${api}/list`)).data;
  expect(top.loose.all).toBeGreaterThan(0);

  await call("POST", `${api}/folder`, { path: "", name: "Club" });
  const root = join(work, "data", "users", "anna", "files");
  await writeFile(join(root, "Club", "minutes.txt"), "Minutes");
  await utimes(join(root, "Club", "minutes.txt"), new Date(modified), new Date(modified));
  await call("POST", `${api}/labels`, { paths: ["Club/minutes.txt"], add: ["club"] });
  await call("POST", "/api/shares", { libraryId: files, path: "Club" });
  const release = { paths: ["Club/minutes.txt"] };
  const asked = (await call("POST", `${api}/release`, release)).data;
  expect(asked).toEqual({ shared: ["Club"], moved: [] });
  expect(await loose()).not.toContain("Unsorted/2025/2025-03/minutes.txt");
  const done = (await call("POST", `${api}/release`, { ...release, sure: true })).data;
  expect(done.moved[0].to).toBe("Unsorted/2025/2025-03/minutes.txt");
  const back = (await call("POST", `${api}/putback`, { folder: "Club" })).data;
  expect(back.moved.map((m: { to: string }) => m.to)).toEqual(["Club/minutes.txt"]);

  // A program that saves by deleting and writing anew (over WebDAV) loses nothing.
  const { password } = (await call("POST", "/api/me/app-passwords", { name: "Laptop" })).data;
  const dav = (method: string, path: string, headers = {}, body?: string) =>
    fetch(`${base}/dav/My%20files/${path}`, {
      method,
      headers: { authorization: `Basic ${btoa(`anna:${password}`)}`, ...headers },
      ...(body ? { body } : {}),
    }).then((r) => r.status);
  const labels = async () =>
    (await call("GET", `${api}/list?path=Club`)).data.entries.map(
      (e: { name: string; labels?: string[] }) => [e.name, e.labels],
    );
  expect(await dav("DELETE", "Club/minutes.txt")).toBe(204);
  expect(await dav("PUT", "Club/minutes.txt", {}, "Minutes, second")).toBe(201);
  expect(await labels()).toEqual([["minutes.txt", ["club"]]]);
  expect(await dav("PUT", "Club/save.tmp1", {}, "Minutes, third")).toBe(201);
  expect(await dav("DELETE", "Club/minutes.txt")).toBe(204);
  const destination = `${base}/dav/My%20files/Club/minutes.txt`;
  expect(await dav("MOVE", "Club/save.tmp1", { destination })).toBe(201);
  expect(await labels()).toEqual([["minutes.txt", ["club"]]]);

  // Shown in another folder too; deleted, it says where it was shown.
  await call("POST", `${api}/folder`, { path: "", name: "Desk" });
  const add = { paths: ["Club/minutes.txt"], to: "Desk" };
  expect((await call("POST", `${api}/places`, add)).status).toBe(200);
  const desk = async () => (await call("GET", `${api}/list?path=Desk`)).data.entries;
  expect(await desk()).toMatchObject([{ path: "Club/minutes.txt", extra: true }]);
  expect((await call("GET", `${api}/places?path=Desk`)).data).toEqual({ count: 1 });
  const gone = (await call("DELETE", `${api}/item?path=${encodeURIComponent("Club/minutes.txt")}`))
    .data;
  expect(gone.also).toEqual(["Desk"]);
  await call("POST", `${api}/bin/${gone.item.id}/restore`);
  const [shown] = await desk();
  await call("POST", `${api}/unplace`, { folder: "Desk", ids: [shown.id] });
  expect(await desk()).toEqual([]);
  expect((await call("POST", `/api/files/${photos}/places`, add)).status).toBe(400);

  await writeFile(join(root, "stray.txt"), "At the top");
  await call("POST", `${api}/tidy`);
  expect((await call("GET", `${api}/list`)).data.loose.top).toBe(0);
  expect((await call("GET", `/api/files/${photos}/loose`)).status).toBe(400);
  expect((await call("POST", `${api}/release`, { paths: ["../x"], sure: true })).status).not.toBe(
    200,
  );
});

it("shows what is new for the home page: files changed last, notes written in last", async () => {
  const me = (await call("GET", "/api/me")).data;
  const files = me.libraries.find((l: { app: string }) => l.app === "files").id;
  const notes = me.libraries.find((l: { app: string }) => l.app === "notes").id;
  const id = await upload("latest.txt", new TextEncoder().encode("Newest of all"));
  await call("POST", `/api/files/${files}/upload`, { path: "", uploads: [id] });
  await call("POST", `/api/notes/${notes}/note`, { title: "Shopping", body: "Milk" });
  const r = (await call("GET", "/api/recent")).data;
  expect(r.files[0].library.id).toBe(files);
  expect(r.files[0].hits[0]).toMatchObject({ name: "latest.txt", dir: false });
  expect(r.notes[0].hits.map((n: { title: string }) => n.title)).toEqual(["Shopping"]);
});
