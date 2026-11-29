// Encryption in Photos against the real server: a library that encrypts what comes in (an import
// leaves nothing plain behind: the photo, its details and thumbnails are encrypted for the
// owner), and a plain photo encrypted in the browser (the plain one goes, without its name in
// deleted.jsonl). See "Photos" in spec/encryption.md.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decryptBytes,
  encryptBytes,
  keyPairFromWords,
  lockIdentity,
  type NameLine,
  newEntryKey,
  newId,
  newRecoveryWords,
  openEntryKey,
  openName,
  sealName,
} from "@allod/seal";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serve } from "../src/serve.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-photos-enc-"));
  server = await serve({
    port: 0,
    host: "127.0.0.1",
    dataDir: join(work, "data"),
    vision: {
      model: "fake",
      // Sees people in every picture; every phrase means the same.
      look: async () => ({ scores: { people: 0.9 }, vector: new Float32Array([1, 0, 0, 0]) }),
      text: async () => new Float32Array([1, 0, 0, 0]),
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

let cookie = "";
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
  const type = res.headers.get("content-type") ?? "";
  return {
    status: res.status,
    data: (type.includes("json") ? await res.json() : {}) as Record<string, unknown>,
    bytes: type.includes("json") ? new Uint8Array() : new Uint8Array(await res.arrayBuffer()),
  };
}

async function upload(name: string, bytes: Uint8Array): Promise<string> {
  const made = await call("POST", "/api/uploads", { name, size: bytes.length });
  const id = (made.data.upload as { id: string }).id;
  await call("PUT", `/api/uploads/${id}`, undefined, bytes, {
    "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
  });
  return id;
}

async function picture(color: string): Promise<Uint8Array> {
  const sharp = (await import("sharp")).default;
  return new Uint8Array(
    await sharp({ create: { width: 64, height: 48, channels: 3, background: color } })
      .jpeg()
      .withExif({
        IFD0: { DateTime: "2021:07:04 12:30:00" },
        IFD2: { DateTimeOriginal: "2021:07:04 12:30:00" },
      })
      .toBuffer(),
  );
}

async function waitJob(id: number) {
  await server.context.idle();
  const jobs = (await call("GET", "/api/jobs")).data.jobs as { id: number; status: string }[];
  return jobs.find((j) => j.id === id);
}

let lib = 0;
let root = "";
let pair: Awaited<ReturnType<typeof keyPairFromWords>>;
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

describe("encryption in Photos", () => {
  it("sets up a user with keys and a Photos library", async () => {
    const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
    await call("POST", "/api/setup", {
      code,
      username: "anna",
      password: "long enough",
      displayName: "Anna",
    });
    pair = await keyPairFromWords(newRecoveryWords());
    const locked = await lockIdentity(pair.identity, "a long passphrase", { workFactor: 10 });
    await call("PUT", "/api/keys", { recipient: pair.recipient, identity: b64(locked) });
    const libraries = (await call("GET", "/api/me")).data.libraries as {
      id: number;
      app: string;
    }[];
    lib = libraries.find((l) => l.app === "photos")?.id as number;
    expect(lib).toBeGreaterThan(0);
    root = join(work, "data", "users", "anna", "photos");
    expect((await call("GET", `/api/photos/${lib}/encryption`)).data).toMatchObject({
      everything: false,
      recipients: [],
      count: 0,
    });
  });

  it("encrypts what an import brings once the library encrypts everything", async () => {
    const on = await call("POST", `/api/photos/${lib}/encryption`, { everything: true });
    expect(on.data).toEqual({ everything: true, recipients: [pair.recipient] });
    expect(await readFile(join(root, "allod.toml"), "utf8")).toMatch(
      /\[encryption\][^[]*everything = true/,
    );

    const id = await upload("beach.jpg", await picture("#2a8"));
    const started = await call("POST", "/api/jobs", {
      libraryId: lib,
      kind: "files",
      uploads: [id],
    });
    const job = await waitJob((started.data.job as { id: number }).id);
    expect(job).toMatchObject({ status: "done" });

    // Nothing plain: no dated folders, no thumbnails in the plain cache, not in the index.
    expect(existsSync(join(root, "library"))).toBe(false);
    expect((await call("GET", `/api/photos/${lib}/items`)).data.items).toEqual([]);
    const listed = (await call("GET", `/api/photos/${lib}/encrypted`)).data.items as {
      id: string;
      size: number;
    }[];
    expect(listed).toHaveLength(1);
    const photo = listed[0]?.id as string;
    expect((await readdir(join(root, "encrypted"))).sort()).toEqual(
      [`${photo}.age`, `${photo}.json.age`].sort(),
    );
    for (const name of await readdir(join(root, "encrypted")))
      expect(await readFile(join(root, "encrypted", name), "latin1")).not.toContain("beach");

    // Only the key opens it: the details, the photo, the thumbnails.
    const json = (await call("GET", `/api/photos/${lib}/encrypted/${photo}/json`)).bytes;
    const details = JSON.parse(new TextDecoder().decode(await decryptBytes(pair.identity, json)));
    expect(details).toMatchObject({
      v: 1,
      id: photo,
      kind: "photo",
      area: "library",
      name: "beach.jpg",
      type: "image/jpeg",
      record: { originalName: "beach.jpg", width: 64, height: 48 },
    });
    expect(details.record.taken).toMatch(/^2021-07-04T12:30:00/);
    const file = (await call("GET", `/api/photos/${lib}/encrypted/${photo}/file`)).bytes;
    const plain = await decryptBytes(pair.identity, file);
    expect(plain[0]).toBe(0xff);
    const thumb = (await call("GET", `/api/photos/${lib}/encrypted/${photo}/s`)).bytes;
    const webp = await decryptBytes(pair.identity, thumb);
    expect(new TextDecoder().decode(webp.subarray(8, 12))).toBe("WEBP");
    // Decrypting on the server, for a session that gave it the key.
    const onServer = `/api/photos/${lib}/encrypted/${photo}/file?decrypt=1`;
    expect((await call("GET", onServer)).status).toBe(423);
    await call("POST", "/api/keys/session", { identity: pair.identity });
    const got = await call("GET", onServer);
    expect(got.status).toBe(200);
    expect(got.bytes).toEqual(plain);
    const small = await call("GET", `/api/photos/${lib}/encrypted/${photo}/s?decrypt=1`);
    expect(new TextDecoder().decode(small.bytes.subarray(8, 12))).toBe("WEBP");
    await call("DELETE", "/api/keys/session");
    // Off again: imports stay plain.
    await call("POST", `/api/photos/${lib}/encryption`, { everything: false });
    const second = await upload("garden.jpg", await picture("#a52"));
    const job2 = await call("POST", "/api/jobs", {
      libraryId: lib,
      kind: "files",
      uploads: [second],
    });
    await waitJob((job2.data.job as { id: number }).id);
    expect((await call("GET", `/api/photos/${lib}/items`)).data.items).toHaveLength(1);
  });

  it("zips chosen photos; encrypted ones only while the server holds the key", async () => {
    const plain = (await call("GET", `/api/photos/${lib}/items`)).data.items as { path: string }[];
    const sealed = (await call("GET", `/api/photos/${lib}/encrypted`)).data.items as {
      id: string;
    }[];
    const paths = [plain[0]?.path as string, `encrypted/${sealed[0]?.id}`];
    const names = async () => {
      const offer = await call("POST", `/api/photos/${lib}/zip`, { paths, name: "Summer" });
      const res = await fetch(base + String(offer.data.url), { headers: { cookie } });
      expect(res.headers.get("content-disposition")).toContain("Summer.zip");
      const dir = await mkdtemp(join(tmpdir(), "allod-pzip-"));
      await writeFile(join(dir, "x.zip"), new Uint8Array(await res.arrayBuffer()));
      const out = execFileSync(
        "python3",
        [
          "-c",
          "import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print('\\n'.join(sorted(z.namelist())))",
          join(dir, "x.zip"),
        ],
        { encoding: "utf8" },
      );
      await rm(dir, { recursive: true, force: true });
      return out.trim().split("\n");
    };
    expect(await names()).toEqual([plain[0]?.path.split("/").at(-1)]);
    await call("POST", "/api/keys/session", { identity: pair.identity });
    expect((await names()).sort()).toEqual([plain[0]?.path.split("/").at(-1), "beach.jpg"].sort());
    await call("DELETE", "/api/keys/session");
  });

  it("stores a photo encrypted in the browser, and removes the plain one it replaces", async () => {
    const items = (await call("GET", `/api/photos/${lib}/items`)).data.items as { path: string }[];
    const path = items[0]?.path as string;
    const plain = (await call("GET", `/api/photos/${lib}/file?path=${encodeURIComponent(path)}`))
      .bytes;
    const id = newId();
    const sealed = await encryptBytes([pair.recipient], plain);
    const up = await upload(`${id}.age`, sealed);
    // Not encrypted: refused.
    const bad = await call("POST", `/api/photos/${lib}/encrypted`, {
      id,
      upload: up,
      json: b64(new TextEncoder().encode("{}")),
    });
    expect(bad.status).toBe(400);
    const json = await encryptBytes([pair.recipient], JSON.stringify({ v: 1, id }));
    const done = await call("POST", `/api/photos/${lib}/encrypted`, {
      id,
      upload: up,
      json: b64(json),
      replaces: path,
    });
    expect(done.status).toBe(200);
    expect(done.data).toMatchObject({ id, replaced: [path], kept: false });
    expect((await call("GET", `/api/photos/${lib}/items`)).data.items).toEqual([]);
    expect(existsSync(join(root, path))).toBe(false);
    // Remembered, without its name, so an import doesn't bring the plain one back.
    const deleted = await readFile(join(root, "deleted.jsonl"), "utf8");
    expect(deleted).toContain('"encrypted":true');
    expect(deleted).not.toContain("garden");
    expect((await call("GET", `/api/photos/${lib}/encrypted`)).data.items).toHaveLength(2);
    const back = (await call("GET", `/api/photos/${lib}/encrypted/${id}/file`)).bytes;
    expect(await decryptBytes(pair.identity, back)).toEqual(plain);
  });

  it("encrypts photos that are there plain, as a job: an album becomes an encrypted album", async () => {
    // Two plain photos in an album.
    const one = await upload("one.jpg", await picture("#123"));
    const two = await upload("two.jpg", await picture("#456"));
    for (const u of [one, two]) {
      const made = await call("POST", "/api/uploads", { name: "x", size: 1 }).catch(
        () => undefined,
      );
      void made;
      const job = await call("POST", "/api/jobs", { libraryId: lib, kind: "files", uploads: [u] });
      await waitJob((job.data.job as { id: number }).id);
    }
    const items = (await call("GET", `/api/photos/${lib}/items`)).data.items as { path: string }[];
    expect(items.length).toBe(2);
    // Chosen photos.
    const started = await call("POST", `/api/photos/${lib}/encrypt`, { paths: [items[0]?.path] });
    expect(started.status).toBe(200);
    const job = await waitJob((started.data.job as { id: number }).id);
    expect(job).toMatchObject({ status: "done" });
    expect((await call("GET", `/api/photos/${lib}/items`)).data.items).toHaveLength(1);
    // All the rest.
    const all = await call("POST", `/api/photos/${lib}/encrypt`, { all: true });
    await waitJob((all.data.job as { id: number }).id);
    expect((await call("GET", `/api/photos/${lib}/items`)).data.items).toEqual([]);
    const listed = (await call("GET", `/api/photos/${lib}/encrypted`)).data.items as {
      id: string;
    }[];
    expect(listed).toHaveLength(4);
    // No plain thumbnails, sidecars or photos are left behind.
    for (const dir of ["library", "undated"]) {
      const walk = async (d: string): Promise<string[]> => {
        const out: string[] = [];
        for (const e of await readdir(d, { withFileTypes: true }).catch(() => []))
          out.push(...(e.isDirectory() ? await walk(join(d, e.name)) : [e.name]));
        return out;
      };
      expect(await walk(join(root, dir))).toEqual([]);
    }
    expect(
      (
        await readdir(join(root, ".allod", "thumbs", "s"), { recursive: true }).catch(() => [])
      ).filter((n) => String(n).endsWith(".webp")),
    ).toEqual([]);
  });

  it("encrypts an album: its name sealed, its photos in it by its id, its folder gone", async () => {
    const bytes = await picture("#789");
    const made = await call("POST", "/api/uploads", {
      name: "lake.jpg",
      size: bytes.length,
      folder: "Summer trip",
    });
    const up = (made.data.upload as { id: string }).id;
    await call("PUT", `/api/uploads/${up}`, undefined, bytes, {
      "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
    });
    const job = await call("POST", "/api/jobs", { libraryId: lib, kind: "files", uploads: [up] });
    await waitJob((job.data.job as { id: number }).id);
    expect(existsSync(join(root, "albums", "Summer trip"))).toBe(true);
    const entry = await newEntryKey([pair.recipient]);
    await call("POST", `/api/photos/${lib}/key`, { k: entry.k, file: b64(entry.file) });
    const albumId = newId();
    const line = sealName(
      entry,
      albumId,
      { name: "Summer trip", type: "", size: 0, modified: new Date().toISOString() },
      true,
    );
    const started = await call("POST", `/api/photos/${lib}/encrypt`, {
      album: "Summer trip",
      albumLine: line,
    });
    expect(started.status).toBe(200);
    await waitJob((started.data.job as { id: number }).id);
    expect(existsSync(join(root, "albums", "Summer trip"))).toBe(false);
    expect((await call("GET", `/api/photos/${lib}/items`)).data.items).toEqual([]);
    const lines = (await call("GET", `/api/photos/${lib}/encrypted-albums`)).data
      .lines as NameLine[];
    const key = await openEntryKey(
      pair.identity,
      (await call("GET", `/api/photos/${lib}/key/${lines[0]?.k}`)).bytes,
    );
    expect(openName(key, lines[0] as NameLine).name).toBe("Summer trip");
    // The photo's details name the album by its id, not its name.
    const ids = (await call("GET", `/api/photos/${lib}/encrypted`)).data.items as { id: string }[];
    let found = 0;
    for (const { id } of ids) {
      const json = (await call("GET", `/api/photos/${lib}/encrypted/${id}/json`)).bytes;
      const d = JSON.parse(new TextDecoder().decode(await decryptBytes(pair.identity, json)));
      if (!d.record) continue; // the one stored by the browser above has only its id
      if (d.record.albums.includes(`#${albumId}`)) found++;
      expect(d.record.albums).not.toContain("Summer trip");
    }
    expect(found).toBe(1);
  });

  it("looks at encrypted photos while the server holds the key: tags and search vectors, encrypted", async () => {
    expect((await call("POST", `/api/photos/${lib}/encrypted-look`)).status).toBe(423);
    await call("POST", "/api/keys/session", { identity: pair.identity });
    expect((await call("POST", `/api/photos/${lib}/encrypted-look`)).data.started).toBe(true);
    const listed = (await call("GET", `/api/photos/${lib}/encrypted`)).data.items as {
      id: string;
    }[];
    const details = async (id: string) =>
      JSON.parse(
        new TextDecoder().decode(
          await decryptBytes(
            pair.identity,
            (await call("GET", `/api/photos/${lib}/encrypted/${id}/json`)).bytes,
          ),
        ),
      );
    let looked:
      | { record: { tags: string[] }; look?: { model: string; vector: string } }
      | undefined;
    for (let i = 0; i < 100 && !looked?.look; i++) {
      for (const { id } of listed) {
        const d = await details(id);
        if (d.look) looked = d;
      }
      if (!looked?.look) await new Promise((r) => setTimeout(r, 50));
    }
    expect(looked?.record.tags).toContain("people");
    expect(looked?.look?.model).toBe("fake");
    expect(Buffer.from(looked?.look?.vector ?? "", "base64")[0]).toBe(127);
    // Searching sends the words' vector for the browser to compare.
    const search = await call("GET", `/api/photos/${lib}/search?q=people`);
    expect((search.data.query as { model: string }).model).toBe("fake");
    await call("DELETE", "/api/keys/session");
  });

  it("opens a library's encrypted photos without the app, under the names they came with", async () => {
    const { openSealedTree } = await import("../src/seal-open.ts");
    const out = join(work, "opened");
    const summary = await openSealedTree(join(root, "encrypted"), out, pair.identity);
    const names = await readdir(out);
    expect(names).toContain("beach.jpg");
    expect(names).toContain("lake.jpg");
    expect(names.some((n) => n.endsWith(".age"))).toBe(false);
    expect(summary.decrypted).toBe(names.length);
  });

  it("keeps the browser's index, album names, and deletes an encrypted photo", async () => {
    expect((await call("GET", `/api/photos/${lib}/encrypted-index`)).status).toBe(404);
    const index = await encryptBytes([pair.recipient], "[]");
    expect(
      (await call("PUT", `/api/photos/${lib}/encrypted-index`, { index: b64(index) })).status,
    ).toBe(200);
    expect((await call("GET", `/api/photos/${lib}/encrypted-index`)).bytes).toEqual(index);
    expect(
      (await call("PUT", `/api/photos/${lib}/encrypted-index`, { index: b64(new Uint8Array(30)) }))
        .status,
    ).toBe(400);

    const items = (await call("GET", `/api/photos/${lib}/encrypted`)).data.items as {
      id: string;
    }[];
    const gone = items[0]?.id as string;
    expect(
      (
        await call(
          "DELETE",
          `/api/photos/${lib}/item?path=${encodeURIComponent(`encrypted/${gone}`)}`,
        )
      ).status,
    ).toBe(200);
    expect((await call("GET", `/api/photos/${lib}/encrypted`)).data.items).toHaveLength(
      items.length - 1,
    );
    expect((await call("GET", `/api/photos/${lib}/encrypted/${gone}/json`)).status).toBe(404);
    expect((await call("GET", `/api/photos/${lib}/encrypted/nope/json`)).status).toBe(404);
  });
});
