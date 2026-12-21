// Sharing by link and with people: to look at or to change; a password, an end date, taken back;
// never what is encrypted, never outside what is shared. Documents written in together.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serve } from "../src/serve.ts";
import { pdf } from "./pdf.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-shares-"));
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
    liveSaveMs: 20,
    log: (line) => logs.push(line),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  await server.close();
  await rm(work, { recursive: true, force: true });
});

function client() {
  let cookie = "";
  return async (method: string, path: string, body?: unknown) => {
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
    const buf = Buffer.from(await res.arrayBuffer());
    // biome-ignore lint/suspicious/noExplicitAny: test data
    let data: any = {};
    try {
      data = JSON.parse(buf.toString());
    } catch {}
    return { status: res.status, data, buf, headers: res.headers };
  };
}

it("shares a folder and a file by link, read only, and takes it back", async () => {
  const anna = client();
  const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
  await anna("POST", "/api/setup", { code, username: "anna", password: "long enough" });
  const me = (await anna("GET", "/api/me")).data;
  const lib = me.libraries.find((l: { app: string }) => l.app === "files").id;
  const root = join(work, "data", "users", "anna", "files");
  await mkdir(join(root, "Trip", "Day 1"), { recursive: true });
  await writeFile(join(root, "Trip", "notes.txt"), "pack the map");
  await writeFile(join(root, "Trip", "Day 1", "plan.txt"), "walk to the lake");
  await writeFile(join(root, "Trip", ".hidden"), "not for them");
  await writeFile(join(root, "secret.txt"), "not shared");

  const made = await anna("POST", "/api/shares", { libraryId: lib, path: "Trip" });
  expect(made.status).toBe(200);
  const url = made.data.url as string;
  expect(url).toMatch(/^\/s\/[A-Za-z0-9_-]{32}$/);
  const token = url.slice(3);
  // The token isn't kept: not in the list, not in the state database.
  expect(JSON.stringify((await anna("GET", "/api/shares")).data)).not.toContain(token);

  // Anyone with the link, no account.
  const guest = client();
  const page = await guest("GET", `/api/public/${token}`);
  expect(page.data).toMatchObject({ title: "Trip", kind: "folder", by: "anna" });
  expect(page.data.entries.map((e: { name: string }) => e.name).sort()).toEqual([
    "Day 1",
    "notes.txt",
  ]);
  expect(page.headers.get("x-robots-tag")).toContain("noindex");
  const sub = await guest("GET", `/api/public/${token}?path=${encodeURIComponent("Day 1")}`);
  expect(sub.data.entries.map((e: { name: string }) => e.name)).toEqual(["plan.txt"]);
  const file = await guest("GET", `/api/public/${token}/file?path=notes.txt`);
  expect(file.buf.toString()).toBe("pack the map");
  expect(file.headers.get("content-security-policy")).toContain("sandbox");
  // Nothing outside what is shared, nothing hidden.
  for (const bad of ["../secret.txt", ".hidden", "Day 1/../../secret.txt", "/secret.txt"])
    expect(
      (await guest("GET", `/api/public/${token}/file?path=${encodeURIComponent(bad)}`)).status,
    ).toBe(404);
  // The whole folder as a zip.
  const zip = await guest("GET", `/api/public/${token}/zip`);
  expect(zip.headers.get("content-type")).toBe("application/zip");
  expect(zip.buf.includes(Buffer.from("Day 1/plan.txt"))).toBe(true);
  expect(zip.buf.includes(Buffer.from("not for them"))).toBe(false);
  // Read only: there is nothing to write with.
  expect((await guest("POST", `/api/public/${token}/file?path=notes.txt`, {})).status).toBe(405);
  // Taken back: gone.
  const id = made.data.share.id;
  expect((await anna("DELETE", `/api/shares/${id}`)).status).toBe(200);
  expect((await guest("GET", `/api/public/${token}`)).status).toBe(404);

  // A file, with a password and an end.
  const one = await anna("POST", "/api/shares", {
    libraryId: lib,
    path: "Trip/notes.txt",
    password: "lake2024",
    days: 7,
  });
  const t2 = (one.data.url as string).slice(3);
  const other = client();
  expect((await other("GET", `/api/public/${t2}`)).data).toEqual({
    title: "notes.txt",
    by: "anna",
    password: true,
  });
  expect((await other("GET", `/api/public/${t2}/file`)).status).toBe(401);
  expect((await other("POST", `/api/public/${t2}/unlock`, { password: "wrong" })).status).toBe(403);
  // Guessing is slowed down, per link: after 5 wrong ones, a wait.
  const t4 = (
    (await anna("POST", "/api/shares", { libraryId: lib, path: "Trip", password: "guessme" })).data
      .url as string
  ).slice(3);
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++)
    statuses.push(
      (await other("POST", `/api/public/${t4}/unlock`, { password: `nope${i}` })).status,
    );
  expect(statuses).toEqual([403, 403, 403, 403, 403, 429]);
  expect((await other("POST", `/api/public/${t2}/unlock`, { password: "lake2024" })).status).toBe(
    200,
  );
  expect((await other("GET", `/api/public/${t2}`)).data).toMatchObject({
    kind: "file",
    file: { name: "notes.txt" },
  });
  expect((await other("GET", `/api/public/${t2}/file`)).buf.toString()).toBe("pack the map");
  // The cookie of one link opens no other.
  const t3 = (
    (
      await anna("POST", "/api/shares", {
        libraryId: lib,
        path: "secret.txt",
        password: "another1",
      })
    ).data.url as string
  ).slice(3);
  expect((await other("GET", `/api/public/${t3}/file`)).status).toBe(401);
  // Run out: gone.
  server.context.state.createShare({
    userId: me.user.id,
    libraryId: lib,
    kind: "files",
    path: "Trip",
    title: "Trip",
    token: "x".repeat(32),
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  expect((await guest("GET", `/api/public/${"x".repeat(32)}`)).status).toBe(404);
  // Not a guessable token.
  expect((await guest("GET", "/api/public/abc")).status).toBe(404);
});

it("refuses to share what is encrypted", async () => {
  const anna = client();
  await anna("POST", "/api/login", { username: "anna", password: "long enough" });
  const lib = (await anna("GET", "/api/me")).data.libraries.find(
    (l: { app: string }) => l.app === "files",
  ).id;
  const root = join(work, "data", "users", "anna", "files");
  await mkdir(join(root, "Private"), { recursive: true });
  await writeFile(join(root, "Private", ".allod-encrypt"), "");
  const r = await anna("POST", "/api/shares", { libraryId: lib, path: "Private" });
  expect(r.status).toBe(400);
  expect(r.data.error).toMatch(/encrypt/);
});

const filesOf = async (call: ReturnType<typeof client>) =>
  (await call("GET", "/api/me")).data.libraries.find((l: { app: string }) => l.app === "files").id;

it("lets people change things through a link that says so, and only what is shared", async () => {
  const anna = client();
  await anna("POST", "/api/login", { username: "anna", password: "long enough" });
  const lib = await filesOf(anna);
  const root = join(work, "data", "users", "anna", "files");
  await mkdir(join(root, "Club"), { recursive: true });
  await writeFile(join(root, "Club", "list.txt"), "flour");
  await writeFile(join(root, "photo.jpg"), "not really");
  const share = async (body: object) =>
    ((await anna("POST", "/api/shares", { libraryId: lib, ...body })).data.url as string).slice(3);

  const look = await share({ path: "Club" });
  const edit = await share({ path: "Club", role: "write" });
  const guest = client();
  expect((await guest("GET", `/api/public/${look}`)).data.writable).toBe(false);
  expect((await guest("GET", `/api/public/${edit}`)).data.writable).toBe(true);
  for (const [method, path, body] of [
    ["PUT", "file?path=x.txt", {}],
    ["POST", "folder", { path: "", name: "x" }],
    ["POST", "rename", { path: "list.txt", name: "x.txt" }],
    ["DELETE", "item?path=list.txt", undefined],
    ["GET", "doc?path=list.txt&edit=1", undefined],
  ] as const)
    expect((await guest(method, `/api/public/${look}/${path}`, body)).status).toBe(403);

  expect((await guest("PUT", `/api/public/${edit}/file?path=list.txt`, { a: 1 })).data.name).toBe(
    "list (2).txt",
  );
  expect(await readFile(join(root, "Club", "list.txt"), "utf8")).toBe("flour");
  expect(
    (await guest("POST", `/api/public/${edit}/folder`, { path: "", name: "New" })).status,
  ).toBe(200);
  for (const bad of ["../x.txt", ".hidden", "New/../../x.txt", ""])
    expect(
      (await guest("PUT", `/api/public/${edit}/file?path=${encodeURIComponent(bad)}`, {})).status,
    ).toBeGreaterThanOrEqual(400);
  expect((await guest("DELETE", `/api/public/${edit}/item?path=`)).status).toBe(403);
  // Deleted things wait in the owner's bin.
  expect(
    (await guest("DELETE", `/api/public/${edit}/item?path=${encodeURIComponent("list (2).txt")}`))
      .status,
  ).toBe(200);
  expect((await anna("GET", `/api/files/${lib}/bin`)).data.items[0].path).toBe("Club/list (2).txt");
  // A file that can't be edited here is only shared to look at.
  expect(
    (await anna("POST", "/api/shares", { libraryId: lib, path: "photo.jpg", role: "write" }))
      .status,
  ).toBe(400);
  // Renamed: the link goes along.
  await anna("POST", `/api/files/${lib}/move`, { path: "Club", name: "Team" });
  expect((await guest("GET", `/api/public/${edit}`)).status).toBe(200);
  await anna("POST", `/api/files/${lib}/move`, { path: "Team", name: "Club" });
});

it("lets people mark up a pdf through a link that says so", async () => {
  const anna = client();
  await anna("POST", "/api/login", { username: "anna", password: "long enough" });
  const lib = await filesOf(anna);
  const root = join(work, "data", "users", "anna", "files");
  await mkdir(join(root, "Forms"), { recursive: true });
  await writeFile(join(root, "Forms", "form.pdf"), pdf("Sign here"));
  await writeFile(join(root, "Forms", "note.txt"), "hi");
  const share = async (body: object) =>
    ((await anna("POST", "/api/shares", { libraryId: lib, ...body })).data.url as string).slice(3);
  const look = await share({ path: "Forms" });
  const edit = await share({ path: "Forms", role: "write" });
  // A single pdf can be shared to mark up.
  const one = await share({ path: "Forms/form.pdf", role: "write" });
  const marks = JSON.stringify({ version: 1, annotations: [] });
  const guest = client();
  const save = (token: string, path: string, annotations = marks) =>
    guest("POST", `/api/public/${token}/doc/save`, { path, annotations });
  expect((await save(look, "form.pdf")).status).toBe(403);
  expect((await save(edit, "note.txt")).status).toBe(415);
  expect((await save(edit, "form.pdf", "")).status).toBe(400);
  expect((await save(edit, "form.pdf", "not json")).status).toBe(400);
  expect((await save(edit, "form.pdf")).status).toBe(200);
  expect((await save(one, "")).status).toBe(200);
  const page = await guest("GET", `/api/public/${one}/doc`);
  expect(page.status).toBe(200);
  expect((await readFile(join(root, "Forms", "form.pdf"), "latin1")).startsWith("%PDF-")).toBe(
    true,
  );
});

it("shares with people who have an account, in their Files", async () => {
  const anna = client();
  await anna("POST", "/api/login", { username: "anna", password: "long enough" });
  for (const name of ["ben", "cleo"])
    await server.context.createUser({ username: name, password: "long enough", displayName: "" });
  const ben = client();
  const cleo = client();
  await ben("POST", "/api/login", { username: "ben", password: "long enough" });
  await cleo("POST", "/api/login", { username: "cleo", password: "long enough" });
  const lib = await filesOf(anna);
  const give = (path: string, to: string, role: string) =>
    anna("POST", "/api/shares", { libraryId: lib, path, to, role });

  expect((await give("Club", "nobody", "read")).status).toBe(404);
  const made = await give("Club", "ben", "read");
  expect(made.data.url).toBeUndefined();
  const shared = async (call: typeof ben) =>
    (await call("GET", "/api/files")).data.places.filter(
      (p: { kind: string }) => p.kind === "shared",
    );
  const [place] = await shared(ben);
  expect(place).toMatchObject({ name: "Club", writable: false, by: "anna" });
  expect(await shared(cleo)).toEqual([]);
  const at = `/api/files/${place.id}`;
  expect((await cleo("GET", `${at}/list`)).status).toBe(404);
  expect((await ben("GET", `${at}/file?path=list.txt`)).buf.toString()).toBe("flour");
  expect((await ben("GET", `${at}/file?path=${encodeURIComponent("../secret.txt")}`)).status).toBe(
    400,
  );
  expect((await ben("POST", `${at}/folder`, { name: "x" })).status).toBe(403);
  expect((await ben("DELETE", `${at}/item?path=list.txt`)).status).toBe(403);

  expect((await anna("PATCH", `/api/shares/${made.data.share.id}`, { role: "write" })).status).toBe(
    200,
  );
  expect((await ben("POST", `${at}/folder`, { name: "Bens" })).status).toBe(200);
  const gone = await ben("DELETE", `${at}/item?path=list.txt`);
  expect(gone.status).toBe(200);
  // Nothing else of the owner's bin; what he deleted, he can take back.
  expect((await ben("GET", `${at}/bin`)).status).toBe(403);
  const others = (await anna("GET", `/api/files/${lib}/bin`)).data.items.find(
    (i: { by: string }) => i.by !== "ben",
  );
  expect((await ben("POST", `${at}/bin/${others.id}/restore`, {})).status).toBe(404);
  expect((await ben("POST", `${at}/bin/${gone.data.item.id}/restore`, {})).data.path).toBe(
    "list.txt",
  );
  // He can't pass it on.
  expect((await ben("POST", "/api/shares", { libraryId: place.id, path: "" })).status).toBe(404);

  // One file: to edit, nothing around it.
  await give("Club/list.txt", "cleo", "write");
  const [one] = await shared(cleo);
  const list = (await cleo("GET", `/api/files/${one.id}/list`)).data;
  expect(list.entries.map((e: { name: string }) => e.name)).toEqual(["list.txt"]);
  expect(list).toMatchObject({ writable: false, editable: true });
  expect((await cleo("DELETE", `/api/files/${one.id}/item?path=list.txt`)).status).toBe(403);
  expect((await cleo("GET", `/api/files/${one.id}/file?path=Bens`)).status).toBe(404);

  await anna("DELETE", `/api/shares/${made.data.share.id}`);
  expect((await ben("GET", `${at}/list`)).status).toBe(404);
  expect(await shared(ben)).toEqual([]);
});

/** Someone writing in a document: what its page says, and what the stream tells it. */
async function writer(call: ReturnType<typeof client>, doc: string) {
  const html = (await call("GET", doc)).buf.toString();
  const live = JSON.parse(/window\.allodPage=(\{.*?\});/.exec(html)?.[1] ?? "null")?.live;
  const heard: Record<string, unknown>[] = [];
  let stop = new AbortController();
  const listen = async (from: number) => {
    stop = new AbortController();
    const res = await fetch(`${base}/api/live/${live.key}?from=${from}`, { signal: stop.signal });
    (async () => {
      let text = "";
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        text += Buffer.from(chunk).toString();
        const parts = text.split("\n\n");
        text = parts.pop() ?? "";
        for (const p of parts) {
          const data = /^data: (.*)$/m.exec(p)?.[1];
          if (data) heard.push(JSON.parse(data));
        }
      }
    })().catch(() => {});
    return res.status;
  };
  await listen(live.revision);
  let id = 0;
  return {
    html,
    heard,
    listen,
    drop: () => stop.abort(),
    say: (m: object) => call("POST", `/api/live/${live.key}`, m),
    type: (offset: number, text: string, revision = live.revision) =>
      call("POST", `/api/live/${live.key}`, {
        type: "transaction",
        client: 999,
        id: ++id,
        base: revision,
        version: 3,
        ops: [{ op: "insertText", offset, text }],
      }),
  };
}

