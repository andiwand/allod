// Encryption keys on the server: stored in the user's folder, never readable by the server;
// "Decrypt on the server" holds the identity in memory, bound to the session.

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyPairFromWords, lockIdentity, newRecoveryWords, unlockIdentity } from "@allod/seal";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Keys, SESSION_IDLE_MS, sessionIdOf } from "../src/keys.ts";
import { serve } from "../src/serve.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-keys-"));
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
  get session(): string {
    return sessionIdOf(decodeURIComponent(this.cookie.split("=")[1] ?? ""));
  }
}

const admin = new Browser();
const anna = new Browser();
const annaPhone = new Browser();
const bob = new Browser();
const words = newRecoveryWords();
let pair: Awaited<ReturnType<typeof keyPairFromWords>>;
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

describe("keys", () => {
  it("sets up accounts", async () => {
    const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
    await admin.call("POST", "/api/setup", {
      code,
      username: "root",
      password: "long enough",
      displayName: "Root",
    });
    for (const name of ["anna", "bob"]) {
      await admin.call("POST", "/api/admin/users", {
        username: name,
        password: `${name} password`,
        displayName: name,
      });
    }
    for (const [b, name] of [
      [anna, "anna"],
      [annaPhone, "anna"],
      [bob, "bob"],
    ] as const) {
      expect(
        (await b.call("POST", "/api/login", { username: name, password: `${name} password` }))
          .status,
      ).toBe(200);
    }
    pair = await keyPairFromWords(words);
  });

  it("is empty before set-up, and needs a sign-in", async () => {
    expect((await anna.call("GET", "/api/keys")).data).toEqual({ serverSession: false });
    expect((await new Browser().call("GET", "/api/keys")).status).toBe(401);
  });

  it("stores the public key and the locked identity in the user's hidden folder", async () => {
    const locked = await lockIdentity(pair.identity, "a long passphrase", { workFactor: 10 });
    const put = await anna.call("PUT", "/api/keys", {
      recipient: pair.recipient,
      identity: b64(locked),
    });
    expect(put.status).toBe(200);
    const dir = join(work, "data", "users", "anna", ".allod-keys");
    expect((await readdir(dir)).sort()).toEqual(["identity.age", "recipient.txt"]);
    expect(await readFile(join(dir, "recipient.txt"), "utf8")).toBe(`${pair.recipient}\n`);
    expect(new Uint8Array(await readFile(join(dir, "identity.age")))).toEqual(locked);
    // Nothing the server stores holds the identity in plain.
    for (const name of await readdir(dir))
      expect(await readFile(join(dir, name), "utf8")).not.toContain(pair.identity);

    const got = await anna.call("GET", "/api/keys");
    expect(got.data).toMatchObject({
      recipient: pair.recipient,
      identity: b64(locked),
      serverSession: false,
    });
    expect(typeof got.data.createdAt).toBe("string");
    const back = await unlockIdentity(
      Buffer.from(String(got.data.identity), "base64"),
      "a long passphrase",
    );
    expect(back).toBe(pair.identity);
    // Bob has none, and can't see Anna's.
    expect((await bob.call("GET", "/api/keys")).data).toEqual({ serverSession: false });
  });

  it("takes a new passphrase, but never another public key or a plain identity", async () => {
    const relocked = await lockIdentity(pair.identity, "another passphrase", { workFactor: 10 });
    expect(
      (await anna.call("PUT", "/api/keys", { recipient: pair.recipient, identity: b64(relocked) }))
        .status,
    ).toBe(200);
    const other = await keyPairFromWords(newRecoveryWords());
    const swap = await anna.call("PUT", "/api/keys", {
      recipient: other.recipient,
      identity: b64(await lockIdentity(other.identity, "x long passphrase", { workFactor: 10 })),
    });
    expect(swap.status).toBe(409);
    const plain = await bob.call("PUT", "/api/keys", {
      recipient: other.recipient,
      identity: b64(new TextEncoder().encode(other.identity)),
    });
    expect(plain.status).toBe(400);
    expect(plain.data.error).toMatch(/encrypted with a passphrase/);
    const notKey = await bob.call("PUT", "/api/keys", { recipient: "hello", identity: "AAAA" });
    expect(notKey.status).toBe(400);
    expect(existsSync(join(work, "data", "users", "bob", ".allod-keys"))).toBe(false);
  });

  it("decrypts on the server for one session only, with the account's own key", async () => {
    const stranger = await keyPairFromWords(newRecoveryWords());
    const wrong = await anna.call("POST", "/api/keys/session", { identity: stranger.identity });
    expect(wrong.status).toBe(403);
    expect((await anna.call("POST", "/api/keys/session", { identity: "nonsense" })).status).toBe(
      400,
    );
    expect((await bob.call("POST", "/api/keys/session", { identity: pair.identity })).status).toBe(
      409,
    );

    const ok = await anna.call("POST", "/api/keys/session", { identity: pair.identity });
    expect(ok.status).toBe(200);
    expect((await anna.call("GET", "/api/keys")).data.serverSession).toBe(true);
    expect((await annaPhone.call("GET", "/api/keys")).data.serverSession).toBe(false);

    const keys = server.context.keys;
    const user = server.context.state.userByName("anna");
    const bobUser = server.context.state.userByName("bob");
    if (!user || !bobUser) throw new Error("no users");
    expect(keys.sessionIdentity(user, anna.session)).toBe(pair.identity);
    expect(keys.sessionIdentity(user, annaPhone.session)).toBeUndefined();
    expect(keys.sessionIdentity(bobUser, anna.session)).toBeUndefined();
    expect(await keys.recipientOf(user)).toBe(pair.recipient);

    // "Lock" forgets it.
    expect((await anna.call("DELETE", "/api/keys/session")).status).toBe(200);
    expect(keys.sessionIdentity(user, anna.session)).toBeUndefined();

    // Sign-out forgets it.
    await anna.call("POST", "/api/keys/session", { identity: pair.identity });
    const session = anna.session;
    expect(keys.sessionIdentity(user, session)).toBe(pair.identity);
    await anna.call("POST", "/api/logout");
    expect(keys.sessionIdentity(user, session)).toBeUndefined();

    // Nothing of it went into the log.
    expect(logs.join("\n")).not.toContain(pair.identity);
  });

  it("forgets identities 30 minutes after their last use", async () => {
    let now = 0;
    const keys = new Keys(join(work, "data"), { now: () => now });
    const user = server.context.state.userByName("anna");
    if (!user) throw new Error("no user");
    await keys.openSession(user, "s1", pair.identity);
    now += SESSION_IDLE_MS - 1000;
    expect(keys.sessionIdentity(user, "s1")).toBe(pair.identity);
    now += SESSION_IDLE_MS - 1000;
    expect(keys.hasSession(user, "s1")).toBe(true);
    now += 2000;
    expect(keys.hasSession(user, "s1")).toBe(false);
    expect(keys.sessionIdentity(user, "s1")).toBeUndefined();
    await keys.openSession(user, "s2", pair.identity);
    keys.forgetUser(user.id);
    expect(keys.sessionIdentity(user, "s2")).toBeUndefined();
    keys.close();
  });

  it("keeps .allod-keys out of Files and WebDAV", async () => {
    // A place with encrypted items has its own .allod-keys (recipients, entry keys).
    const files = join(work, "data", "users", "bob", "files");
    await mkdir(join(files, ".allod-keys"), { recursive: true });
    await writeFile(join(files, ".allod-keys", "recipients.txt"), "# bob\nage1pq1…\n");
    await writeFile(join(files, "visible.txt"), "hi");
    const places = (await bob.call("GET", "/api/files")).data.places as {
      id: number;
      name: string;
    }[];
    const id = places.find((p) => p.name === "My files")?.id;
    const list = await bob.call("GET", `/api/files/${id}/list?path=`);
    const names = (list.data.entries as { name: string }[]).map((e) => e.name);
    expect(names).toContain("visible.txt");
    expect(names).not.toContain(".allod-keys");
    const res = await fetch(`${base}/api/files/${id}/file?path=.allod-keys/recipients.txt`, {
      headers: { cookie: bob.cookie },
    });
    expect(res.status).toBe(404);

    const created = await bob.call("POST", "/api/me/app-passwords", { name: "backup" });
    const auth = `Basic ${Buffer.from(`bob:${created.data.password}`).toString("base64")}`;
    const propfind = await fetch(`${base}/dav/My%20files/`, {
      method: "PROPFIND",
      headers: { authorization: auth, depth: "1" },
    });
    const xml = await propfind.text();
    expect(xml).toContain("visible.txt");
    expect(xml).not.toContain("allod-keys");
    const get = await fetch(`${base}/dav/My%20files/.allod-keys/recipients.txt`, {
      headers: { authorization: auth },
    });
    expect(get.status).toBe(404);
    // The user's own keys are outside every place.
    const root = await fetch(`${base}/dav/`, {
      method: "PROPFIND",
      headers: { authorization: auth, depth: "1" },
    });
    expect(await root.text()).not.toContain("allod-keys");
  });
});
