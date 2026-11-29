// Share links: a folder, a file or an album for anyone with the link; read only; a password, an
// end date, taken back; never what is encrypted, never outside what is shared.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serve } from "../src/serve.ts";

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