it("lets people write in one document together, and keeps the file up to date", async () => {
  const anna = client();
  await anna("POST", "/api/login", { username: "anna", password: "long enough" });
  const lib = await filesOf(anna);
  const file = join(work, "data", "users", "anna", "files", "Club", "plan.txt");
  await writeFile(file, "one two");
  const made = await anna("POST", "/api/shares", {
    libraryId: lib,
    path: "Club/plan.txt",
    role: "write",
  });
  const guest = client();
  const token = made.data.url.slice(3);
  const a = await writer(anna, `/api/files/${lib}/doc?path=Club/plan.txt&edit=1`);
  const g = await writer(guest, `/api/public/${token}/doc?edit=1`);

  // Both on the same revision: merged, not overwritten.
  await a.type(0, "A ");
  await g.type(7, " G");
  await expect.poll(() => readFile(file, "utf8")).toBe("A one two G");
  await expect.poll(() => a.heard.some((m) => m.type === "transaction")).toBe(true);
  expect(g.heard.find((m) => m.type === "ack")).toMatchObject({ id: 1, revision: 2 });
  expect(g.heard.find((m) => m.type === "transaction")).toMatchObject({ client: 1, revision: 1 });
  expect(a.heard.filter((m) => m.type === "people").at(-1)?.people).toMatchObject([
    { name: "anna" },
    { name: expect.stringMatching(/^Anonymous [A-Z][a-z]+$/) },
  ]);
  // Away for a moment: told what was missed.
  g.drop();
  await a.type(0, "B ", 2);
  g.heard.length = 0;
  await g.listen(2);
  await expect.poll(() => g.heard.some((m) => m.revision === 3)).toBe(true);
  // An edit that makes no sense is refused; the document stays.
  await g.type(9999, "?", 3);
  await expect.poll(() => g.heard.some((m) => m.type === "refuse")).toBe(true);
  // Someone who opens it to look sees it as it is now.
  await a.type(0, "C ", 3);
  expect((await anna("GET", `/api/files/${lib}/doc?path=Club/plan.txt`)).buf.toString()).toContain(
    "C B A one two G",
  );

  // Taken back: the guest can't write any more.
  await anna("DELETE", `/api/shares/${made.data.share.id}`);
  expect((await g.type(0, "no", 4)).status).toBe(403);
  // Changed by something else while being edited: neither is lost.
  await writeFile(file, "from elsewhere");
  await a.type(0, "D ", 4);
  await expect.poll(() => a.heard.some((m) => m.type === "reload")).toBe(true);
  expect(await readFile(file, "utf8")).toBe("from elsewhere");
  expect(await readFile(file.replace("plan", "plan (edited)"), "utf8")).toBe("D C B A one two G");
  expect((await a.type(0, "late", 5)).status).toBe(410);
});
