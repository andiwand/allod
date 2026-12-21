// Folders an admin gives one user as their own: more than one Photos or Files library each.

import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serve } from "../src/serve.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];

class Client {
  cookie = "";
  async call(method: string, path: string, body?: unknown) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method !== "GET" ? { "x-allod": "1" } : {}),
        ...(this.cookie ? { cookie: this.cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0] ?? "";
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  }
}

const admin = new Client();
const anna = new Client();
let annaId: number;

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-own-"));
  server = await serve({
    port: 0,
    host: "127.0.0.1",
    dataDir: join(work, "data"),
    webDir: join(work, "no-web"),
    log: (line) => logs.push(line),
  });
  base = `http://127.0.0.1:${server.port}`;
  const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
  await admin.call("POST", "/api/setup", { code, username: "root", password: "long enough" });
  const made = await admin.call("POST", "/api/admin/users", {
    username: "anna",
    displayName: "Anna",
    password: "long enough",
  });
  annaId = (made.data.user as { id: number }).id;
  await anna.call("POST", "/api/login", { username: "anna", password: "long enough" });
});

afterAll(async () => {
  await server.close();
  await rm(work, { recursive: true, force: true });
});

type Lib = { id: number; app: string; ownerId: number | null; role: string; filled: boolean };

it("gives a user a folder of their own, beside the ones every account has", async () => {
  const disk = join(work, "anna-disk");
  await mkdir(join(disk, "Taxes"), { recursive: true });
  await writeFile(join(disk, "Taxes", "big.bin"), Buffer.alloc(1_000_000));

  const surveyed = await admin.call(
    "GET",
    `/api/admin/survey?path=${encodeURIComponent(disk)}&owner=${annaId}`,
  );
  expect((surveyed.data.apps as { app: string }[]).map((a) => a.app)).toEqual(["files"]);

  const made = await admin.call("POST", "/api/admin/libraries", {
    app: "files",
    name: "Old disk",
    path: disk,
    ownerId: annaId,
  });
  expect(made.status).toBe(200);
  const id = (made.data.library as Lib).id;

  const mine = (await anna.call("GET", "/api/me")).data.libraries as Lib[];
  const files = mine.filter((l) => l.app === "files");
  expect(files.map((l) => [l.role, l.filled])).toEqual([
    ["owner", false],
    ["owner", true],
  ]);
  expect(files[1]?.id).toBe(id);

  // A disk of their own, outside the data folder, counts towards their storage too.
  const user = server.context.state.userById(annaId);
  expect(await server.context.usedBytes(user as never)).toBeGreaterThanOrEqual(1_000_000);

  expect(
    (
      await admin.call("POST", "/api/admin/libraries", {
        app: "files",
        name: "x",
        path: join(work, "y"),
        ownerId: 999,
      })
    ).status,
  ).toBe(400);
});

it("keeps a user's Photos read in place with their data, and their chats in their first library", async () => {
  const pictures = join(work, "anna-pictures");
  await mkdir(pictures, { recursive: true });
  const sharp = (await import("sharp")).default;
  await sharp({ create: { width: 20, height: 20, channels: 3, background: "#7a5" } })
    .jpeg()
    .toFile(join(pictures, "lake.jpg"));
  const surveyed = await admin.call(
    "GET",
    `/api/admin/survey?path=${encodeURIComponent(pictures)}&owner=${annaId}`,
  );
  const photos = (surveyed.data.apps as { app: string; path: string; inPlace?: string }[]).find(
    (a) => a.app === "photos",
  );
  expect(photos?.path).toBe(
    join(work, "data", "users", "anna", "folders", "anna-pictures", "photos"),
  );
  const made = await admin.call("POST", "/api/admin/libraries", {
    app: "photos",
    name: "Camera",
    path: photos?.path,
    inPlace: { folder: pictures },
    ownerId: annaId,
  });
  expect(made.status).toBe(200);
  await server.context.idle();

  const ctx = server.context;
  const own = ctx.state
    .libraries()
    .filter((l) => l.app === "photos" && l.ownerId === annaId)
    .sort((a, b) => a.id - b.id);
  expect(own).toHaveLength(2);
  expect(Object.keys(ctx.linkedRoots(own[0] as never))).toHaveLength(1);
  expect(ctx.linkedRoots(own[1] as never)).toEqual({});
});

