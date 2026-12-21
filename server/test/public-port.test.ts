// The port for the internet: share links open there, and nothing else does (no sign-in, no app,
// no WebDAV, no session even with its cookie). New links are given with the public address.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serve } from "../src/serve.ts";

let work: string;
let inside: string;
let outside: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-public-"));
  const web = join(work, "web");
  await mkdir(join(web, "assets"), { recursive: true });
  await writeFile(join(web, "index.html"), "<!doctype html><title>Allod</title>");
  await writeFile(join(web, "assets", "app-1.js"), "console.log(1)");
  await writeFile(join(web, "favicon.svg"), "<svg/>");
  server = await serve({
    port: 0,
    host: "127.0.0.1",
    publicPort: 0,
    publicUrl: "https://share.example.org/",
    dataDir: join(work, "data"),
    vision: {
      model: "fake",
      look: async () => ({ scores: {}, vector: new Float32Array(8) }),
      text: async () => new Float32Array(8),
    },
    webDir: web,
    liveSaveMs: 20,
    log: (line) => logs.push(line),
  });
  inside = `http://127.0.0.1:${server.port}`;
  outside = `http://127.0.0.1:${server.publicPort}`;
});
afterAll(async () => {
  await server.close();
  await rm(work, { recursive: true, force: true });
});

