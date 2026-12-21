// WebDAV against the real server: app passwords, the places, writing in them, and uploads that
// go into Photos.

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serve } from "../src/serve.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-dav-"));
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
    davQuietMs: 20,
    log: (line) => logs.push(line),
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server.close();
  await rm(work, { recursive: true, force: true });
});

/** A browser for the web app's API: keeps the session cookie. */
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
}

const admin = new Browser();
const anna = new Browser();
let password = "";
let photosId = 0;

/** A WebDAV client: Basic auth with an app password. */
async function dav(
  method: string,
  path: string,
  options: { body?: string | Uint8Array; headers?: Record<string, string>; auth?: string } = {},
) {
  const auth = options.auth ?? `anna:${password}`;
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(auth ? { authorization: `Basic ${Buffer.from(auth).toString("base64")}` } : {}),
      ...options.headers,
    },
    ...(options.body !== undefined ? { body: options.body } : {}),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

/** The hrefs in a multistatus answer, decoded. */
const hrefs = (xml: string) =>
  [...xml.matchAll(/<D:href>([^<]*)<\/D:href>/g)].map((m) => decodeURIComponent(m[1] ?? ""));

async function picture(color: string): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  return sharp({ create: { width: 64, height: 48, channels: 3, background: color } })
    .jpeg()
    .toBuffer();
}

describe("app passwords", () => {
  it("are created once, listed with their last use, and revoked at once", async () => {
    const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
    await admin.call("POST", "/api/setup", { code, username: "root", password: "long enough" });
    await admin.call("POST", "/api/admin/users", {
      username: "anna",
      password: "annas password",
      quotaBytes: 2_000_000,
    });
    await anna.call("POST", "/api/login", { username: "anna", password: "annas password" });
    const me = await anna.call("GET", "/api/me");
    photosId = (me.data.libraries as { id: number; app: string }[]).find((l) => l.app === "photos")
      ?.id as number;

    // Only with a session and the X-Allod header, like the rest of the API.
    expect((await new Browser().call("GET", "/api/me/app-passwords")).status).toBe(401);
    const noHeader = await fetch(`${base}/api/me/app-passwords`, {
      method: "POST",
      headers: { cookie: anna.cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "x" }),
    });
    expect(noHeader.status).toBe(403);
    expect((await anna.call("POST", "/api/me/app-passwords", { name: " " })).status).toBe(400);

    const created = await anna.call("POST", "/api/me/app-passwords", { name: "iPhone backup" });
    expect(created.status).toBe(200);
    password = created.data.password as string;
    expect(password).toMatch(/^[a-z2-7]{4}(-[a-z2-7]{1,4}){12}$/);
    expect(created.data.username).toBe("anna");
    const other = await anna.call("POST", "/api/me/app-passwords", { name: "Laptop" });
    const otherPassword = other.data.password as string;

    const listed = (await anna.call("GET", "/api/me/app-passwords")).data.passwords as {
      id: number;
      name: string;
      lastUsedAt: string | null;
    }[];
    expect(listed.map((p) => p.name)).toEqual(["iPhone backup", "Laptop"]);
    expect(listed[0]?.lastUsedAt).toBeNull();
    expect(JSON.stringify(listed)).not.toContain(password);

    // Groups and case don't matter when it is typed.
    const typed = password.replaceAll("-", "").toUpperCase();
    expect((await dav("PROPFIND", "/dav/", { auth: `Anna:${typed}` })).status).toBe(207);
    const used = (await anna.call("GET", "/api/me/app-passwords")).data.passwords as {
      lastUsedAt: string | null;
    }[];
    expect(used[0]?.lastUsedAt).toBeTruthy();

    expect((await dav("PROPFIND", "/dav/", { auth: `anna:${otherPassword}` })).status).toBe(207);
    const id = (listed[1] as { id: number }).id;
    expect((await anna.call("DELETE", `/api/me/app-passwords/${id}`)).status).toBe(200);
    expect((await dav("PROPFIND", "/dav/", { auth: `anna:${otherPassword}` })).status).toBe(401);
    // Someone else's can't be revoked.
    expect(
      (await admin.call("DELETE", `/api/me/app-passwords/${(listed[0] as { id: number }).id}`))
        .status,
    ).toBe(404);
  });

  it("asks for Basic auth, and takes neither the account password nor the session", async () => {
    const none = await dav("PROPFIND", "/dav/", { auth: "" });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toMatch(/^Basic realm="Allod"/);
    expect((await dav("PROPFIND", "/dav/", { auth: "anna:annas password" })).status).toBe(401);
    const withCookie = await fetch(`${base}/dav/`, {
      method: "PROPFIND",
      headers: { cookie: anna.cookie, "x-allod": "1" },
    });
    expect(withCookie.status).toBe(401);
    // And the API takes no app password.
    const api = await fetch(`${base}/api/me`, {
      headers: { authorization: `Basic ${Buffer.from(`anna:${password}`).toString("base64")}` },
    });
    expect(api.status).toBe(401);
    // OPTIONS tells what the server speaks, without signing in.
    const options = await dav("OPTIONS", "/dav/", { auth: "" });
    expect(options.status).toBe(200);
    expect(options.headers.get("dav")).toBe("1, 2, 3, calendar-access, addressbook");
    expect(options.headers.get("allow")).toContain("PROPFIND");
  });
});