it("moves a folder between a user and everybody", async () => {
  const lib = server.context.state.libraries().find((l) => l.name === "Old disk") as { id: number };
  await admin.call("PUT", `/api/admin/libraries/${lib.id}/members`, {
    userId: annaId,
    role: "read",
  });
  const shared = await admin.call("PATCH", `/api/admin/libraries/${lib.id}`, { ownerId: null });
  expect((shared.data.library as Lib).ownerId).toBeNull();
  const back = await admin.call("PATCH", `/api/admin/libraries/${lib.id}`, { ownerId: annaId });
  expect((back.data.library as Lib).ownerId).toBe(annaId);
  // The owner isn't also a member.
  expect(server.context.state.members(lib.id)).toEqual([]);
  // A refused change changes nothing, the owner neither.
  const clash = await admin.call("PATCH", `/api/admin/libraries/${lib.id}`, {
    ownerId: null,
    path: join(work, "data", "users", "anna", "files"),
  });
  expect(clash.status).toBe(400);
  expect(server.context.state.libraryById(lib.id)?.ownerId).toBe(annaId);
});

it.skipIf(process.getuid?.() === 0)(
  "refuses a library folder Allod can't write to, and says what to do",
  async () => {
    const fotos = join(work, "herbert", "Fotos");
    await mkdir(fotos, { recursive: true });
    await writeFile(join(fotos, "IMG_1.jpg"), "x");
    await chmod(fotos, 0o555);
    try {
      const laidOut = await admin.call("POST", "/api/admin/libraries", {
        app: "photos",
        name: "Fotos",
        path: fotos,
      });
      expect(laidOut.status).toBe(400);
      expect(laidOut.data.error).toMatch(/A folder I already have/);
      // Files may show it to look at.
      const files = await admin.call("POST", "/api/admin/libraries", {
        app: "files",
        name: "Fotos",
        path: fotos,
      });
      expect(files.status).toBe(200);
      await admin.call("DELETE", `/api/admin/libraries/${(files.data.library as Lib).id}`);
      // Read in place, with Allod's notes where it can write: fine.
      const surveyed = await admin.call(
        "GET",
        `/api/admin/survey?path=${encodeURIComponent(fotos)}`,
      );
      expect(surveyed.data).toMatchObject({ exists: true, writable: false, spareWritable: true });
      const inPlace = await admin.call("POST", "/api/admin/libraries", {
        app: "photos",
        name: "Fotos",
        path: surveyed.data.spare,
        inPlace: { folder: fotos },
      });
      expect(inPlace.status).toBe(200);
      // The library made wrongly before (its own folder the photo folder) can be put right: its
      // Edit asks without it, so Photos in place is offered.
      const id = (inPlace.data.library as Lib).id;
      await admin.call("DELETE", `/api/admin/libraries/${id}`);
      const wrong = server.context.state.createLibrary({
        app: "photos",
        name: "Wrong",
        path: fotos,
      });
      const asked = await admin.call(
        "GET",
        `/api/admin/survey?path=${encodeURIComponent(fotos)}&except=${wrong.id}`,
      );
      const offer = (asked.data.apps as { app: string; inPlace?: string }[]).find((a) => a.inPlace);
      expect(offer?.inPlace).toBe(fotos);
      const fixed = await admin.call("PATCH", `/api/admin/libraries/${wrong.id}`, {
        path: asked.data.spare,
        inPlace: { folder: fotos },
      });
      expect(fixed.status).toBe(200);
      expect(server.context.state.libraryById(wrong.id)?.path).toBe(asked.data.spare);
    } finally {
      await chmod(fotos, 0o755);
    }
  },
);

it.skipIf(process.getuid?.() === 0)(
  "refuses a folder Allod can't make, saying so, and adds no library",
  async () => {
    const locked = join(work, "locked");
    await mkdir(locked, { recursive: true });
    await chmod(locked, 0o555);
    try {
      const count = server.context.state.libraries().length;
      const made = await admin.call("POST", "/api/admin/libraries", {
        app: "files",
        name: "Typo",
        path: join(locked, "herber"),
      });
      expect(made.status).toBe(400);
      expect(made.data.error).toMatch(/can't make/);
      expect(server.context.state.libraries()).toHaveLength(count);
    } finally {
      await chmod(locked, 0o755);
    }
  },
);

it("counts the photo folder a library of theirs reads in place towards their storage", async () => {
  const user = server.context.state.userById(annaId) as never;
  const before = await server.context.usedBytes(user);
  const album = join(work, "anna-album");
  await mkdir(album, { recursive: true });
  await writeFile(join(album, "IMG_2.jpg"), Buffer.alloc(700_000));
  const made = await admin.call("POST", "/api/admin/libraries", {
    app: "photos",
    name: "Album",
    path: join(work, "data", "users", "anna", "folders", "anna-album", "photos"),
    inPlace: { folder: album },
    ownerId: annaId,
  });
  expect(made.status).toBe(200);
  server.context.usage.invalidate();
  expect((await server.context.usedBytes(user)) - before).toBeGreaterThanOrEqual(700_000);
});