function client(base: string, start = "") {
  let cookie = start;
  const call = async (method: string, path: string, body?: unknown, headers = {}) => {
    const res = await fetch(base + path, {
      method,
      redirect: "manual",
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method !== "GET" ? { "x-allod": "1" } : {}),
        ...(cookie ? { cookie } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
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
  };
  return Object.assign(call, { cookie: () => cookie });
}

/** A request with the path exactly as given (fetch would tidy it up first). */
const raw = (path: string) =>
  new Promise<number>((resolve, reject) => {
    request(`${outside}${path}`, { path }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    })
      .on("error", reject)
      .end();
  });

it("opens share links on the public port, and nothing else", async () => {
  const anna = client(inside);
  const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
  // Setting up and signing in are not there from outside.
  const guest = client(outside);
  expect((await guest("GET", "/api/session")).status).toBe(404);
  expect(
    (await guest("POST", "/api/setup", { code, username: "eve", password: "long enough" })).status,
  ).toBe(404);
  expect(
    (await anna("POST", "/api/setup", { code, username: "anna", password: "long enough" })).status,
  ).toBe(200);
  expect(logs.join("\n")).toContain(`Share links only on http://127.0.0.1:${server.publicPort}`);
  const me = (await anna("GET", "/api/me")).data;
  const lib = me.libraries.find((l: { app: string }) => l.app === "files").id;
  const root = join(work, "data", "users", "anna", "files");
  await mkdir(join(root, "Trip"), { recursive: true });
  await writeFile(join(root, "Trip", "notes.txt"), "pack the map");

  // The link is given with the public address.
  const made = await anna("POST", "/api/shares", {
    libraryId: lib,
    path: "Trip",
    password: "lake",
  });
  expect(made.data.url).toMatch(/^https:\/\/share\.example\.org\/s\/[A-Za-z0-9_-]{32}$/);
  const token = (made.data.url as string).split("/s/")[1];

  // The link's page, the files it is made of, its API.
  const page = await guest("GET", `/s/${token}`);
  expect(page.status).toBe(200);
  expect(page.text).toContain("<title>Allod</title>");
  expect(page.headers.get("x-robots-tag")).toContain("noindex");
  expect((await guest("GET", "/assets/app-1.js")).text).toBe("console.log(1)");
  expect((await guest("GET", "/favicon.svg")).status).toBe(200);
  expect((await guest("GET", `/api/public/${token}`)).data).toMatchObject({ password: true });
  expect((await guest("POST", `/api/public/${token}/unlock`, { password: "lake" })).status).toBe(
    200,
  );
  expect((await guest("GET", `/api/public/${token}`)).data).toMatchObject({ kind: "folder" });
  expect((await guest("GET", `/api/public/${token}/file?path=notes.txt`)).text).toBe(
    "pack the map",
  );
  expect((await guest("GET", "/healthz")).status).toBe(200);

  // Everything else: not found, even with a session's cookie.
  const signedIn = client(outside);
  const cookie = anna.cookie();
  expect(cookie).toMatch(/=/);
  for (const path of [
    "/",
    "/files",
    "/photos",
    "/admin",
    "/index.html/x",
    "/s/",
    `/s/${token}/more`,
    "/api/me",
    "/api/version",
    "/api/shares",
    "/api/files",
    "/api/people",
    "/api/live",
    "/dav/",
    "/dav/files/",
    "/.well-known/caldav",
    "/../../etc/passwd",
  ]) {
    const r = await signedIn("GET", path, undefined, { cookie });
    expect([path, r.status]).toEqual([path, 404]);
    expect(r.text).not.toContain("<title>Allod</title>");
  }
  for (const method of ["PROPFIND", "OPTIONS", "POST", "DELETE"])
    expect((await signedIn(method, "/", undefined, { cookie })).status).not.toBe(200);
  expect((await signedIn("POST", "/api/logout", {}, { cookie })).status).toBe(404);
  expect(
    (await signedIn("POST", "/api/shares", { libraryId: lib, path: "Trip" }, { cookie })).status,
  ).toBe(404);
  // Not by way of dot segments either.
  expect(await raw("/api/public/../me")).toBe(404);
  expect(await raw("/api/public/%2e%2e/me")).toBe(404);
  expect(await raw("/s/%2e%2e/api/me")).toBe(404);

  // The same link opens on the app's own port too: which port is put on the internet can change
  // later, and links given out keep working (only the address in front of /s/ differs).
  const there = client(inside);
  expect((await there("GET", `/s/${token}`)).text).toContain("<title>Allod</title>");
  expect((await there("POST", `/api/public/${token}/unlock`, { password: "lake" })).status).toBe(
    200,
  );
  expect((await there("GET", `/api/public/${token}/file?path=notes.txt`)).text).toBe(
    "pack the map",
  );

  // The app's own port is as it was.
  expect((await anna("GET", "/api/me")).status).toBe(200);
  expect((await anna("GET", "/files")).text).toContain("<title>Allod</title>");
  expect((await anna("GET", "/api/version")).status).toBe(200);
});

/** Someone writing in a document, on one port: its page, and what its stream tells it. */
async function writer(base: string, call: ReturnType<typeof client>, doc: string) {
  const html = (await call("GET", doc)).text;
  const live = JSON.parse(/window\.allodPage=(\{.*?\});/.exec(html)?.[1] ?? "null")?.live;
  const heard: Record<string, unknown>[] = [];
  const stop = new AbortController();
  const res = await fetch(`${base}/api/live/${live.key}?from=${live.revision}`, {
    signal: stop.signal,
  });
  expect(res.status).toBe(200);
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
  let id = 0;
  return {
    heard,
    stop: () => stop.abort(),
    type: (offset: number, text: string) =>
      call("POST", `/api/live/${live.key}`, {
        type: "transaction",
        client: 999,
        id: ++id,
        base: live.revision,
        version: 3,
        ops: [{ op: "insertText", offset, text }],
      }),
  };
}

it("lets a guest on the public port write in a document together with its owner", async () => {
  const anna = client(inside);
  expect(
    (await anna("POST", "/api/login", { username: "anna", password: "long enough" })).status,
  ).toBe(200);
  const lib = (await anna("GET", "/api/me")).data.libraries.find(
    (l: { app: string }) => l.app === "files",
  ).id;
  const path = join(work, "data", "users", "anna", "files", "plan.txt");
  await writeFile(path, "one two");
  const made = await anna("POST", "/api/shares", {
    libraryId: lib,
    path: "plan.txt",
    role: "write",
  });
  const token = (made.data.url as string).split("/s/")[1];

  // The guest's browser has the owner's session too: on the public port it counts for nothing.
  const guest = client(outside, anna.cookie());
  const a = await writer(inside, anna, `/api/files/${lib}/doc?path=plan.txt&edit=1`);
  const g = await writer(outside, guest, `/api/public/${token}/doc?edit=1`);
  try {
    await a.type(0, "A ");
    await g.type(7, " G");
    // Merged, written to the file, and each told of the other.
    await expect.poll(() => readFile(path, "utf8")).toBe("A one two G");
    await expect.poll(() => a.heard.some((m) => m.type === "transaction")).toBe(true);
    await expect.poll(() => g.heard.some((m) => m.type === "transaction")).toBe(true);
    // On the public port the guest is a guest (an animal), even with the owner's cookie.
    expect(a.heard.filter((m) => m.type === "people").at(-1)?.people).toMatchObject([
      { name: "anna" },
      { name: expect.stringMatching(/^Anonymous [A-Z][a-z]+$/) },
    ]);
  } finally {
    a.stop();
    g.stop();
  }
});
