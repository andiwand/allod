// Notes on the server: every user has a Notes library; notes made, changed (one writer at a
// time), moved, with attachments, deleted into the bin and back, found by search, and Google
// Keep imported from a Takeout.

import { mkdtemp, readFile, rm } from "node:fs/promises";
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
  work = await mkdtemp(join(tmpdir(), "allod-notes-"));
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
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: test data
  let data: any = {};
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, data, text };
}

let lib = 0;

it("gives every user a Notes library, and keeps notes as Markdown files", async () => {
  const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
  await call("POST", "/api/setup", {
    code,
    username: "anna",
    password: "long enough",
    displayName: "Anna",
  });
  lib = (await call("GET", "/api/me")).data.libraries.find(
    (l: { app: string }) => l.app === "notes",
  ).id;
  const made = await call("POST", `/api/notes/${lib}/note`, {
    title: "Groceries",
    body: "- [ ] milk\n- [ ] bread\n",
    labels: ["home", " home ", ""],
    color: "yellow",
  });
  expect(made.status).toBe(200);
  const note = made.data.note;
  expect(note).toMatchObject({
    path: "Groceries.md",
    labels: ["home"],
    color: "yellow",
    checklist: { done: 0, total: 2 },
  });
  const file = await readFile(join(work, "data", "users", "anna", "notes", "Groceries.md"), "utf8");
  expect(file).toContain("color: yellow");
  expect(file).toContain("- [ ] milk");

  // Changed with what was read; a stale etag is refused.
  const changed = await call("POST", `/api/notes/${lib}/note`, {
    path: note.path,
    etag: note.etag,
    title: "Groceries",
    body: "- [x] milk\n- [ ] bread\n",
    pinned: true,
  });
  expect(changed.data.note).toMatchObject({ pinned: true, checklist: { done: 1, total: 2 } });
  const stale = await call("POST", `/api/notes/${lib}/note`, {
    path: note.path,
    etag: note.etag,
    title: "Groceries",
    body: "lost?",
  });
  expect(stale.status).toBe(409);

  // An attachment, and a move into a notebook.
  const attached = await call(
    "POST",
    `/api/notes/${lib}/attach?path=Groceries.md&name=receipt.txt`,
    undefined,
    new TextEncoder().encode("2 x milk"),
  );
  expect(attached.data.note.attachments).toEqual(["receipt.txt"]);
  await call("POST", `/api/notes/${lib}/folder`, { path: "Home" });
  const moved = await call("POST", `/api/notes/${lib}/move`, {
    path: "Groceries.md",
    folder: "Home",
  });
  expect(moved.data.note.path).toBe("Home/Groceries.md");
  const a = await call(
    "GET",
    `/api/notes/${lib}/attachment?path=Home/Groceries.md&name=receipt.txt`,
  );
  expect(a.text).toBe("2 x milk");
  const listed = (await call("GET", `/api/notes/${lib}`)).data;
  expect(listed.folders).toEqual(["Home"]);
  expect(listed.labels).toEqual([{ name: "home", count: 1 }]);

  // Found by the search across apps.
  const found = (await call("GET", "/api/search?q=bread")).data;
  expect(found.notes[0].hits[0].title).toBe("Groceries");

  // Deleted into the bin, and back.
  const gone = await call("DELETE", `/api/notes/${lib}/note?path=Home/Groceries.md`);
  expect(gone.data.items).toHaveLength(2);
  expect((await call("GET", `/api/notes/${lib}`)).data.notes).toEqual([]);
  await call("POST", `/api/notes/${lib}/restore`, { items: gone.data.items });
  const back = (await call("GET", `/api/notes/${lib}/note?path=Home/Groceries.md`)).data.note;
  expect(back.attachments).toEqual(["receipt.txt"]);
  // Not out of the library.
  expect((await call("GET", `/api/notes/${lib}/note?path=../files/x.md`)).status).toBe(400);
});