describe("the places", () => {
  it("lists the places and an upload collection for Photos", async () => {
    const root = await dav("PROPFIND", "/dav/", { headers: { depth: "1" } });
    expect(root.status).toBe(207);
    expect(root.headers.get("content-type")).toContain("application/xml");
    expect(hrefs(root.text)).toEqual([
      "/dav/",
      "/dav/My files/",
      "/dav/Photos/",
      "/dav/Photos upload/",
    ]);
    expect(root.text).toContain("<D:collection/>");
    const self = await dav("PROPFIND", "/dav/", { headers: { depth: "0" } });
    expect(hrefs(self.text)).toEqual(["/dav/"]);
    const infinite = await dav("PROPFIND", "/dav/", { headers: { depth: "infinity" } });
    expect(infinite.status).toBe(403);
    expect(infinite.text).toContain("propfind-finite-depth");
  });

  it("makes folders, writes, reads with ranges, copies, moves and deletes in My files", async () => {
    expect((await dav("MKCOL", "/dav/My%20files/Trips")).status).toBe(201);
    expect((await dav("MKCOL", "/dav/My%20files/Trips")).status).toBe(405);
    expect((await dav("MKCOL", "/dav/My%20files/No/Trips")).status).toBe(409);
    const name = "/dav/My%20files/Trips/caf%C3%A9%20%26%20co.txt";
    const put = await dav("PUT", name, {
      body: "hello world",
      headers: { "x-oc-mtime": "1500000000" },
    });
    expect(put.status).toBe(201);
    expect(put.headers.get("x-oc-mtime")).toBe("accepted");
    const file = join(work, "data", "users", "anna", "files", "Trips", "café & co.txt");
    expect(await readFile(file, "utf8")).toBe("hello world");
    expect((await dav("PUT", "/dav/My%20files/None/x.txt", { body: "x" })).status).toBe(409);

    const listing = await dav("PROPFIND", "/dav/My%20files/Trips/", {
      headers: { depth: "1" },
      body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/><d:getlastmodified/><d:getetag/><x:odd xmlns:x="urn:x"/></d:prop></d:propfind>',
    });
    expect(listing.status).toBe(207);
    expect(hrefs(listing.text)).toEqual([
      "/dav/My files/Trips/",
      "/dav/My files/Trips/café & co.txt",
    ]);
    expect(listing.text).toContain("%C3%A9%20%26%20co.txt");
    expect(listing.text).toContain("<D:getcontentlength>11</D:getcontentlength>");
    expect(listing.text).toContain("Fri, 14 Jul 2017 02:40:00 GMT");
    expect(listing.text).toMatch(/404 Not Found/);
    const etag = /<D:getetag>([^<]*)<\/D:getetag>/
      .exec(listing.text)?.[1]
      ?.replaceAll("&quot;", '"');

    const range = await dav("GET", name, { headers: { range: "bytes=6-10" } });
    expect(range.status).toBe(206);
    expect(range.text).toBe("world");
    expect(range.headers.get("x-content-type-options")).toBe("nosniff");
    expect(range.headers.get("content-security-policy")).toContain("sandbox");

    // Overwriting: only the version the client knows, if it says so.
    const stale = await dav("PUT", name, { body: "x", headers: { "if-match": '"nope"' } });
    expect(stale.status).toBe(412);
    expect((await dav("PUT", name, { body: "x", headers: { "if-none-match": "*" } })).status).toBe(
      412,
    );
    const replaced = await dav("PUT", name, {
      body: "hello again",
      headers: { "if-match": etag ?? "" },
    });
    expect(replaced.status).toBe(204);

    const copy = await dav("COPY", "/dav/My%20files/Trips", {
      headers: { destination: `${base}/dav/My%20files/Trips%202` },
    });
    expect(copy.status).toBe(201);
    expect(
      (
        await dav("COPY", "/dav/My%20files/Trips", {
          headers: { destination: "/dav/My%20files/Trips%202", overwrite: "F" },
        })
      ).status,
    ).toBe(412);
    const move = await dav("MOVE", name, {
      headers: { destination: "/dav/My%20files/Trips%202/moved.txt" },
    });
    expect(move.status).toBe(201);
    expect(existsSync(file)).toBe(false);
    expect((await dav("GET", "/dav/My%20files/Trips%202/moved.txt")).text).toBe("hello again");
    expect((await dav("GET", "/dav/My%20files/Trips%202/caf%C3%A9%20%26%20co.txt")).text).toBe(
      "hello again",
    );

    expect((await dav("DELETE", "/dav/My%20files/Trips%202")).status).toBe(204);
    expect((await dav("PROPFIND", "/dav/My%20files/Trips%202")).status).toBe(404);
    expect((await dav("DELETE", "/dav/My%20files")).status).toBe(403);
  });

  it("deletes into the place's bin, which it can't reach", async () => {
    expect((await dav("PUT", "/dav/My%20files/draft.txt", { body: "draft" })).status).toBe(201);
    expect((await dav("DELETE", "/dav/My%20files/draft.txt")).status).toBe(204);
    expect((await dav("GET", "/dav/My%20files/draft.txt")).status).toBe(404);
    const places = (await anna.call("GET", "/api/files")).data.places as {
      id: number;
      name: string;
    }[];
    const id = places.find((p) => p.name === "My files")?.id as number;
    const items = (await anna.call("GET", `/api/files/${id}/bin`)).data.items as {
      id: string;
      name: string;
      by: string;
    }[];
    const item = items.find((i) => i.name === "draft.txt");
    expect(item?.by).toBe("anna");
    // The bin is hidden: not listed, not readable, and a DELETE there is let go.
    expect(hrefs((await dav("PROPFIND", "/dav/My%20files")).text).join()).not.toContain(
      "allod-bin",
    );
    expect((await dav("PROPFIND", "/dav/My%20files/.allod-bin")).status).toBe(404);
    expect((await dav("DELETE", "/dav/My%20files/.allod-bin")).status).toBe(204);
    const restored = await anna.call("POST", `/api/files/${id}/bin/${item?.id}/restore`);
    expect(restored.data.path).toBe("draft.txt");
    expect((await dav("GET", "/dav/My%20files/draft.txt")).text).toBe("draft");
  });

  it("answers PROPPATCH and LOCK enough for Finder and Windows, and lets ._ files go", async () => {
    await dav("PUT", "/dav/My%20files/doc.txt", { body: "" });
    const patch = await dav("PROPPATCH", "/dav/My%20files/doc.txt", {
      body: '<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:schemas-microsoft-com:"><D:set><D:prop><Z:Win32LastModifiedTime>Wed, 01 Jan 2020 10:00:00 GMT</Z:Win32LastModifiedTime></D:prop></D:set></D:propertyupdate>',
    });
    expect(patch.status).toBe(207);
    expect(patch.text).toContain("Win32LastModifiedTime");
    const props = await dav("PROPFIND", "/dav/My%20files/doc.txt", { headers: { depth: "0" } });
    expect(props.text).toContain("Wed, 01 Jan 2020 10:00:00 GMT");
    expect(props.text).toContain("<D:supportedlock><D:lockentry>");

    const lock = await dav("LOCK", "/dav/My%20files/doc.txt", {
      body: '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner>Finder</D:owner></D:lockinfo>',
    });
    expect(lock.status).toBe(200);
    const token = lock.headers.get("lock-token");
    expect(token).toMatch(/^<opaquelocktoken:[0-9a-f-]+>$/);
    expect(lock.text).toContain("<D:owner>Finder</D:owner>");
    expect(
      (await dav("UNLOCK", "/dav/My%20files/doc.txt", { headers: { "lock-token": token ?? "" } }))
        .status,
    ).toBe(204);

    expect((await dav("PUT", "/dav/My%20files/._doc.txt", { body: "apple double" })).status).toBe(
      201,
    );
    expect(existsSync(join(work, "data", "users", "anna", "files", "._doc.txt"))).toBe(false);
    expect((await dav("GET", "/dav/My%20files/._doc.txt")).status).toBe(404);
    expect((await dav("DELETE", "/dav/My%20files/._doc.txt")).status).toBe(204);
  });

  it("refuses writes in a folder to look at only, and paths that lead outside", async () => {
    const shared = join(work, "shared");
    await mkdir(shared);
    await writeFile(join(shared, "readme.txt"), "look only");
    const lib = await admin.call("POST", "/api/admin/libraries", {
      app: "files",
      name: "Family",
      path: shared,
    });
    const id = (lib.data.library as { id: number }).id;
    const annaId = ((await anna.call("GET", "/api/me")).data.user as { id: number }).id;
    await admin.call("PUT", `/api/admin/libraries/${id}/members`, { userId: annaId, role: "read" });

    expect((await dav("GET", "/dav/Family/readme.txt")).text).toBe("look only");
    expect((await dav("PUT", "/dav/Family/new.txt", { body: "x" })).status).toBe(403);
    expect((await dav("MKCOL", "/dav/Family/New")).status).toBe(403);
    expect((await dav("DELETE", "/dav/Family/readme.txt")).status).toBe(403);
    expect((await dav("LOCK", "/dav/Family/readme.txt", { body: "" })).status).toBe(403);
    expect(
      (
        await dav("MOVE", "/dav/Family/readme.txt", {
          headers: { destination: "/dav/Family/x.txt" },
        })
      ).status,
    ).toBe(403);
    // The Photos library Allod lays out is shown to look at only.
    expect((await dav("PUT", "/dav/Photos/x.jpg", { body: "x" })).status).toBe(403);
    // Copying from it into one's own folder works.
    const across = await dav("COPY", "/dav/Family/readme.txt", {
      headers: { destination: "/dav/My%20files/readme.txt" },
    });
    expect(across.status).toBe(201);
    expect((await dav("GET", "/dav/My%20files/readme.txt")).text).toBe("look only");

    await writeFile(join(work, "secret.txt"), "not anna's");
    await symlink(
      join(work, "secret.txt"),
      join(work, "data", "users", "anna", "files", "link.txt"),
    );
    expect((await dav("GET", "/dav/My%20files/link.txt")).status).toBeGreaterThanOrEqual(400);
    expect((await dav("GET", "/dav/My%20files/..%2F..%2F..%2Fsecret.txt")).status).toBe(400);
    // Dots are resolved before anything: this is not a WebDAV path at all.
    const dots = await dav("GET", "/dav/My%20files/%2e%2e/%2e%2e/config/state.sqlite");
    expect(dots.text).not.toContain("SQLite format");
    const out = await dav("COPY", "/dav/My%20files/readme.txt", {
      headers: { destination: "/elsewhere/readme.txt" },
    });
    expect(out.status).toBe(502);
    expect((await dav("PROPFIND", "/dav/Nowhere/")).status).toBe(404);
  });

  it("keeps uploads within the quota of the place's owner", async () => {
    const big = new Uint8Array(3_000_000);
    const refused = await dav("PUT", "/dav/My%20files/big.bin", { body: big });
    expect(refused.status).toBe(507);
    expect(existsSync(join(work, "data", "users", "anna", "files", "big.bin"))).toBe(false);
    const quota = await dav("PROPFIND", "/dav/My%20files/", {
      headers: { depth: "0" },
      body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:quota-available-bytes/><d:quota-used-bytes/></d:prop></d:propfind>',
    });
    const available = Number(/<D:quota-available-bytes>(\d+)</.exec(quota.text)?.[1]);
    const used = Number(/<D:quota-used-bytes>(\d+)</.exec(quota.text)?.[1]);
    expect(available + used).toBe(2_000_000);
  });
});

