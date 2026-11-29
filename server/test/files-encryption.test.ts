// Encryption in Files against the real server: a folder's rule, uploads encrypted in the browser
// (the server only ever sees the encrypted file and the sealed name), plain uploads and WebDAV
// encrypted on arrival, renaming, moving, the bin, and deleting for good. See spec/encryption.md.

import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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
import { writeEntryKey } from "@allod/seal/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serve } from "../src/serve.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-files-enc-"));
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

class Browser {
  cookie = "";
  async raw(
    method: string,
    path: string,
    init: { body?: string | Uint8Array; headers?: Record<string, string> } = {},
  ) {
    return fetch(base + path, {
      method,
      headers: {
        ...(method !== "GET" ? { "x-allod": "1" } : {}),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: init.body }),
    });
  }
  async call(method: string, path: string, body?: unknown) {
    const res = await this.raw(method, path, {
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0] ?? "";
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  }
  /** Uploads bytes as the web app does: announce, send, put into the folder. */
  async upload(place: number, into: string, name: string, bytes: Uint8Array, extra = {}) {
    const made = await this.call("POST", "/api/uploads", { name, size: bytes.length });
    const id = (made.data.upload as { id: string }).id;
    const sent = await this.raw("PUT", `/api/uploads/${id}`, {
      body: bytes,
      headers: { "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}` },
    });
    expect(sent.status).toBe(200);
    return this.call("POST", `/api/files/${place}/upload`, {
      path: into,
      uploads: [id],
      ...extra,
    }).then((r) => ({ ...r, uploadId: id }));
  }
}

const admin = new Browser();
const anna = new Browser();
let place = 0;
let pair: Awaited<ReturnType<typeof keyPairFromWords>>;
let files = "";
const enc = new TextEncoder();
const dec = new TextDecoder();

interface Listed {
  entries: { name: string; path: string; dir: boolean; encrypted?: NameLine }[];
  encryption: { rule: string | null; recipients: string[]; available: boolean };
  crumbs: (NameLine | null)[];
}
const list = async (path = "") =>
  (await anna.call("GET", `/api/files/${place}/list?path=${encodeURIComponent(path)}`))
    .data as unknown as Listed;

/** Opens a names line as the browser does: the entry key from the server, then the line. */
async function nameOf(line: NameLine): Promise<string> {
  const res = await anna.raw("GET", `/api/files/${place}/key/${line.k}`);
  expect(res.status).toBe(200);
  const key = await openEntryKey(pair.identity, new Uint8Array(await res.arrayBuffer()));
  return openName(key, line).name;
}

describe("encryption in Files", () => {
  it("sets up anna with keys", async () => {
    const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
    await admin.call("POST", "/api/setup", {
      code,
      username: "root",
      password: "long enough",
      displayName: "Root",
    });
    await admin.call("POST", "/api/admin/users", {
      username: "anna",
      password: "anna password",
      displayName: "Anna",
    });
    await anna.call("POST", "/api/login", { username: "anna", password: "anna password" });
    const places = (await anna.call("GET", "/api/files")).data.places as {
      id: number;
      name: string;
    }[];
    place = places.find((p) => p.name === "My files")?.id as number;
    files = join(work, "data", "users", "anna", "files");
    // A rule needs keys first.
    await anna.call("POST", `/api/files/${place}/folder`, { path: "", name: "Private" });
    const early = await anna.call("POST", `/api/files/${place}/encryption`, {
      path: "Private",
      on: true,
    });
    expect(early.status).toBe(409);
    expect(String(early.data.error)).toMatch(/set up encryption/);
    pair = await keyPairFromWords(newRecoveryWords());
    const locked = await lockIdentity(pair.identity, "a long passphrase", { workFactor: 10 });
    expect(
      (
        await anna.call("PUT", "/api/keys", {
          recipient: pair.recipient,
          identity: Buffer.from(locked).toString("base64"),
        })
      ).status,
    ).toBe(200);
  });

  it("turns a folder's rule on: the place is encrypted for its owner", async () => {
    expect((await list("Private")).encryption).toEqual({
      rule: null,
      recipients: [],
      available: true,
    });
    const on = await anna.call("POST", `/api/files/${place}/encryption`, {
      path: "Private",
      on: true,
    });
    expect(on.status).toBe(200);
    expect(on.data.encryption).toEqual({
      rule: "Private",
      recipients: [pair.recipient],
      available: true,
    });
    expect(await readFile(join(files, ".allod-keys", "recipients.txt"), "utf8")).toContain(
      pair.recipient,
    );
    // Hidden: neither the rule nor the keys show in Files.
    expect((await list()).entries.map((e) => e.name)).toEqual(["Private"]);
    expect((await list("Private")).entries).toEqual([]);
  });

  let photoId = "";
  let entry: Awaited<ReturnType<typeof newEntryKey>>;

  it("takes an upload encrypted in the browser: only the encrypted file and the sealed name", async () => {
    entry = await newEntryKey([pair.recipient]);
    // The browser's entry key, stored as the place's (only recipients can open it).
    await writeEntryKey(files, entry);
    photoId = newId();
    const plain = enc.encode("a very private picture");
    const sealed = await encryptBytes([pair.recipient], plain);
    const line = sealName(entry, photoId, {
      name: "Beach.jpg",
      type: "image/jpeg",
      size: plain.length,
      modified: "2024-05-01T10:00:00.000Z",
    });
    // A names line that doesn't fit the upload (another name) is refused.
    const bad = await anna.call("POST", "/api/uploads", { name: "other.age", size: sealed.length });
    const badId = (bad.data.upload as { id: string }).id;
    await anna.raw("PUT", `/api/uploads/${badId}`, {
      body: sealed,
      headers: { "content-range": `bytes 0-${sealed.length - 1}/${sealed.length}` },
    });
    const refused = await anna.call("POST", `/api/files/${place}/upload`, {
      path: "Private",
      uploads: [badId],
      encrypted: { [badId]: line },
    });
    expect(refused.status).toBe(400);
    await anna.call("DELETE", `/api/uploads/${badId}`);

    const made = await anna.call("POST", "/api/uploads", {
      name: `${photoId}.age`,
      size: sealed.length,
    });
    const uploadId = (made.data.upload as { id: string }).id;
    await anna.raw("PUT", `/api/uploads/${uploadId}`, {
      body: sealed,
      headers: { "content-range": `bytes 0-${sealed.length - 1}/${sealed.length}` },
    });
    const put = await anna.call("POST", `/api/files/${place}/upload`, {
      path: "Private",
      uploads: [uploadId],
      encrypted: { [uploadId]: line },
    });
    expect(put.status).toBe(200);
    expect(put.data.paths).toEqual([`Private/${photoId}.age`]);
    const onDisk = await readFile(join(files, "Private", `${photoId}.age`));
    expect(new Uint8Array(onDisk)).toEqual(sealed);
    // No plain name or content anywhere in the folder.
    for (const name of await readdir(join(files, "Private"))) {
      const text = (await stat(join(files, "Private", name))).isFile()
        ? await readFile(join(files, "Private", name), "latin1")
        : "";
      expect(text).not.toContain("Beach");
      expect(text).not.toContain("very private");
    }
    const listed = (await list("Private")).entries;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ name: `${photoId}.age`, dir: false });
    expect(await nameOf(listed[0]?.encrypted as NameLine)).toBe("Beach.jpg");
    // The file comes back as it is (encrypted), for the browser to open; no preview is made.
    const got = await anna.raw("GET", `/api/files/${place}/file?path=Private/${photoId}.age`);
    expect(await decryptBytes(pair.identity, new Uint8Array(await got.arrayBuffer()))).toEqual(
      plain,
    );
    expect(
      (await anna.raw("GET", `/api/files/${place}/thumb?path=Private/${photoId}.age`)).status,
    ).toBe(404);
  });

  it("encrypts a plain upload into the folder on arrival", async () => {
    const up = await anna.upload(place, "Private", "notes.txt", enc.encode("plain notes"));
    expect(up.status).toBe(200);
    const path = String((up.data.paths as string[])[0]);
    expect(path).toMatch(/^Private\/[a-z2-7]{26}\.age$/);
    const bytes = new Uint8Array(await readFile(join(files, path)));
    expect(dec.decode(await decryptBytes(pair.identity, bytes))).toBe("plain notes");
    const e = (await list("Private")).entries.find((x) => x.path === path);
    expect(await nameOf(e?.encrypted as NameLine)).toBe("notes.txt");
    // Outside the folder, uploads stay plain.
    const outside = await anna.upload(place, "", "open.txt", enc.encode("open"));
    expect(outside.data.paths).toEqual(["open.txt"]);
  });

  it("decrypts on the server only while the session holds the key, never on disk", async () => {
    const e = (await list("Private")).entries.find(
      (x) => x.encrypted && x.path.endsWith(".age") && x.path !== `Private/${photoId}.age`,
    ) as { path: string };
    const url = `/api/files/${place}/file?decrypt=1&path=${encodeURIComponent(e.path)}`;
    expect((await anna.raw("GET", url)).status).toBe(423);
    expect((await anna.call("POST", "/api/keys/session", { identity: pair.identity })).status).toBe(
      200,
    );
    const whole = await anna.raw("GET", url);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-disposition")).toContain("notes.txt");
    expect(await whole.text()).toBe("plain notes");
    const part = await anna.raw("GET", url, { headers: { range: "bytes=6-" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 6-10/11");
    expect(await part.text()).toBe("notes");
    // A text file is a document: shown as a page, made in memory.
    const doc = await anna.raw("GET", `/api/files/${place}/doc?path=${encodeURIComponent(e.path)}`);
    expect(doc.status).toBe(200);
    expect(await doc.text()).toContain("plain notes");
    // A picture's thumbnail.
    const thumb = await anna.raw(
      "GET",
      `/api/files/${place}/thumb?decrypt=1&size=s&path=Private/${photoId}.age`,
    );
    expect(thumb.status).toBe(404); // "a very private picture" isn't a picture
    // Locked again: nothing more.
    await anna.call("DELETE", "/api/keys/session");
    expect((await anna.raw("GET", url)).status).toBe(423);
    const lockedDoc = await anna.raw(
      "GET",
      `/api/files/${place}/doc?path=${encodeURIComponent(e.path)}`,
    );
    expect(await lockedDoc.text()).toContain("Unlock again");
  });

  it("zips chosen files and folders, encrypted ones decrypted while the server holds the key", async () => {
    await anna.call("POST", "/api/keys/session", { identity: pair.identity });
    const offer = await anna.call("POST", `/api/files/${place}/zip`, {
      paths: ["open.txt", "Private"],
    });
    expect(offer.status).toBe(200);
    const res = await anna.raw("GET", String(offer.data.url));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("Files.zip");
    const dir = await mkdtemp(join(tmpdir(), "allod-zip-"));
    const zip = join(dir, "x.zip");
    await writeFile(zip, new Uint8Array(await res.arrayBuffer()));
    const read = execFileSync(
      "python3",
      [
        "-c",
        "import sys,zipfile,json;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print(json.dumps({i.filename:z.read(i).decode('latin1') for i in z.infolist()}))",
        zip,
      ],
      { encoding: "utf8" },
    );
    const files = JSON.parse(read) as Record<string, string>;
    expect(files["open.txt"]).toBe("open");
    expect(files["Private/notes.txt"]).toBe("plain notes");
    expect(files["Private/Beach.jpg"]).toBe("a very private picture");
    await rm(dir, { recursive: true, force: true });
    // Once only, and only for whoever asked.
    expect((await anna.raw("GET", String(offer.data.url))).status).toBe(404);
    await anna.call("DELETE", "/api/keys/session");
  });

  let folderId = "";

  it("makes encrypted folders, renames and moves encrypted items with their names", async () => {
    folderId = newId();
    const folderLine = sealName(
      entry,
      folderId,
      { name: "Holidays", type: "", size: 0, modified: new Date().toISOString() },
      true,
    );
    const made = await anna.call("POST", `/api/files/${place}/folder`, {
      path: "Private",
      name: "ignored",
      encrypted: folderLine,
    });
    expect(made.data.path).toBe(`Private/${folderId}`);
    const there = await list("Private");
    const folder = there.entries.find((e) => e.dir);
    expect(await nameOf(folder?.encrypted as NameLine)).toBe("Holidays");

    // Rename: a new line from the browser.
    const renamed = sealName(entry, photoId, {
      name: "Beach at dawn.jpg",
      type: "image/jpeg",
      size: 22,
      modified: new Date().toISOString(),
    });
    expect(
      (await anna.call("POST", `/api/files/${place}/names`, { path: "Private", lines: [renamed] }))
        .status,
    ).toBe(200);
    const after = (await list("Private")).entries.find((e) => e.path.endsWith(`${photoId}.age`));
    expect(await nameOf(after?.encrypted as NameLine)).toBe("Beach at dawn.jpg");
    // A rename for something that isn't there is refused.
    const ghost = sealName(entry, newId(), { name: "x", type: "", size: 0, modified: "" });
    expect(
      (await anna.call("POST", `/api/files/${place}/names`, { path: "Private", lines: [ghost] }))
        .status,
    ).toBe(404);
    // Renaming by its name on disk is refused: the name is in the line.
    expect(
      (
        await anna.call("POST", `/api/files/${place}/move`, {
          path: `Private/${photoId}.age`,
          name: "Beach.jpg",
        })
      ).status,
    ).toBe(400);

    // Move into the encrypted folder: its line goes along.
    const moved = await anna.call("POST", `/api/files/${place}/move`, {
      path: `Private/${photoId}.age`,
      to: `Private/${folderId}`,
      name: `${photoId}.age`,
    });
    expect(moved.data.path).toBe(`Private/${folderId}/${photoId}.age`);
    const inside = await list(`Private/${folderId}`);
    expect(await nameOf(inside.entries[0]?.encrypted as NameLine)).toBe("Beach at dawn.jpg");
    expect(inside.encryption.rule).toBe("Private");
    // The breadcrumbs carry the encrypted folder's name line.
    expect(inside.crumbs[0]).toBeNull();
    expect(await nameOf(inside.crumbs[1] as NameLine)).toBe("Holidays");
    expect((await list("Private")).entries.some((e) => e.path.endsWith(`${photoId}.age`))).toBe(
      false,
    );
  });

  it("keeps an encrypted item encrypted in the bin, and restores it with its name", async () => {
    const path = `Private/${folderId}/${photoId}.age`;
    const deleted = await anna.call(
      "DELETE",
      `/api/files/${place}/item?path=${encodeURIComponent(path)}`,
    );
    expect(deleted.status).toBe(200);
    const item = deleted.data.item as { id: string; name: string; encrypted?: NameLine };
    expect(item.name).toBe(`${photoId}.age`);
    expect(await nameOf(item.encrypted as NameLine)).toBe("Beach at dawn.jpg");
    const json = await readFile(join(files, ".allod-bin", item.id, "item.json"), "utf8");
    expect(json).not.toContain("Beach");
    expect((await list(`Private/${folderId}`)).entries).toEqual([]);
    const bin = (await anna.call("GET", `/api/files/${place}/bin`)).data.items as {
      encrypted?: NameLine;
    }[];
    expect(bin[0]?.encrypted?.id).toBe(photoId);
    const back = await anna.call("POST", `/api/files/${place}/bin/${item.id}/restore`);
    expect(back.data.path).toBe(path);
    const again = await list(`Private/${folderId}`);
    expect(await nameOf(again.entries[0]?.encrypted as NameLine)).toBe("Beach at dawn.jpg");
  });

  it("deletes for good when asked (after encrypting or decrypting elsewhere)", async () => {
    const path = `Private/${folderId}/${photoId}.age`;
    expect(
      (
        await anna.call(
          "DELETE",
          `/api/files/${place}/item?forever=1&path=${encodeURIComponent(path)}`,
        )
      ).status,
    ).toBe(200);
    expect((await list(`Private/${folderId}`)).entries).toEqual([]);
    // Not into the bin: it would keep the copy that was meant to go.
    expect((await anna.call("GET", `/api/files/${place}/bin`)).data.items).toHaveLength(0);
    const names = await readFile(
      join(files, "Private", folderId, ".allod-names.jsonl"),
      "utf8",
    ).catch(() => "");
    expect(names).not.toContain(photoId);
  });

  it("encrypts WebDAV uploads into the folder on arrival, and answers a check right after", async () => {
    const made = await anna.call("POST", "/api/me/app-passwords", { name: "Phone" });
    const password = String(made.data.password);
    const auth = `Basic ${Buffer.from(`anna:${password}`).toString("base64")}`;
    const dav = (method: string, path: string, body?: string, headers = {}) =>
      fetch(`${base}/dav/My%20files/${path}`, {
        method,
        headers: { authorization: auth, ...headers },
        ...(body === undefined ? {} : { body }),
      });
    expect((await dav("MKCOL", "Private/Camera")).status).toBe(201);
    const put = await dav("PUT", "Private/Camera/IMG_1.jpg", "camera bytes");
    expect(put.status).toBe(201);
    const disk = await readdir(join(files, "Private", "Camera"));
    expect(disk.filter((n) => n.endsWith(".age"))).toHaveLength(1);
    expect(disk).not.toContain("IMG_1.jpg");
    const file = disk.find((n) => n.endsWith(".age")) as string;
    const bytes = new Uint8Array(await readFile(join(files, "Private", "Camera", file)));
    expect(dec.decode(await decryptBytes(pair.identity, bytes))).toBe("camera bytes");
    // The app checks what it sent: there, with its size.
    const head = await dav("HEAD", "Private/Camera/IMG_1.jpg");
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("12");
    const prop = await dav("PROPFIND", "Private/Camera/IMG_1.jpg", undefined, { depth: "0" });
    expect(prop.status).toBe(207);
    expect(await prop.text()).toContain("<D:getcontentlength>12</D:getcontentlength>");
    // Listing the folder, it sees the names it sent, not the encrypted files they became; and
    // that stays so (no hour after which it would upload them again).
    const list = await (await dav("PROPFIND", "Private/Camera/", undefined, { depth: "1" })).text();
    expect(list).toContain("IMG_1.jpg");
    expect(list).not.toContain(".age");
    expect((await dav("GET", "Private/Camera/IMG_1.jpg")).status).toBe(403);
    // Sent again (changed): it takes the old one's place.
    expect((await dav("PUT", "Private/Camera/IMG_1.jpg", "camera bytes")).status).toBe(201);
    expect(
      (await readdir(join(files, "Private", "Camera"))).filter((n) => n.endsWith(".age")),
    ).toHaveLength(1);
    // Deleted by its name, by an app that mirrors.
    await dav("PUT", "Private/Camera/IMG_2.jpg", "second");
    expect((await dav("DELETE", "Private/Camera/IMG_2.jpg")).status).toBe(204);
    expect((await dav("HEAD", "Private/Camera/IMG_2.jpg")).status).toBe(404);
    expect(
      (await readdir(join(files, "Private", "Camera"))).filter((n) => n.endsWith(".age")),
    ).toHaveLength(1);
    // The names are not in the data folder, and not plain in the config folder either.
    const config = await readFile(join(work, "config", "arrivals.sqlite"));
    expect(config.includes(Buffer.from("IMG_1"))).toBe(false);
    // Outside the rule, WebDAV writes as it did.
    expect((await dav("PUT", "plain.txt", "plain")).status).toBe(201);
    expect(await readFile(join(files, "plain.txt"), "utf8")).toBe("plain");
  });

  it("opens the folder without the app: a plain copy with the names", async () => {
    const { openSealedTree } = await import("../src/seal-open.ts");
    const out = join(work, "opened");
    const summary = await openSealedTree(files, out, pair.identity);
    expect(summary.failed).toEqual([]);
    expect(summary.decrypted).toBeGreaterThanOrEqual(2);
    expect(await readFile(join(out, "Private", "notes.txt"), "utf8")).toBe("plain notes");
    expect(await readFile(join(out, "Private", "Camera", "IMG_1.jpg"), "utf8")).toBe(
      "camera bytes",
    );
    expect(await readFile(join(out, "open.txt"), "utf8")).toBe("open");
    // Hidden files (keys, names, the bin) stay behind.
    expect((await readdir(out)).filter((n) => n.startsWith("."))).toEqual([]);
    // Another key opens nothing, and says so.
    const stranger = await keyPairFromWords(newRecoveryWords());
    const other = await openSealedTree(files, join(work, "opened-2"), stranger.identity);
    expect(other.decrypted).toBe(0);
    expect(other.failed.length).toBeGreaterThan(0);
  });

  it("shares what is encrypted with another person, and takes it back", async () => {
    // Ben may see Anna's folder, and has keys of his own.
    await admin.call("POST", "/api/admin/users", {
      username: "ben",
      password: "ben password",
      displayName: "Ben",
    });
    const users = (await admin.call("GET", "/api/admin/users")).data.users as {
      id: number;
      username: string;
    }[];
    const benId = users.find((u) => u.username === "ben")?.id;
    await admin.call("PUT", `/api/admin/libraries/${place}/members`, {
      userId: benId,
      role: "read",
    });
    const ben = new Browser();
    await ben.call("POST", "/api/login", { username: "ben", password: "ben password" });
    const benKeys = await keyPairFromWords(newRecoveryWords());
    const locked = await lockIdentity(benKeys.identity, "ben passphrase!", { workFactor: 10 });
    await ben.call("PUT", "/api/keys", {
      recipient: benKeys.recipient,
      identity: Buffer.from(locked).toString("base64"),
    });

    const before = (await anna.call("GET", `/api/sharing/${place}`)).data;
    expect(before.canChange).toBe(true);
    expect(before.people).toContainEqual(
      expect.objectContaining({ username: "ben", hasKeys: true, included: false }),
    );
    expect((await ben.call("POST", `/api/sharing/${place}`, { usernames: ["ben"] })).status).toBe(
      403,
    );
    // Needs the key on the server: everything is encrypted again.
    expect((await anna.call("POST", `/api/sharing/${place}`, { usernames: ["ben"] })).status).toBe(
      423,
    );
    await anna.call("POST", "/api/keys/session", { identity: pair.identity });
    expect((await anna.call("POST", `/api/sharing/${place}`, { usernames: ["ben"] })).status).toBe(
      200,
    );
    const settled = async () => {
      for (let i = 0; i < 200; i++) {
        const s = (await anna.call("GET", `/api/sharing/${place}`)).data;
        if (!s.busy) return s;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("still busy");
    };
    const after = await settled();
    expect(after.people).toContainEqual(
      expect.objectContaining({ username: "ben", included: true }),
    );
    // Ben opens a file and its name, with his own key.
    const e = (await list("Private")).entries.find((x) => x.encrypted && !x.dir) as {
      path: string;
      encrypted: NameLine;
    };
    const raw = await ben.raw("GET", `/api/files/${place}/file?path=${encodeURIComponent(e.path)}`);
    const plain = await decryptBytes(benKeys.identity, new Uint8Array(await raw.arrayBuffer()));
    expect(plain.length).toBeGreaterThan(0);
    const keyFile = await ben.raw("GET", `/api/files/${place}/key/${e.encrypted.k}`);
    const key = await openEntryKey(benKeys.identity, new Uint8Array(await keyFile.arrayBuffer()));
    expect(openName(key, e.encrypted).name.length).toBeGreaterThan(0);
    // Taken out again: what is there is encrypted without him.
    await anna.call("POST", `/api/sharing/${place}`, { usernames: [] });
    await settled();
    const again = await ben.raw(
      "GET",
      `/api/files/${place}/file?path=${encodeURIComponent(e.path)}`,
    );
    await expect(
      decryptBytes(benKeys.identity, new Uint8Array(await again.arrayBuffer())),
    ).rejects.toThrow();
    await anna.call("DELETE", "/api/keys/session");
  });

  it("turns the rule off: what is encrypted stays so, what comes now stays plain", async () => {
    const off = await anna.call("POST", `/api/files/${place}/encryption`, {
      path: "Private",
      on: false,
    });
    expect((off.data.encryption as { rule: string | null }).rule).toBeNull();
    const up = await anna.upload(place, "Private", "later.txt", enc.encode("later"));
    expect(up.data.paths).toEqual(["Private/later.txt"]);
    expect((await list("Private")).entries.filter((e) => e.encrypted).length).toBeGreaterThan(0);
  });
});