it("imports Google Keep from a Takeout .zip", async () => {
  const zip = new yazl.ZipFile();
  zip.addBuffer(
    Buffer.from(
      JSON.stringify({
        title: "Trip ideas",
        textContent: "Trieste in May",
        isTrashed: false,
        color: "BLUE",
      }),
    ),
    "Takeout/Keep/Trip ideas.json",
  );
  zip.end();
  const chunks: Buffer[] = [];
  for await (const c of zip.outputStream) chunks.push(c as Buffer);
  const bytes = new Uint8Array(Buffer.concat(chunks));
  const made = await call("POST", "/api/uploads", { name: "takeout.zip", size: bytes.length });
  const id = made.data.upload.id;
  await call("PUT", `/api/uploads/${id}`, undefined, bytes, {
    "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
  });
  const found = await call("POST", "/api/imports/detect", { uploads: [id] });
  expect(found.data.groups[0].kind).toBe("google-keep");
  const job = await call("POST", "/api/jobs", {
    libraryId: lib,
    kind: "google-keep",
    uploads: [id],
  });
  expect(job.status).toBe(200);
  await server.context.idle();
  const note = (
    await call("GET", `/api/notes/${lib}/note?path=${encodeURIComponent("Trip ideas.md")}`)
  ).data.note;
  expect(note).toMatchObject({ title: "Trip ideas", color: "blue" });
  expect(note.body).toContain("Trieste in May");
});

it("merges two people's changes to one note, and tells who else has it open", async () => {
  // Ben may write in Anna's notes.
  await call("POST", "/api/admin/users", { username: "ben", password: "ben password" });
  const users = (await call("GET", "/api/admin/users")).data.users as {
    id: number;
    username: string;
  }[];
  const benId = users.find((u) => u.username === "ben")?.id;
  expect(
    (await call("PUT", `/api/admin/libraries/${lib}/members`, { userId: benId, role: "write" }))
      .status,
  ).toBe(200);
  let benCookie = "";
  const ben = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method !== "GET" ? { "x-allod": "1" } : {}),
        ...(benCookie ? { cookie: benCookie } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const set = res.headers.get("set-cookie");
    if (set) benCookie = set.split(";")[0] ?? "";
    // biome-ignore lint/suspicious/noExplicitAny: test data
    return { status: res.status, data: (await res.json().catch(() => ({}))) as any };
  };
  await ben("POST", "/api/login", { username: "ben", password: "ben password" });

  const made = (
    await call("POST", `/api/notes/${lib}/note`, {
      title: "Trip",
      body: "Train at 9\nHotel: ?\nBring: map",
    })
  ).data.note;
  const read = { title: made.title, body: made.body };
  // Both have it open.
  expect(
    (await call("GET", `/api/notes/${lib}/watch?path=${encodeURIComponent(made.path)}`)).data
      .editors,
  ).toEqual([]);
  expect(
    (await ben("GET", `/api/notes/${lib}/watch?path=${encodeURIComponent(made.path)}`)).data
      .editors,
  ).toEqual(["Anna"]);
  expect(
    (await call("GET", `/api/notes/${lib}/watch?path=${encodeURIComponent(made.path)}`)).data
      .editors,
  ).toEqual(["ben"]);
  // Anna changes the hotel, Ben what to bring, both from the same version.
  const a = await call("POST", `/api/notes/${lib}/note`, {
    path: made.path,
    etag: made.etag,
    base: read,
    title: "Trip",
    body: "Train at 9\nHotel: Seeblick\nBring: map",
  });
  expect(a.data.note.merged).toBeUndefined();
  const b = await ben("POST", `/api/notes/${lib}/note`, {
    path: made.path,
    etag: made.etag,
    base: read,
    title: "Trip",
    body: "Train at 9\nHotel: ?\nBring: map, boots",
  });
  expect(b.status).toBe(200);
  expect(b.data.note.merged).toEqual({ clean: true });
  expect(b.data.note.body).toBe("Train at 9\nHotel: Seeblick\nBring: map, boots");
  // The watch shows the new version to Anna.
  expect(
    (await call("GET", `/api/notes/${lib}/watch?path=${encodeURIComponent(made.path)}`)).data.etag,
  ).toBe(b.data.note.etag);
  // Without a base, a stale save is still refused.
  expect(
    (
      await call("POST", `/api/notes/${lib}/note`, {
        path: made.path,
        etag: made.etag,
        title: "Trip",
        body: "x",
      })
    ).status,
  ).toBe(409);
});