describe("the upload collection", () => {
  it("takes photos into Photos, with albums from folders, and refuses other files", async () => {
    const summary = async () =>
      (await anna.call("GET", `/api/photos/${photosId}/summary`)).data as {
        albums: { name: string }[];
      };
    const items = async () =>
      ((await anna.call("GET", `/api/photos/${photosId}/items`)).data.items as unknown[]).length;
    expect(await items()).toBe(0);

    expect((await dav("MKCOL", "/dav/Photos%20upload/Garden")).status).toBe(201);
    const a = await picture("#2a7");
    const put = await dav("PUT", "/dav/Photos%20upload/Garden/IMG_0001.JPG", {
      body: a,
      headers: { "x-oc-mtime": "1561975200" },
    });
    expect(put.status).toBe(201);
    // Sent under a temporary name, then renamed: it goes in at the rename.
    const b = await picture("#a27");
    expect((await dav("PUT", "/dav/Photos%20upload/IMG_0002.JPG.part", { body: b })).status).toBe(
      201,
    );
    const renamed = await dav("MOVE", "/dav/Photos%20upload/IMG_0002.JPG.part", {
      headers: { destination: "/dav/Photos%20upload/IMG_0002.JPG" },
    });
    expect(renamed.status).toBe(201);
    expect((await dav("PUT", "/dav/Photos%20upload/notes.txt", { body: "hi" })).status).toBe(415);

    // What was sent is listed, so apps that look find it.
    const listing = await dav("PROPFIND", "/dav/Photos%20upload/", { headers: { depth: "1" } });
    expect(hrefs(listing.text)).toEqual([
      "/dav/Photos upload/",
      "/dav/Photos upload/Garden/",
      "/dav/Photos upload/IMG_0002.JPG",
    ]);
    const head = await dav("HEAD", "/dav/Photos%20upload/Garden/IMG_0001.JPG");
    expect(head.status).toBe(200);
    expect(Number(head.headers.get("content-length"))).toBe(a.length);

    await server.context.idle();
    expect(await items()).toBe(2);
    expect((await summary()).albums.map((x) => x.name)).toContain("Garden");
    const jobs = (await anna.call("GET", "/api/jobs")).data.jobs as {
      kind: string;
      status: string;
    }[];
    expect(jobs.filter((j) => j.kind === "webdav").every((j) => j.status === "done")).toBe(true);

    // Sending it again is harmless; deleting there forgets only the receipt.
    expect((await dav("PUT", "/dav/Photos%20upload/Garden/IMG_0001.JPG", { body: a })).status).toBe(
      204,
    );
    await server.context.idle();
    expect(await items()).toBe(2);
    expect((await dav("DELETE", "/dav/Photos%20upload/Garden/IMG_0001.JPG")).status).toBe(204);
    expect(await items()).toBe(2);
    const spool = join(
      work,
      "data",
      "users",
      "anna",
      "photos",
      ".allod",
      "sources",
      "webdav",
      "spool",
    );
    expect(existsSync(spool)).toBe(true);
  });

  it("tells which files the library has, so they need not be sent", async () => {
    const { createHash } = await import("node:crypto");
    const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
    const have = sha(await picture("#2a7"));
    const other = sha(await picture("#72a"));
    const ask = (path: string, body: unknown, type = "application/json") =>
      dav("POST", path, { body: JSON.stringify(body), headers: { "content-type": type } });
    const answer = await ask("/dav/Photos%20upload/", { sha256: [have, other] });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ known: [have] });
    expect((await ask("/dav/Photos%20upload/", { sha256: ["x"] })).status).toBe(400);
    expect((await ask("/dav/Photos%20upload/", { sha256: [] }, "text/plain")).status).toBe(415);
    // My files keeps no hashes.
    expect((await ask("/dav/My%20files/", { sha256: [] })).status).toBe(405);
  });
});

describe("guessing", () => {
  it("is slowed down after five wrong app passwords", async () => {
    for (let i = 0; i < 5; i++)
      expect((await dav("PROPFIND", "/dav/", { auth: "anna:wrong" })).status).toBe(401);
    const blocked = await dav("PROPFIND", "/dav/", { auth: "anna:wrong" });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBeTruthy();
  });
});
