import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeFixtures,
  typicalTakeout,
  writeZip,
} from "../../sources/google-takeout/test/fixtures.ts";
import { Context } from "../src/context.ts";
import { serve } from "../src/serve.ts";

/** A unit vector along one axis. */
function oneHot(axis: number): Float32Array {
  const v = new Float32Array(8);
  v[axis] = 1;
  return v;
}

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-api-"));
  await mkdir(join(work, "import"), { recursive: true });
  await writeZip(await typicalTakeout(), join(work, "import", "takeout-001.zip"));
  server = await serve({
    port: 0,
    host: "127.0.0.1",
    dataDir: join(work, "data"),
    importRoots: [join(work, "import")],
    // A stand-in for the CLIP model: every picture is a landscape, maybe with people.
    // Its vector points the way of "landscape" (search by text finds it, not cats).
    vision: {
      model: "fake",
      look: async () => ({
        scores: { landscape: 0.72, people: 0.31, meme: 0.02 },
        vector: oneHot(0),
      }),
      text: async (q: string) => oneHot(q.includes("landscape") ? 0 : 1),
    },
    webDir: join(work, "no-web"),
    log: (line) => logs.push(line),
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server.close();
  await closeFixtures();
  await rm(work, { recursive: true, force: true });
});

/** A browser: keeps the session cookie. */
class Client {
  cookie = "";
  async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined && !(body instanceof Uint8Array)
          ? { "content-type": "application/json" }
          : {}),
        ...(method !== "GET" ? { "x-allod": "1" } : {}),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...headers,
      },
      ...(body === undefined
        ? {}
        : { body: body instanceof Uint8Array ? body : JSON.stringify(body) }),
    });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0] ?? "";
    const type = res.headers.get("content-type") ?? "";
    const data = type.includes("json") ? await res.json() : await res.arrayBuffer();
    return {
      status: res.status,
      data: data as Record<string, unknown> & ArrayBuffer,
      headers: res.headers,
    };
  }
}

const admin = new Client();
const anna = new Client();

describe("folders", () => {
  it("keeps accounts in the config folder, apart from the data", async () => {
    const { existsSync } = await import("node:fs");
    expect(server.context.configDir).toBe(join(work, "config"));
    expect(existsSync(join(work, "config", "state.sqlite"))).toBe(true);
    expect(existsSync(join(work, "data", "state.sqlite"))).toBe(false);
  });

  it("reads the client's address from a trusted proxy only", async () => {
    const { clientAddressOf } = await import("../src/api.ts");
    const req = {
      raw: {
        socket: { remoteAddress: "10.0.0.2" },
        headers: { "x-forwarded-for": "6.6.6.6, 203.0.113.9" },
      },
    } as never;
    expect(clientAddressOf(req, false)).toBe("10.0.0.2");
    expect(clientAddressOf(req, true)).toBe("203.0.113.9");
  });
});

describe("setup and sign-in", () => {
  it("asks for the setup code from the log", async () => {
    const session = await admin.call("GET", "/api/session");
    expect(session.data).toMatchObject({ user: null, setupNeeded: true });
    const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
    expect(code).toBeTruthy();
    const wrong = await admin.call("POST", "/api/setup", {
      code: "000000",
      username: "root",
      password: "long enough",
    });
    expect(wrong.status).toBe(403);
    const ok = await admin.call("POST", "/api/setup", {
      code,
      username: "Root",
      password: "long enough",
      displayName: "The Admin",
    });
    expect(ok.status).toBe(200);
    expect(ok.data.user).toMatchObject({ username: "root", isAdmin: true });
    expect(
      (await admin.call("POST", "/api/setup", { code, username: "x", password: "long enough" }))
        .status,
    ).toBe(409);
  });

  it("refuses changes without the X-Allod header", async () => {
    const res = await fetch(`${base}/api/logout`, {
      method: "POST",
      headers: { cookie: admin.cookie },
    });
    expect(res.status).toBe(403);
  });

  it("creates users with their own libraries, and signs them in", async () => {
    const created = await admin.call("POST", "/api/admin/users", {
      username: "anna",
      password: "annas password",
      displayName: "Anna",
      quotaBytes: 50_000,
    });
    expect(created.status).toBe(200);
    const login = await anna.call("POST", "/api/login", {
      username: "anna",
      password: "annas password",
    });
    expect(login.status).toBe(200);
    const me = await anna.call("GET", "/api/me");
    expect(
      (me.data.libraries as { app: string; role: string }[]).map((l) => [l.app, l.role]),
    ).toEqual([
      ["calendar", "owner"],
      ["contacts", "owner"],
      ["files", "owner"],
      ["mail", "owner"],
      ["messages", "owner"],
      ["notes", "owner"],
      ["photos", "owner"],
    ]);
    expect((await anna.call("GET", "/api/admin/users")).status).toBe(403);
  });

  it("slows down password guessing", async () => {
    const guesser = new Client();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push(
        (await guesser.call("POST", "/api/login", { username: "anna", password: "wrong" })).status,
      );
    }
    expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(statuses[5]).toBe(429);
  });
});

async function libraries(client: Client) {
  const me = await client.call("GET", "/api/me");
  const libs = me.data.libraries as { id: number; app: string }[];
  return {
    photos: libs.find((l) => l.app === "photos")?.id as number,
    messages: libs.find((l) => l.app === "messages")?.id as number,
  };
}

async function waitForJob(client: Client, id: number) {
  await server.context.idle();
  const jobs = (await client.call("GET", "/api/jobs")).data.jobs as {
    id: number;
    status: string;
    error: string | null;
    summary: unknown;
  }[];
  return jobs.find((j) => j.id === id);
}

describe("uploads and imports", () => {
  it("uploads in chunks, resumes, and imports a WhatsApp chat", async () => {
    const yazl = (await import("yazl")).default;
    const zip = new yazl.ZipFile();
    zip.addBuffer(
      Buffer.from("[01.05.24, 14:30:15] Ben: Hello Anna\n[13.05.24, 09:00:00] Anna: Hi Ben"),
      "_chat.txt",
    );
    zip.end();
    const chunks: Buffer[] = [];
    for await (const c of zip.outputStream) chunks.push(c as Buffer);
    const bytes = Buffer.concat(chunks);

    const created = await anna.call("POST", "/api/uploads", {
      name: "WhatsApp Chat - Ben.zip",
      size: bytes.length,
    });
    const upload = created.data.upload as { id: string };
    const half = Math.floor(bytes.length / 2);
    const put = (start: number, end: number) =>
      anna.call(
        "PUT",
        `/api/uploads/${upload.id}`,
        new Uint8Array(bytes.subarray(start, end + 1)),
        {
          "content-range": `bytes ${start}-${end}/${bytes.length}`,
        },
      );
    expect((await put(0, half - 1)).status).toBe(200);
    // A retry from the wrong place is refused and says where to go on.
    const wrong = await put(0, half - 1);
    expect(wrong.status).toBe(409);
    expect(wrong.data.error).toContain(`${half}`);
    expect((await put(half, bytes.length - 1)).data.upload).toMatchObject({
      received: bytes.length,
    });

    const { messages } = await libraries(anna);
    const started = await anna.call("POST", "/api/jobs", {
      libraryId: messages,
      kind: "whatsapp",
      uploads: [upload.id],
      options: { me: "Anna" },
    });
    expect(started.status).toBe(200);
    const job = await waitForJob(anna, (started.data.job as { id: number }).id);
    expect(job).toMatchObject({ status: "done", error: null });

    const chats = await anna.call("GET", `/api/messages/${messages}/chats`);
    expect(chats.data.chats).toMatchObject([
      { folder: "whatsapp/Ben", title: "Ben", count: 2, last: { text: "Hi Ben" } },
    ]);
    const chat = await anna.call(
      "GET",
      `/api/messages/${messages}/chat?folder=${encodeURIComponent("whatsapp/Ben")}`,
    );
    expect(chat.data).toMatchObject({ total: 2, start: 0 });
    expect((chat.data.messages as { fromMe?: boolean }[])[1]).toMatchObject({ fromMe: true });
    const search = await anna.call("GET", `/api/messages/${messages}/search?q=hello`);
    expect((search.data.hits as unknown[]).length).toBe(1);
    // Imported, the upload leaves the batch and is kept a week, to import again.
    const kept = (await anna.call("GET", "/api/uploads")).data.uploads as {
      doneAt: string;
      expiresAt: string;
    }[];
    expect(kept).toHaveLength(1);
    const days = (Date.parse(kept[0]?.expiresAt ?? "") - Date.parse(kept[0]?.doneAt ?? "")) / 864e5;
    expect(days).toBe(7);
  });

  it("deletes messages for good, and keeps them out of a re-import", async () => {
    const { messages } = await libraries(anna);
    const folder = encodeURIComponent("whatsapp/Ben");
    const before = await anna.call("GET", `/api/messages/${messages}/chat?folder=${folder}`);
    const first = (before.data.messages as { id: string }[])[0]?.id;
    const res = await anna.call("POST", `/api/messages/${messages}/delete`, {
      folder: "whatsapp/Ben",
      ids: [first],
    });
    expect(res.data.deleted).toBe(1);
    const after = await anna.call("GET", `/api/messages/${messages}/chat?folder=${folder}`);
    expect(after.data.total).toBe(1);
    await anna.call("PUT", `/api/messages/${messages}/me`, { folder: "whatsapp/Ben", me: "Anna" });
    const chats = await anna.call("GET", `/api/messages/${messages}/chats`);
    expect((chats.data.chats as { me?: string }[])[0]?.me).toBe("Anna");
  });

  it("blends the same conversation from two services, and splits it on request", async () => {
    const { messages } = await libraries(anna);
    const root = join(work, "data", "users", "anna", "messages");
    const chat = async (service: string, lines: object[]) => {
      const dir = join(root, service, "Ben");
      await mkdir(join(dir, "media"), { recursive: true });
      await writeFile(
        join(dir, "chat.toml"),
        `title = "Ben"\nservice = "${service}"\nkind = "direct"\n`,
      );
      await writeFile(
        join(dir, "messages.jsonl"),
        `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
      );
    };
    await chat("signal", [
      { id: "s1", time: "2024-05-02T10:00:00+02:00", sender: "Ben", text: "On Signal now" },
    ]);
    const listed = await anna.call("GET", `/api/messages/${messages}/chats`);
    const ben = (listed.data.conversations as { title: string; chats: string[] }[]).find(
      (c) => c.title === "Ben",
    );
    expect(ben?.chats.sort()).toEqual(["signal/Ben", "whatsapp/Ben"]);

    const blended = await anna.call(
      "GET",
      `/api/messages/${messages}/blend?c=whatsapp/Ben&c=signal/Ben`,
    );
    expect(
      (blended.data.messages as { text: string; service: string }[]).map((m) => [
        m.service,
        m.text,
      ]),
    ).toEqual([
      ["signal", "On Signal now"],
      ["whatsapp", "Hi Ben"],
    ]);

    await anna.call("POST", `/api/messages/${messages}/separate`, { folder: "signal/Ben" });
    const split = await anna.call("GET", `/api/messages/${messages}/chats`);
    expect(
      (split.data.conversations as { chats: string[] }[]).filter((c) =>
        c.chats.some((f) => f.endsWith("/Ben")),
      ).length,
    ).toBe(2);

    await anna.call("PUT", `/api/messages/${messages}/conversations`, {
      chats: ["whatsapp/Ben", "signal/Ben"],
      title: "Ben",
    });
    const linked = await anna.call("GET", `/api/messages/${messages}/chats`);
    expect(
      (linked.data.conversations as { chats: string[]; linked: boolean }[]).find(
        (c) => c.chats.length === 2,
      )?.linked,
    ).toBe(true);
  });

  it("names people known only by number from the contacts", async () => {
    const { messages } = await libraries(anna);
    const dir = join(work, "data", "users", "anna", "messages", "whatsapp", "+436641234567");
    await mkdir(join(dir, "media"), { recursive: true });
    await writeFile(
      join(dir, "chat.toml"),
      'title = "+436641234567"\nservice = "whatsapp"\nkind = "direct"\n',
    );
    const lines = [
      {
        id: "n1",
        time: "2024-06-01T10:00:00+02:00",
        kind: "system",
        text: "+436641234567 added +4369900000000",
      },
      { id: "n2", time: "2024-06-01T10:01:00+02:00", sender: "+436641234567", text: "Servus" },
    ];
    await writeFile(
      join(dir, "messages.jsonl"),
      `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
    );
    const me = await anna.call("GET", "/api/me");
    const contacts = (me.data.libraries as { id: number; app: string }[]).find(
      (l) => l.app === "contacts",
    )?.id;
    const before = await anna.call("GET", `/api/messages/${messages}/chats`);
    expect(before.data.names).toEqual({});
    const books = (await anna.call("GET", `/api/contacts/${contacts}`)).data.books as {
      id: string;
    }[];
    const saved = await anna.call("POST", `/api/contacts/${contacts}/contact`, {
      book: books[0]?.id,
      fullName: "Clara Huber",
      emails: [],
      // Written as dialled at home.
      phones: [{ value: "0664 123 45 67", type: "cell" }],
      addresses: [],
    });
    expect(saved.status).toBe(200);

    // The archive keeps the number; the answers say whose it is.
    const chats = await anna.call("GET", `/api/messages/${messages}/chats`);
    expect(chats.data.names).toEqual({ "+436641234567": "Clara Huber" });
    const folder = encodeURIComponent("whatsapp/+436641234567");
    const chat = await anna.call("GET", `/api/messages/${messages}/chat?folder=${folder}`);
    expect(chat.data.names).toEqual({ "+436641234567": "Clara Huber" });
    expect((chat.data.messages as { sender?: string }[])[1]?.sender).toBe("+436641234567");
    const blended = await anna.call("GET", `/api/messages/${messages}/blend?c=${folder}`);
    expect(blended.data.names).toEqual({ "+436641234567": "Clara Huber" });
    // A search for the name finds what the number sent.
    const search = await anna.call("GET", `/api/messages/${messages}/search?q=clara%20servus`);
    expect((search.data.hits as { message: { id: string } }[]).map((h) => h.message.id)).toEqual([
      "n2",
    ]);
    expect(search.data.names).toEqual({ "+436641234567": "Clara Huber" });
    await anna.call("DELETE", `/api/messages/${messages}/chat?folder=${folder}`);
  });

  it("lists every import, and imports a zipped Signal Desktop folder", async () => {
    const kinds = (await anna.call("GET", "/api/imports/kinds")).data.kinds as { id: string }[];
    expect(kinds.map((k) => k.id)).toEqual([
      "files",
      "google-takeout",
      "whatsapp",
      "whatsapp-backup",
      "telegram",
      "signal-backup",
      "signal",
      "threema",
      "ics",
      "vcf",
      "google-keep",
      "google-drive",
      "mbox",
    ]);

    const { makeProfile } = await import("../../sources/signal/test/fixtures.ts");
    const profile = join(work, "signal-profile", "Signal");
    await makeProfile(profile);
    const yazl = (await import("yazl")).default;
    const { readdir: rd, readFile: rf } = await import("node:fs/promises");
    const zip = new yazl.ZipFile();
    const walk = async (dir: string, prefix: string) => {
      for (const e of await rd(dir, { withFileTypes: true })) {
        if (e.isDirectory()) await walk(join(dir, e.name), `${prefix}${e.name}/`);
        else zip.addBuffer(await rf(join(dir, e.name)), `${prefix}${e.name}`);
      }
    };
    await walk(profile, "Signal/");
    zip.end();
    const chunks: Buffer[] = [];
    for await (const c of zip.outputStream) chunks.push(c as Buffer);
    const bytes = Buffer.concat(chunks);

    const { messages } = await libraries(admin);
    const created = await admin.call("POST", "/api/uploads", {
      name: "Signal.zip",
      size: bytes.length,
    });
    const upload = created.data.upload as { id: string };
    await admin.call("PUT", `/api/uploads/${upload.id}`, new Uint8Array(bytes), {
      "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
    });
    const started = await admin.call("POST", "/api/jobs", {
      libraryId: messages,
      kind: "signal",
      uploads: [upload.id],
    });
    const job = await waitForJob(admin, (started.data.job as { id: number }).id);
    expect(job).toMatchObject({ status: "done", error: null });
    expect(job?.summary).toMatchObject({ added: 8 });
    const chats = (await admin.call("GET", `/api/messages/${messages}/chats`)).data.chats as {
      folder: string;
    }[];
    expect(chats.map((c) => c.folder).sort()).toEqual(["signal/Climbing crew", "signal/Mara"]);
  });

  it("keeps users within their quota", async () => {
    const res = await anna.call("POST", "/api/uploads", { name: "big.zip", size: 10_000_000 });
    expect(res.status).toBe(507);
    expect(res.data.error).toMatch(/quota/);
  });

  it("lets only admins import from the server's folders", async () => {
    const { photos } = await libraries(anna);
    const res = await anna.call("POST", "/api/jobs", {
      libraryId: photos,
      kind: "google-takeout",
      paths: [join(work, "import", "takeout-001.zip")],
    });
    expect(res.status).toBe(404);
    const outside = await admin.call("GET", `/api/admin/browse?path=${encodeURIComponent(work)}`);
    expect(outside.status).toBe(403);
  });

  it("imports a Takeout from the server and shows it in the gallery", async () => {
    const browse = await admin.call(
      "GET",
      `/api/admin/browse?path=${encodeURIComponent(join(work, "import"))}`,
    );
    expect((browse.data.entries as { name: string }[]).map((e) => e.name)).toEqual([
      "takeout-001.zip",
    ]);

    const { photos } = await libraries(admin);
    const started = await admin.call("POST", "/api/jobs", {
      libraryId: photos,
      kind: "google-takeout",
      paths: [join(work, "import", "takeout-001.zip")],
    });
    const job = await waitForJob(admin, (started.data.job as { id: number }).id);
    expect(job).toMatchObject({ status: "done" });
    expect(job?.summary).toMatchObject({ added: 9 });

    const summary = await admin.call("GET", `/api/photos/${photos}/summary`);
    expect(summary.data).toMatchObject({
      areas: { library: 5, undated: 1, received: 1 },
      years: [{ year: 2024, count: 5 }],
      months: [
        { month: "2024-07", count: 1 },
        { month: "2024-06", count: 2 },
        { month: "2024-05", count: 2 },
      ],
      albums: [{ name: "Italy 2024", count: 1 }],
    });
    const items = (await admin.call("GET", `/api/photos/${photos}/items?area=library`)).data
      .items as {
      path: string;
      kind: string;
      sortMs: number;
    }[];
    // Newest first; Live Photo videos and edits are not separate tiles.
    expect(items.map((i) => i.path)).toEqual([
      "library/2024/2024-07/2024-07-10_182000.jpg",
      "library/2024/2024-06/2024-06-02_100000.jpg",
      "library/2024/2024-06/2024-06-01_100000.jpg",
      "library/2024/2024-05/2024-05-02_090000.jpg",
      "library/2024/2024-05/2024-05-01_143012.jpg",
    ]);
    const page = (
      await admin.call(
        "GET",
        `/api/photos/${photos}/items?area=library&limit=2&after=${items[1]?.sortMs}:${encodeURIComponent(items[1]?.path ?? "")}`,
      )
    ).data.items as { path: string }[];
    expect(page.map((i) => i.path)).toEqual([items[2]?.path, items[3]?.path]);
    // The other way: the newer ones next to it, still newest first.
    const newer = (
      await admin.call(
        "GET",
        `/api/photos/${photos}/items?area=library&limit=2&before=${items[3]?.sortMs}:${encodeURIComponent(items[3]?.path ?? "")}`,
      )
    ).data.items as { path: string }[];
    expect(newer.map((i) => i.path)).toEqual([items[1]?.path, items[2]?.path]);

    const detail = await admin.call(
      "GET",
      `/api/photos/${photos}/item?path=${encodeURIComponent(items[4]?.path ?? "")}`,
    );
    expect(detail.data.record).toMatchObject({
      originalName: "IMG_1001.JPG",
      albums: ["Italy 2024"],
    });
    expect((detail.data.pair as { path: string }[]).map((p) => p.path)).toEqual([
      "library/2024/2024-05/2024-05-01_143012.mp4",
    ]);

    const thumb = await admin.call(
      "GET",
      `/api/photos/${photos}/thumb?path=${encodeURIComponent(items[0]?.path ?? "")}`,
    );
    expect(thumb.status).toBe(200);
    expect(thumb.headers.get("content-type")).toBe("image/webp");

    const ranged = await admin.call(
      "GET",
      `/api/photos/${photos}/file?path=${encodeURIComponent(items[0]?.path ?? "")}`,
      undefined,
      { range: "bytes=0-9" },
    );
    expect(ranged.status).toBe(206);
    expect(ranged.data.byteLength).toBe(10);

    // Anna can't see the admin's library.
    expect((await anna.call("GET", `/api/photos/${photos}/summary`)).status).toBe(404);
  });

  it("deletes for good, and keeps deleted photos out of later imports", async () => {
    const { photos } = await libraries(admin);
    const path = "library/2024/2024-05/2024-05-01_143012.jpg";
    const res = await admin.call(
      "DELETE",
      `/api/photos/${photos}/item?path=${encodeURIComponent(path)}`,
    );
    expect(res.data.deleted).toEqual([path, "library/2024/2024-05/2024-05-01_143012.mp4"]);
    expect(
      (await admin.call("GET", `/api/photos/${photos}/item?path=${encodeURIComponent(path)}`))
        .status,
    ).toBe(404);

    // Another backup with the same photos: the source's memory of what it imported is no help.
    await rm(join(work, "data", "users", "root", "photos", ".allod", "sources"), {
      recursive: true,
      force: true,
    });
    const again = await admin.call("POST", "/api/jobs", {
      libraryId: photos,
      kind: "google-takeout",
      paths: [join(work, "import", "takeout-001.zip")],
      options: {},
    });
    const job = await waitForJob(admin, (again.data.job as { id: number }).id);
    // The photo and its video, each in the year folder and in the album: all four kept out.
    expect(job?.summary).toMatchObject({ added: 0, deleted: 4 });
    expect(
      (await admin.call("GET", `/api/photos/${photos}/item?path=${encodeURIComponent(path)}`))
        .status,
    ).toBe(404);
  });

  it("shares a library with read access only", async () => {
    const created = await admin.call("POST", "/api/admin/libraries", {
      app: "photos",
      name: "Family",
      path: join(work, "data", "shared", "family"),
    });
    const family = (created.data.library as { id: number }).id;
    const users = (await admin.call("GET", "/api/admin/users")).data.users as {
      id: number;
      username: string;
    }[];
    const annaId = users.find((u) => u.username === "anna")?.id;
    await admin.call("PUT", `/api/admin/libraries/${family}/members`, {
      userId: annaId,
      role: "read",
    });
    expect((await anna.call("GET", `/api/photos/${family}/summary`)).status).toBe(200);
    const write = await anna.call("POST", "/api/jobs", {
      libraryId: family,
      kind: "google-takeout",
      uploads: ["x"],
    });
    expect(write.status).toBe(404);
    expect(write.data.error).toMatch(/read-only/);
  });
});

describe("dropping things in", () => {
  it("tells what was dropped, and imports a dropped folder with its albums and file dates", async () => {
    const { photos } = await libraries(admin);
    const sharp = (await import("sharp")).default;
    const picture = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 30, g: 140, b: 90 } },
    })
      .jpeg()
      .toBuffer();
    const created = await admin.call("POST", "/api/uploads", {
      name: "garden.jpg",
      size: picture.length,
      folder: "Holidays/../Garden",
    });
    expect(created.status).toBe(200);
    const upload = created.data.upload as { id: string };
    const taken = Date.parse("2019-06-01T10:00:00Z");
    await admin.call("PUT", `/api/uploads/${upload.id}`, new Uint8Array(picture), {
      "content-range": `bytes 0-${picture.length - 1}/${picture.length}`,
      "x-allod-modified": String(taken),
    });
    const found = await admin.call("POST", "/api/imports/detect", { uploads: [upload.id] });
    // The folder counts as one thing dropped in, named after itself.
    expect(found.data).toEqual({
      groups: [{ kind: "files", uploads: [upload.id], paths: [], names: ["Holidays"], media: 1 }],
      unknown: [],
      takeout: [],
    });
    expect((await admin.call("POST", "/api/imports/detect", { paths: ["/etc"] })).status).toBe(403);

    const started = await admin.call("POST", "/api/jobs", {
      libraryId: photos,
      kind: "files",
      uploads: [upload.id],
    });
    const job = await waitForJob(admin, (started.data.job as { id: number }).id);
    expect(job).toMatchObject({ status: "done" });
    expect(job?.summary).toMatchObject({ added: 1, albums: 1 });
    const summary = (await admin.call("GET", `/api/photos/${photos}/summary`)).data as unknown as {
      albums: { name: string }[];
    };
    expect(summary.albums.map((a) => a.name)).toContain("Garden");
    // The upload is kept a week (with the folders it was in), out of the batch; the folder put
    // together for the import is gone.
    expect(
      ((await admin.call("GET", "/api/uploads")).data.uploads as { doneAt: string }[]).every(
        (u) => u.doneAt,
      ),
    ).toBe(true);
    const me = (await admin.call("GET", "/api/me")).data.user as { id: number };
    expect(existsSync(server.context.uploadRoot({ id: upload.id, userId: me.id }))).toBe(true);
    expect(await readdir(server.context.tmpDir()).catch(() => [])).toEqual([]);
  });
});

describe("a folder read in place", () => {
  it("lets an admin point a library at a folder, reads it, and keeps the folder as it is", async () => {
    const sharp = (await import("sharp")).default;
    const pictures = join(work, "pictures");
    await mkdir(join(pictures, "Summer"), { recursive: true });
    await sharp({ create: { width: 50, height: 40, channels: 3, background: "#7a5" } })
      .jpeg()
      .toFile(join(pictures, "Summer", "lake.jpg"));
    // Not inside the library's own folder, and only a real folder.
    const bad = await admin.call("POST", "/api/admin/libraries", {
      app: "photos",
      name: "Nope",
      path: join(work, "data", "nope"),
      inPlace: { folder: join(work, "missing") },
    });
    expect(bad.status).toBe(400);

    const created = await admin.call("POST", "/api/admin/libraries", {
      app: "photos",
      name: "Pictures",
      path: join(work, "data", "pictures-lib"),
      inPlace: { folder: pictures },
    });
    expect(created.status).toBe(200);
    const id = (created.data.library as { id: number }).id;
    await server.context.idle();
    const listed = (await admin.call("GET", "/api/admin/libraries")).data.libraries as {
      id: number;
      inPlace: unknown;
    }[];
    expect(listed.find((l) => l.id === id)?.inPlace).toEqual({
      folder: pictures,
      imports: "Imports",
      write: false,
    });
    const me = (await admin.call("GET", "/api/me")).data.user as { id: number };
    await admin.call("PUT", `/api/admin/libraries/${id}/members`, { userId: me.id, role: "write" });

    const summary = (await admin.call("GET", `/api/photos/${id}/summary`)).data as unknown as {
      albums: { name: string; title?: string }[];
      inPlace: { folder: string };
    };
    expect(summary.albums.map((a) => a.name)).toEqual(["Summer"]);
    expect(summary.inPlace.folder).toBe(pictures);
    const named = await admin.call("PUT", `/api/photos/${id}/album-name`, {
      path: "Summer",
      name: "Lake days",
    });
    expect(named.status).toBe(200);
    const again = (await admin.call("GET", `/api/photos/${id}/summary`)).data as unknown as {
      albums: { title?: string }[];
    };
    expect(again.albums[0]?.title).toBe("Lake days");

    // Deleting hides; the file stays where it is.
    const del = await admin.call(
      "DELETE",
      `/api/photos/${id}/item?path=${encodeURIComponent("folder/Summer/lake.jpg")}`,
    );
    expect(del.status).toBe(200);
    expect(existsSync(join(pictures, "Summer", "lake.jpg"))).toBe(true);
    const scan = await admin.call("POST", `/api/photos/${id}/scan`);
    const job = await waitForJob(admin, (scan.data.job as { id: number }).id);
    expect(job?.summary).toMatchObject({ hidden: 1, added: 0 });
  });
});

describe("files", () => {
  it("gives everyone their own folder, and folders an admin maps to them", async () => {
    const places = (await anna.call("GET", "/api/files")).data.places as {
      id: number;
      name: string;
      kind: string;
      writable: boolean;
    }[];
    const mine = places.find((p) => p.kind === "files" && p.name === "My files");
    expect(mine?.writable).toBe(true);
    // Her Photos library shows too, to look at (Allod lays it out).
    expect(places.find((p) => p.kind === "photos")?.writable).toBe(false);

    const id = mine?.id as number;
    expect(
      (await anna.call("POST", `/api/files/${id}/folder`, { path: "", name: "Taxes" })).data.path,
    ).toBe("Taxes");
    const bytes = Buffer.from("%PDF-1.4 hello");
    const up = (
      await anna.call("POST", "/api/uploads", {
        name: "2024.pdf",
        size: bytes.length,
        folder: "Receipts",
      })
    ).data.upload as { id: string };
    await anna.call("PUT", `/api/uploads/${up.id}`, new Uint8Array(bytes), {
      "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
    });
    const put = await anna.call("POST", `/api/files/${id}/upload`, {
      path: "Taxes",
      uploads: [up.id],
    });
    expect(put.data.paths).toEqual(["Taxes/Receipts/2024.pdf"]);
    const list = (await anna.call("GET", `/api/files/${id}/list?path=Taxes/Receipts`)).data
      .entries as {
      name: string;
      size: number;
    }[];
    expect(list).toMatchObject([{ name: "2024.pdf", size: bytes.length }]);
    const file = await anna.call("GET", `/api/files/${id}/file?path=Taxes/Receipts/2024.pdf`);
    expect(file.headers.get("content-security-policy")).toContain("sandbox");
    expect(
      (await anna.call("POST", `/api/files/${id}/move`, { path: "Taxes", name: "Tax" })).data.path,
    ).toBe("Tax");
    expect((await anna.call("GET", `/api/files/${id}/list?path=../..`)).status).toBe(400);
    expect((await anna.call("DELETE", `/api/files/${id}/item?path=Tax`)).status).toBe(200);

    // An admin maps a folder on the server to her, to look at.
    const shared = join(work, "family-docs");
    await mkdir(shared, { recursive: true });
    await writeFile(join(shared, "recipes.txt"), "soup");
    const lib = (
      await admin.call("POST", "/api/admin/libraries", {
        app: "files",
        name: "Family documents",
        path: shared,
      })
    ).data.library as { id: number };
    const users = (await admin.call("GET", "/api/admin/users")).data.users as {
      id: number;
      username: string;
    }[];
    const annaId = users.find((u) => u.username === "anna")?.id;
    await admin.call("PUT", `/api/admin/libraries/${lib.id}/members`, {
      userId: annaId,
      role: "read",
    });
    const family = (
      (await anna.call("GET", "/api/files")).data.places as { id: number; writable: boolean }[]
    ).find((p) => p.id === lib.id);
    expect(family?.writable).toBe(false);
    expect(
      (
        (await anna.call("GET", `/api/files/${lib.id}/list`)).data.entries as { name: string }[]
      ).map((e) => e.name),
    ).toEqual(["recipes.txt"]);
    expect((await anna.call("DELETE", `/api/files/${lib.id}/item?path=recipes.txt`)).status).toBe(
      403,
    );
    // And someone else's folder isn't hers to see.
    const adminPlaces = (await admin.call("GET", "/api/files")).data.places as {
      id: number;
      name: string;
    }[];
    const adminOwn = adminPlaces.find((p) => p.name === "My files")?.id;
    expect((await anna.call("GET", `/api/files/${adminOwn}/list`)).status).toBe(404);
  });
});

describe("files: the bin", () => {
  interface Item {
    id: string;
    name: string;
    path: string;
    by: string;
    size: number;
    dir: boolean;
    deletedAt: string;
  }
  const bin = async (id: number) =>
    (await anna.call("GET", `/api/files/${id}/bin`)).data as unknown as {
      items: Item[];
      bytes: number;
      days: number;
      quota: string | null;
    };

  it("deletes into the bin, restores, deletes for good and empties", async () => {
    const id = (
      (await anna.call("GET", "/api/files")).data.places as { id: number; name: string }[]
    ).find((p) => p.name === "My files")?.id as number;
    await anna.call("DELETE", `/api/files/${id}/bin`);
    await anna.call("POST", `/api/files/${id}/folder`, { path: "", name: "Letters" });
    const bytes = Buffer.from("Dear Anna");
    const up = (await anna.call("POST", "/api/uploads", { name: "letter.txt", size: bytes.length }))
      .data.upload as { id: string };
    await anna.call("PUT", `/api/uploads/${up.id}`, new Uint8Array(bytes), {
      "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
    });
    await anna.call("POST", `/api/files/${id}/upload`, { path: "Letters", uploads: [up.id] });

    // Deleting moves it to the bin, and says so.
    const gone = await anna.call("DELETE", `/api/files/${id}/item?path=Letters/letter.txt`);
    expect(gone.status).toBe(200);
    expect(gone.data.item).toMatchObject({ name: "letter.txt", path: "Letters/letter.txt" });
    const list = async (path: string) =>
      ((await anna.call("GET", `/api/files/${id}/list?path=${path}`)).data.entries as Item[]).map(
        (e) => e.name,
      );
    expect(await list("Letters")).toEqual([]);
    expect(await list("")).not.toContain(".allod-bin");
    expect((await anna.call("GET", `/api/files/${id}/list?path=.allod-bin`)).status).toBe(404);
    let shown = await bin(id);
    expect(shown.bytes).toBeGreaterThanOrEqual(bytes.length); // and its notes
    expect(shown).toMatchObject({ days: 30, quota: "yours" });
    expect(shown.items).toMatchObject([
      { name: "letter.txt", path: "Letters/letter.txt", by: "anna", size: bytes.length },
    ]);
    // It still counts towards her quota: it is in her folder.
    expect(existsSync(join(work, "data", "users", "anna", "files", ".allod-bin"))).toBe(true);

    // Restored, it is back where it was, its folder made again if it went too.
    await anna.call("DELETE", `/api/files/${id}/item?path=Letters`);
    const restore = await anna.call(
      "POST",
      `/api/files/${id}/bin/${(shown.items[0] as Item).id}/restore`,
    );
    expect(restore.data.path).toBe("Letters/letter.txt");
    expect(await list("Letters")).toEqual(["letter.txt"]);
    shown = await bin(id);
    expect(shown.items).toMatchObject([{ name: "Letters", dir: true }]);

    // Deleted for good, one item; emptied, all of it.
    const folder = shown.items[0] as Item;
    expect((await anna.call("DELETE", `/api/files/${id}/bin/${folder.id}`)).status).toBe(200);
    expect((await bin(id)).items).toEqual([]);
    await anna.call("DELETE", `/api/files/${id}/item?path=Letters/letter.txt`);
    await anna.call("DELETE", `/api/files/${id}/item?path=Letters`);
    expect((await anna.call("DELETE", `/api/files/${id}/bin`)).data.removed).toBe(2);
    expect(await bin(id)).toMatchObject({ items: [], bytes: 0 });

    // Ids from the request stay in the bin.
    for (const bad of ["..", "x%2F..%2F..", "%2E%2E"])
      expect((await anna.call("POST", `/api/files/${id}/bin/${bad}/restore`)).status).toBe(404);
  });

  it("removes what has been in a bin for more than 30 days", async () => {
    const id = (
      (await anna.call("GET", "/api/files")).data.places as { id: number; name: string }[]
    ).find((p) => p.name === "My files")?.id as number;
    await anna.call("POST", `/api/files/${id}/folder`, { path: "", name: "Old" });
    await anna.call("DELETE", `/api/files/${id}/item?path=Old`);
    expect((await bin(id)).items.map((i) => i.name)).toContain("Old");
    const later = new Date(Date.now() + 31 * 86_400_000);
    expect(await server.context.purgeBins(() => later)).toBeGreaterThanOrEqual(1);
    expect((await bin(id)).items.map((i) => i.name)).not.toContain("Old");
  });

  it("is not for those who can only look", async () => {
    const places = (await anna.call("GET", "/api/files")).data.places as {
      id: number;
      name: string;
      kind: string;
    }[];
    const family = places.find((p) => p.name === "Family documents")?.id as number;
    const photos = places.find((p) => p.kind === "photos")?.id as number;
    for (const lib of [family, photos]) {
      expect((await anna.call("GET", `/api/files/${lib}/bin`)).status).toBe(403);
      expect((await anna.call("DELETE", `/api/files/${lib}/bin`)).status).toBe(403);
      expect((await anna.call("POST", `/api/files/${lib}/bin/a-0123456789ab/restore`)).status).toBe(
        403,
      );
    }
    expect(existsSync(join(work, "family-docs", ".allod-bin"))).toBe(false);
  });
});

describe("files: quotas and names", () => {
  it("counts what others put into someone's own folder against that person's quota", async () => {
    const annaFiles = (
      (await anna.call("GET", "/api/files")).data.places as { id: number; name: string }[]
    ).find((p) => p.name === "My files")?.id as number;
    const me = (await admin.call("GET", "/api/me")).data.user as { id: number };
    await admin.call("PUT", `/api/admin/libraries/${annaFiles}/members`, {
      userId: me.id,
      role: "write",
    });
    // Anna may use 50 kB; the admin has no quota of their own.
    const bytes = new Uint8Array(60_000);
    const up = (await admin.call("POST", "/api/uploads", { name: "big.bin", size: bytes.length }))
      .data.upload as { id: string };
    await admin.call("PUT", `/api/uploads/${up.id}`, bytes, {
      "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
    });
    const put = await admin.call("POST", `/api/files/${annaFiles}/upload`, {
      path: "",
      uploads: [up.id],
    });
    expect(put.status).toBe(507);
    expect(put.data.error).toMatch(/quota/);
    await admin.call("DELETE", `/api/uploads/${up.id}`);
    await admin.call("PUT", `/api/admin/libraries/${annaFiles}/members`, {
      userId: me.id,
      role: null,
    });
  });

  it("downloads files with any name", async () => {
    const own = (
      (await admin.call("GET", "/api/files")).data.places as { id: number; name: string }[]
    ).find((p) => p.name === "My files")?.id as number;
    const bytes = Buffer.from("<script>alert(1)</script>");
    const up = (
      await admin.call("POST", "/api/uploads", { name: "it's (1).html", size: bytes.length })
    ).data.upload as { id: string };
    await admin.call("PUT", `/api/uploads/${up.id}`, new Uint8Array(bytes), {
      "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
    });
    const put = await admin.call("POST", `/api/files/${own}/upload`, { uploads: [up.id] });
    const path = (put.data.paths as string[])[0] as string;
    const file = await admin.call("GET", `/api/files/${own}/file?path=${encodeURIComponent(path)}`);
    expect(file.headers.get("content-disposition")).toBe(
      "attachment; filename*=UTF-8''it%27s%20%281%29.html",
    );
    expect(file.headers.get("content-security-policy")).toContain("sandbox");
  });
});

describe("folders read in place: where they may be", () => {
  it("refuses folders that overlap the library or Allod's own folders", async () => {
    const { photos } = await libraries(anna);
    const annaPhotos = (
      (await admin.call("GET", "/api/admin/libraries")).data.libraries as {
        id: number;
        path: string;
      }[]
    ).find((l) => l.id === photos)?.path as string;
    await mkdir(join(work, "wrap", "lib"), { recursive: true });
    for (const [path, folder, error] of [
      [join(work, "data", "x1"), annaPhotos, /overlaps the library/],
      [join(work, "lib-x2"), join(work, "data"), /overlaps|whole data/],
      [join(work, "wrap", "lib"), join(work, "wrap"), /inside each other/],
    ] as const) {
      const made = await admin.call("POST", "/api/admin/libraries", {
        app: "photos",
        name: "Nope",
        path,
        inPlace: { folder },
      });
      expect(made.status).toBe(400);
      expect(made.data.error).toMatch(error);
    }
  });
});

describe("documents", () => {
  it("shows a document as a page in its own sandbox", async () => {
    const places = (await anna.call("GET", "/api/files")).data.places as {
      id: number;
      name: string;
    }[];
    const id = places.find((p) => p.name === "My files")?.id as number;
    const text = new TextEncoder().encode("# Shopping\n\n- bread\n- apples\n");
    const up = (await anna.call("POST", "/api/uploads", { name: "list.md", size: text.length }))
      .data.upload as { id: string };
    await anna.call("PUT", `/api/uploads/${up.id}`, text, {
      "content-range": `bytes 0-${text.length - 1}/${text.length}`,
    });
    await anna.call("POST", `/api/files/${id}/upload`, { path: "", uploads: [up.id] });
    const page = await anna.call("GET", `/api/files/${id}/doc?path=list.md`);
    expect(page.status).toBe(200);
    // Scripts, and print (allow-modals), but never the app's origin.
    expect(page.headers.get("content-security-policy")).toMatch(
      /^sandbox allow-scripts allow-modals;/,
    );
    expect(page.headers.get("content-security-policy")).not.toContain("allow-same-origin");
    expect(page.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(new TextDecoder().decode(page.data)).toContain("apples");
    // Not a document, and not hers.
    expect((await anna.call("GET", `/api/files/${id}/doc?path=../x.md`)).status).toBe(400);
    const unlock = await anna.call("POST", `/api/files/${id}/doc/unlock`, {
      path: "list.md",
      password: "x",
    });
    expect(typeof unlock.data.key).toBe("string");
    await anna.call("DELETE", `/api/files/${id}/item?path=list.md`);
  });
});

describe("tags and questions", () => {
  it("tags photos on request, asks about unsure tags, and keeps the answers", async () => {
    const { photos } = await libraries(admin);
    const started = await admin.call("POST", `/api/photos/${photos}/tag`);
    expect(started.status).toBe(200);
    const job = await waitForJob(admin, (started.data.job as { id: number }).id);
    expect(job).toMatchObject({ status: "done" });

    const tagged = (await admin.call("GET", `/api/photos/${photos}/items?tag=landscape`)).data
      .items as { path: string; tags: string[] }[];
    expect(tagged.length).toBeGreaterThan(0);
    expect(tagged[0]?.tags).toContain("landscape");

    const questions = (await admin.call("GET", `/api/photos/${photos}/questions`))
      .data as unknown as {
      tags: { item: { path: string }; asks: string[] }[];
    };
    expect(questions.tags.length).toBe(tagged.length);
    expect(questions.tags[0]?.asks).toEqual(["people"]);

    // The same look gave every photo a vector: search by text finds landscapes, not cats.
    const found = (await admin.call("GET", `/api/photos/${photos}/search?q=landscape`))
      .data as unknown as { items: unknown[]; coverage: { vectors: number; photos: number } };
    expect(found.coverage.vectors).toBe(found.coverage.photos);
    expect(found.items.length).toBe(tagged.length);
    const cats = (await admin.call("GET", `/api/photos/${photos}/search?q=cat`)).data
      .items as unknown[];
    expect(cats).toEqual([]);
    const path = questions.tags[0]?.item.path as string;
    const answer = await admin.call("POST", `/api/photos/${photos}/answer`, {
      path,
      tag: "people",
      fits: true,
    });
    expect(answer.status).toBe(200);
    const item = (
      await admin.call("GET", `/api/photos/${photos}/item?path=${encodeURIComponent(path)}`)
    ).data.record as { tags: string[] };
    expect(item.tags).toEqual(expect.arrayContaining(["landscape", "people"]));
    expect(
      (await admin.call("POST", `/api/photos/${photos}/answer`, { duplicate: "x", keep: "c" }))
        .status,
    ).toBe(400);
    expect(
      (await admin.call("POST", `/api/photos/${photos}/answer`, { duplicate: "nope", keep: "a" }))
        .status,
    ).toBe(404);
  });

  it("takes a wrong tag away from chosen photos for good, and gives one", async () => {
    const { photos } = await libraries(admin);
    const items = (await admin.call("GET", `/api/photos/${photos}/items?tag=landscape`)).data
      .items as { path: string }[];
    expect(items.length).toBeGreaterThan(0);
    const paths = items.map((i) => i.path);
    const off = await admin.call("POST", `/api/photos/${photos}/tags`, {
      paths,
      tag: "landscape",
      fits: false,
    });
    expect(off.status).toBe(200);
    expect(
      (await admin.call("GET", `/api/photos/${photos}/items?tag=landscape`)).data.items,
    ).toEqual([]);
    const summary = (await admin.call("GET", `/api/photos/${photos}/summary`)).data as unknown as {
      tags: { name: string }[];
    };
    expect(summary.tags.map((t) => t.name)).not.toContain("landscape");
    // Looking again doesn't give it back.
    const again = await admin.call("POST", `/api/photos/${photos}/tag`);
    await waitForJob(admin, (again.data.job as { id: number }).id);
    expect(
      (await admin.call("GET", `/api/photos/${photos}/items?tag=landscape`)).data.items,
    ).toEqual([]);

    const on = await admin.call("POST", `/api/photos/${photos}/tags`, {
      paths: [paths[0]],
      tag: "food",
      fits: true,
    });
    expect(on.status).toBe(200);
    const food = (await admin.call("GET", `/api/photos/${photos}/items?tag=food`)).data.items as {
      path: string;
    }[];
    expect(food.map((i) => i.path)).toContain(paths[0]);
    expect(
      (await admin.call("POST", `/api/photos/${photos}/tags`, { paths, tag: "No!", fits: true }))
        .status,
    ).toBe(400);
    expect(
      (
        await admin.call("POST", `/api/photos/${photos}/tags`, {
          paths: ["nope"],
          tag: "food",
          fits: true,
        })
      ).status,
    ).toBe(404);
  });

  it("tags new photos after an import when automatic tags are on", async () => {
    expect((await admin.call("GET", "/api/admin/settings")).data.autoTags).toBe(false);
    await admin.call("PUT", "/api/admin/settings", { autoTags: true });
    const { photos } = await libraries(admin);
    await rm(join(work, "data", "users", "root", "photos", ".allod", "sources"), {
      recursive: true,
      force: true,
    });
    await admin.call("POST", "/api/jobs", {
      libraryId: photos,
      kind: "google-takeout",
      paths: [join(work, "import", "takeout-001.zip")],
    });
    await server.context.idle();
    await server.context.idle();
    const jobs = (await admin.call("GET", "/api/jobs")).data.jobs as {
      kind: string;
      status: string;
    }[];
    expect(jobs[0]).toMatchObject({ kind: "tag-photos", status: "done" });
    expect((await anna.call("GET", "/api/imports/kinds")).data.kinds).not.toContainEqual(
      expect.objectContaining({ id: "tag-photos" }),
    );
    await admin.call("PUT", "/api/admin/settings", { autoTags: false });
  });
});

describe("turning photos", () => {
  it("turns a photo, shows it turned, and keeps the file", async () => {
    const { photos } = await libraries(admin);
    const items = (await admin.call("GET", `/api/photos/${photos}/items?limit=50`)).data.items as {
      path: string;
      kind: string;
    }[];
    const photo = items.find(
      (i) => i.kind === "photo" && i.path.startsWith("library/") && /\.jpe?g$/i.test(i.path),
    );
    if (!photo) throw new Error("no photo to turn");
    const q = `path=${encodeURIComponent(photo.path)}`;
    const before = await admin.call("GET", `/api/photos/${photos}/view?${q}`);
    const turned = await admin.call("POST", `/api/photos/${photos}/rotate`, {
      paths: [photo.path],
      by: 90,
    });
    expect(turned.data).toEqual({ rotation: { [photo.path]: 90 } });
    const item = (await admin.call("GET", `/api/photos/${photos}/item?${q}`)).data.item as {
      rotation?: number;
    };
    expect(item.rotation).toBe(90);
    // The viewer gets the turned preview; the original stays the original.
    const view = await admin.call("GET", `/api/photos/${photos}/view?${q}`);
    expect([view.status, view.headers.get("content-type"), view.data]).toEqual([
      200,
      "image/webp",
      expect.anything(),
    ]);
    expect((await admin.call("GET", `/api/photos/${photos}/thumb?${q}&size=s&r=90`)).status).toBe(
      200,
    );
    expect((await admin.call("GET", `/api/photos/${photos}/file?${q}`)).data).toEqual(before.data);
    expect(
      (await admin.call("POST", `/api/photos/${photos}/rotate`, { paths: [photo.path], by: 45 }))
        .status,
    ).toBe(400);
    await admin.call("POST", `/api/photos/${photos}/rotate`, { paths: [photo.path], by: -90 });
  });
});

describe("chats' pictures in Photos", () => {
  it("shows them tagged by app, out of the timeline until asked, gone with their message", async () => {
    const { photos, messages } = await libraries(anna);
    const dir = join(work, "data", "users", "anna", "messages", "whatsapp", "Eve");
    await mkdir(join(dir, "media"), { recursive: true });
    await writeFile(
      join(dir, "chat.toml"),
      'title = "Eve"\nservice = "whatsapp"\nkind = "direct"\n',
    );
    const sharp = (await import("sharp")).default;
    await sharp({ create: { width: 30, height: 20, channels: 3, background: "#a53" } })
      .jpeg()
      .toFile(join(dir, "media", "IMG-20240501-WA0001.jpg"));
    await writeFile(
      join(dir, "messages.jsonl"),
      `${[
        {
          id: "e1",
          time: "2024-05-01T10:00:00+02:00",
          sender: "Eve",
          text: "look",
          attachments: [
            { file: "media/IMG-20240501-WA0001.jpg", sha256: "x", size: 1, kind: "image" },
          ],
        },
        {
          id: "e2",
          time: "2024-05-01T10:01:00+02:00",
          sender: "Eve",
          attachments: [{ file: "media/STK-1.webp", sha256: "y", size: 1, kind: "sticker" }],
        },
      ]
        .map((m) => JSON.stringify(m))
        .join("\n")}\n`,
    );
    const lib = server.context.state.libraryById(messages);
    if (!lib) throw new Error("no messages library");
    server.context.queueLinkChats(lib);
    await server.context.idle();

    const tagged = (await anna.call("GET", `/api/photos/${photos}/items?tag=whatsapp`)).data
      .items as { path: string; taken: string }[];
    expect(tagged).toHaveLength(1);
    expect(tagged[0]?.path).toBe(
      `linked/messages-${messages}/whatsapp/Eve/media/IMG-20240501-WA0001.jpg`,
    );
    expect(tagged[0]?.taken).toBe("2024-05-01T10:00:00+02:00");
    const path = tagged[0]?.path as string;
    const thumb = await anna.call(
      "GET",
      `/api/photos/${photos}/thumb?path=${encodeURIComponent(path)}&size=s`,
    );
    expect(thumb.status).toBe(200);

    const timeline = async () =>
      (
        (await anna.call("GET", `/api/photos/${photos}/items?area=library`)).data.items as {
          path: string;
        }[]
      ).map((i) => i.path);
    expect(await timeline()).not.toContain(path);
    const shown = await anna.call("PUT", `/api/photos/${photos}/timeline`, { hideTags: [] });
    expect(shown.data).toEqual({ hideTags: [] });
    expect(await timeline()).toContain(path);
    await anna.call("PUT", `/api/photos/${photos}/timeline`, { hideTags: ["whatsapp"] });
    expect(await timeline()).not.toContain(path);
    expect(
      (await anna.call("PUT", `/api/photos/${photos}/timeline`, { hideTags: ["No!"] })).status,
    ).toBe(400);

    // Shared with someone: the owner's chats aren't shown in it, at once; back when unshared.
    const rootId = ((await admin.call("GET", "/api/me")).data.user as { id: number }).id;
    await admin.call("PUT", `/api/admin/libraries/${photos}/members`, {
      userId: rootId,
      role: "read",
    });
    const view = `/api/photos/${photos}/view?path=${encodeURIComponent(path)}`;
    expect((await anna.call("GET", view)).status).toBe(404);
    await server.context.idle();
    expect((await anna.call("GET", `/api/photos/${photos}/items?tag=whatsapp`)).data.items).toEqual(
      [],
    );
    await admin.call("PUT", `/api/admin/libraries/${photos}/members`, {
      userId: rootId,
      role: null,
    });
    await server.context.idle();
    expect(
      (await anna.call("GET", `/api/photos/${photos}/items?tag=whatsapp`)).data.items,
    ).toHaveLength(1);

    // The message deleted in Messages: the picture leaves Photos.
    await anna.call("POST", `/api/messages/${messages}/delete`, {
      folder: "whatsapp/Eve",
      ids: ["e1"],
    });
    await server.context.idle();
    expect((await anna.call("GET", `/api/photos/${photos}/items?tag=whatsapp`)).data.items).toEqual(
      [],
    );
  });
});

describe("hardening", () => {
  it("serves only the web app's own files", async () => {
    const web = join(work, "web");
    await mkdir(join(web, "assets"), { recursive: true });
    await writeFile(join(web, "index.html"), "the app");
    await writeFile(join(web, "assets", "app.js"), "code");
    // A sibling whose name starts like the web folder's.
    await mkdir(join(work, "web-secret"), { recursive: true });
    await writeFile(join(work, "web-secret", "secret.txt"), "secret");
    const other = await serve({
      port: 0,
      host: "127.0.0.1",
      dataDir: join(work, "data"),
      webDir: web,
      log: () => {},
    });
    try {
      const get = async (path: string) => {
        const res = await fetch(`http://127.0.0.1:${other.port}${path}`);
        return { status: res.status, text: await res.text() };
      };
      expect(await get("/assets/app.js")).toEqual({ status: 200, text: "code" });
      expect((await get("/..%2Fweb-secret%2Fsecret.txt")).text).toBe("the app");
      expect((await get("/assets")).text).toBe("the app");
      expect((await get("/%E0%A4%A")).status).toBe(400);
    } finally {
      await other.close();
    }
  });

  it("refuses malformed requests with 400, not 500", async () => {
    const { photos, messages } = await libraries(anna);
    const notObject = await anna.call("POST", "/api/login", null);
    expect(notObject.status).toBe(400);
    expect((await anna.call("GET", `/api/photos/${photos}/items?limit=-5`)).status).toBe(400);
    expect((await anna.call("GET", `/api/photos/${photos}/items?after=nocolon`)).status).toBe(400);
    expect((await anna.call("GET", "/api/photos/%E0%A4%A/summary")).status).toBe(400);
    const outside = await anna.call("PUT", `/api/messages/${messages}/me`, {
      folder: "../../anna",
      me: "x",
    });
    expect(outside.status).toBe(404);
    const missing = await anna.call("DELETE", `/api/messages/${messages}/chat?folder=nope/none`);
    expect(missing.status).toBe(404);
    expect(
      (await admin.call("PUT", "/api/admin/libraries/1/members", { userId: 9999, role: "read" }))
        .status,
    ).toBe(400);
  });

  it("handles edge cases of byte ranges", async () => {
    const { photos } = await libraries(admin);
    const items = (await admin.call("GET", `/api/photos/${photos}/items`)).data.items as {
      path: string;
    }[];
    const url = `/api/photos/${photos}/file?path=${encodeURIComponent(items[0]?.path ?? "")}`;
    const range = (r: string) => admin.call("GET", url, undefined, { range: r });
    expect((await range("bytes=-0")).status).toBe(416);
    expect((await range("bytes=-")).status).toBe(200);
    expect((await range("bytes=0-1,4-5")).status).toBe(200);
    const tail = await range("bytes=-4");
    expect(tail.status).toBe(206);
    expect(tail.data.byteLength).toBe(4);
  });

  it("serves chat attachments so they can't run as pages of the site", async () => {
    const { messages } = await libraries(anna);
    const media = join(work, "data", "users", "anna", "messages", "whatsapp", "Ben", "media");
    await mkdir(media, { recursive: true });
    await writeFile(join(media, "evil.html"), "<script>alert(1)</script>");
    const res = await anna.call(
      "GET",
      `/api/messages/${messages}/media?folder=whatsapp/Ben&file=media/evil.html`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(res.headers.get("content-security-policy")).toMatch(/^sandbox/);
  });

  it("checks upload names, resumes cleanly after a broken chunk, and counts open uploads", async () => {
    expect((await anna.call("POST", "/api/uploads", { name: "..", size: 10 })).status).toBe(400);

    const bytes = Buffer.from("0123456789abcdefghij");
    const created = await anna.call("POST", "/api/uploads", { name: "a.zip", size: bytes.length });
    expect(created.status, JSON.stringify(created.data)).toBe(200);
    const upload = created.data.upload as { id: string };
    const put = (start: number, end: number) =>
      anna.call(
        "PUT",
        `/api/uploads/${upload.id}`,
        new Uint8Array(bytes.subarray(start, end + 1)),
        {
          "content-range": `bytes ${start}-${end}/${bytes.length}`,
        },
      );
    expect((await put(0, 9)).status).toBe(200);
    // A chunk that broke off half-way left bytes behind.
    const path = server.context.state.upload(upload.id)?.path as string;
    const { appendFile, readFile } = await import("node:fs/promises");
    await appendFile(path, "garbage");
    expect((await put(10, 19)).status).toBe(200);
    expect((await readFile(path)).equals(bytes)).toBe(true);

    await anna.call("DELETE", `/api/uploads/${upload.id}`);

    // 50 kB left: two open uploads of 30 kB don't fit.
    const me = (await anna.call("GET", "/api/me")).data as unknown as {
      user: { id: number };
      usedBytes: number;
    };
    const setQuota = (quotaBytes: number) =>
      admin.call("PATCH", `/api/admin/users/${me.user.id}`, { quotaBytes });
    await setQuota(me.usedBytes + 50_000);
    const first = await anna.call("POST", "/api/uploads", { name: "b.zip", size: 30_000 });
    expect(first.status).toBe(200);
    expect((await anna.call("POST", "/api/uploads", { name: "c.zip", size: 30_000 })).status).toBe(
      507,
    );
    await anna.call("DELETE", `/api/uploads/${(first.data.upload as { id: string }).id}`);
    await setQuota(50_000);
  });

  it("takes the pieces of an upload in any order", async () => {
    const bytes = Buffer.from("0123456789abcdefghijklmnopqrstuv");
    const created = await anna.call("POST", "/api/uploads", { name: "d.zip", size: bytes.length });
    const upload = created.data.upload as { id: string };
    const put = (start: number, end: number) =>
      anna.call(
        "PUT",
        `/api/uploads/${upload.id}`,
        new Uint8Array(bytes.subarray(start, end + 1)),
        { "content-range": `bytes ${start}-${end}/${bytes.length}` },
      );
    // The last piece first, then the third: they wait past what is there from the start.
    expect((await put(24, 31)).data.upload).toMatchObject({ received: 0, ahead: [[24, 32]] });
    expect((await put(16, 23)).data.upload).toMatchObject({ received: 0, ahead: [[16, 32]] });
    // One that came already (its answer lost) is taken again without writing.
    expect((await put(16, 23)).status).toBe(200);
    expect((await put(0, 7)).data.upload).toMatchObject({ received: 8, ahead: [[16, 32]] });
    // The gap closes: all there.
    expect((await put(8, 15)).data.upload).toMatchObject({ received: 32, ahead: [] });
    const path = server.context.state.upload(upload.id)?.path as string;
    const { readFile } = await import("node:fs/promises");
    expect((await readFile(path)).equals(bytes)).toBe(true);
    await anna.call("DELETE", `/api/uploads/${upload.id}`);

    // Not further ahead than the server keeps room for.
    const me = (await anna.call("GET", "/api/me")).data as unknown as { user: { id: number } };
    await admin.call("PATCH", `/api/admin/users/${me.user.id}`, { quotaBytes: 2 ** 40 });
    const big = await anna.call("POST", "/api/uploads", { name: "e.zip", size: 512 * 1024 * 1024 });
    const far = await anna.call(
      "PUT",
      `/api/uploads/${(big.data.upload as { id: string }).id}`,
      new Uint8Array(4),
      {
        "content-range": `bytes ${300 * 1024 * 1024}-${300 * 1024 * 1024 + 3}/${512 * 1024 * 1024}`,
      },
    );
    expect(far.status).toBe(409);
    expect(far.data.error).toContain("expected offset 0");
    await anna.call("DELETE", `/api/uploads/${(big.data.upload as { id: string }).id}`);
    await admin.call("PATCH", `/api/admin/users/${me.user.id}`, { quotaBytes: 50_000 });
  });

  it("never stores or shows an import's secret options", async () => {
    const created = await admin.call("POST", "/api/uploads", { name: "backup.zip", size: 4 });
    const upload = created.data.upload as { id: string };
    await admin.call("PUT", `/api/uploads/${upload.id}`, new Uint8Array([1, 2, 3, 4]), {
      "content-range": "bytes 0-3/4",
    });
    const { messages } = await libraries(admin);
    const started = await admin.call("POST", "/api/jobs", {
      libraryId: messages,
      kind: "threema",
      uploads: [upload.id],
      options: { password: "hunter2-secret", me: "Anna" },
    });
    expect(started.status).toBe(200);
    const id = (started.data.job as { id: number }).id;
    await waitForJob(admin, id);
    const listed = await admin.call("GET", "/api/jobs?all=1");
    expect(JSON.stringify(listed.data)).not.toContain("hunter2-secret");
    expect(JSON.stringify(server.context.state.job(id))).not.toContain("hunter2-secret");
    expect(server.context.state.job(id)?.options).toMatchObject({ me: "Anna" });
    await admin.call("DELETE", `/api/uploads/${upload.id}`);
  });

  it("fails a queued job after a restart if it needed a secret", async () => {
    const dataDir = join(work, "restart");
    const first = new Context({ dataDir, runJobs: false, log: () => {} });
    const user = await first.createUser({ username: "bea", password: "long enough" });
    const lib = first.state.librariesFor(user.id).find((l) => l.app === "messages");
    const job = first.state.createJob({
      userId: user.id,
      libraryId: lib?.id as number,
      kind: "threema",
      inputs: ["/nowhere.zip"],
      options: { secrets: ["password"] },
    });
    await first.close();
    const second = new Context({ dataDir, log: () => {} });
    await second.idle();
    expect(second.state.job(job.id)).toMatchObject({ status: "failed" });
    expect(second.state.job(job.id)?.error).toMatch(/start it again/);
    await second.close();
  });

  it("starts an import again that the server stopped during, but not again and again", async () => {
    const dataDir = join(work, "resume");
    const first = new Context({ dataDir, runJobs: false, log: () => {} });
    const user = await first.createUser({ username: "dora", password: "long enough" });
    const lib = first.state.librariesFor(user.id).find((l) => l.app === "photos");
    const drop = join(first.tmpDir(), "drop-resumed");
    await mkdir(join(drop, "Trip"), { recursive: true });
    const sharp = (await import("sharp")).default;
    await sharp({ create: { width: 20, height: 20, channels: 3, background: "#753" } })
      .jpeg()
      .toFile(join(drop, "Trip", "a.jpg"));
    const job = first.state.createJob({
      userId: user.id,
      libraryId: lib?.id as number,
      kind: "files",
      inputs: [join(drop, "Trip")],
      options: { uploads: [], secrets: [], dropDir: drop },
    });
    // It was running when the server stopped (an update).
    first.state.updateJob(job.id, { status: "running", startedAt: new Date().toISOString() });
    const stuck = first.state.createJob({
      userId: user.id,
      libraryId: lib?.id as number,
      kind: "files",
      inputs: ["/nowhere"],
      options: { uploads: [], secrets: [], resumed: 2 },
    });
    first.state.updateJob(stuck.id, { status: "running" });
    await first.close();
    const second = new Context({ dataDir, log: () => {} });
    await second.idle();
    expect(second.state.job(job.id)).toMatchObject({
      status: "done",
      summary: { added: 1 },
      options: { resumed: 1 },
    });
    expect(second.state.job(stuck.id)).toMatchObject({ status: "failed" });
    expect(second.state.job(stuck.id)?.error).toMatch(/again and again/);
    await second.close();
  });

  it("clears scratch space left by a stop, but keeps what queued jobs still need", async () => {
    const dataDir = join(work, "scratch");
    const first = new Context({ dataDir, runJobs: false, log: () => {} });
    const user = await first.createUser({ username: "cleo", password: "long enough" });
    const lib = first.state.librariesFor(user.id).find((l) => l.app === "photos");
    const stale = join(first.tmpDir(), "unpack-stale");
    const drop = join(first.tmpDir(), "drop-kept");
    await mkdir(stale, { recursive: true });
    await mkdir(join(drop, "Trip"), { recursive: true });
    const sharp = (await import("sharp")).default;
    await sharp({ create: { width: 20, height: 20, channels: 3, background: "#357" } })
      .jpeg()
      .toFile(join(drop, "Trip", "a.jpg"));
    const job = first.state.createJob({
      userId: user.id,
      libraryId: lib?.id as number,
      kind: "files",
      inputs: [join(drop, "Trip")],
      options: { uploads: [], secrets: [], dropDir: drop },
    });
    await first.close();
    const second = new Context({ dataDir, log: () => {} });
    await second.idle();
    expect(existsSync(stale)).toBe(false);
    expect(second.state.job(job.id)).toMatchObject({ status: "done", summary: { added: 1 } });
    expect(existsSync(drop)).toBe(false);
    await second.close();
  });

  it("doesn't give a deleted user's libraries to a new user of the same name", async () => {
    const made = await admin.call("POST", "/api/admin/users", {
      username: "temp",
      password: "long enough",
    });
    const id = (made.data.user as { id: number }).id;
    expect((await admin.call("DELETE", `/api/admin/users/${id}`)).status).toBe(200);
    const again = await admin.call("POST", "/api/admin/users", {
      username: "temp",
      password: "long enough",
    });
    expect(again.status).toBe(400);
    const users = (await admin.call("GET", "/api/admin/users")).data.users as {
      username: string;
    }[];
    expect(users.map((u) => u.username)).not.toContain("temp");
  });
});

describe("encrypted chats", () => {
  it("encrypts the Messages archive; the server reads it only while it holds the key", async () => {
    // Anna's archive (signing in someone new would meet the guessing limit of an earlier test).
    const cara = anna;
    await admin.call("PATCH", "/api/admin/users/2", { quotaBytes: null });
    const { keyPairFromWords, lockIdentity, newRecoveryWords } = await import("@allod/seal");
    const pair = await keyPairFromWords(newRecoveryWords());
    const locked = await lockIdentity(pair.identity, "a long passphrase", { workFactor: 10 });
    await cara.call("PUT", "/api/keys", {
      recipient: pair.recipient,
      identity: Buffer.from(locked).toString("base64"),
    });
    const { messages } = await libraries(cara);
    const root = join(work, "data", "users", "anna", "messages");
    const dir = join(root, "whatsapp", "Dora");
    await mkdir(join(dir, "media"), { recursive: true });
    await writeFile(
      join(dir, "chat.toml"),
      'title = "Dora"\nservice = "whatsapp"\nkind = "direct"\n',
    );
    await writeFile(join(dir, "media", "IMG-7.jpg"), "picture of the harbour");
    await writeFile(
      join(dir, "messages.jsonl"),
      `${JSON.stringify({
        id: "d1",
        time: "2024-05-01T10:00:00Z",
        sender: "Dora",
        text: "the harbour at dawn",
        attachments: [{ file: "media/IMG-7.jpg", sha256: "ab", size: 22, kind: "image" }],
      })}\n`,
    );
    const on = await cara.call("POST", `/api/messages/${messages}/encryption`, {
      everything: true,
    });
    expect(on.data).toMatchObject({ everything: true });
    await server.context.idle();
    expect((await cara.call("GET", `/api/messages/${messages}/encryption`)).data).toMatchObject({
      plain: 0,
      open: false,
    });
    const shut = (await cara.call("GET", `/api/messages/${messages}/chats`)).data.chats as {
      folder: string;
      locked?: boolean;
      title: string;
    }[];
    expect(shut.every((c) => c.locked && c.title === "")).toBe(true);
    expect(shut.some((c) => c.folder.includes("Dora"))).toBe(false);
    const first = encodeURIComponent(shut[0]?.folder as string);
    expect((await cara.call("GET", `/api/messages/${messages}/chat?folder=${first}`)).status).toBe(
      423,
    );
    expect(
      (await cara.call("GET", `/api/messages/${messages}/search?q=harbour`)).data.hits,
    ).toEqual([]);

    await cara.call("POST", "/api/keys/session", { identity: pair.identity });
    const open = (await cara.call("GET", `/api/messages/${messages}/chats`)).data.chats as {
      folder: string;
      title: string;
    }[];
    const dora = open.find((c) => c.title === "Dora");
    expect(dora).toMatchObject({ encrypted: true, count: 1 });
    const folder = encodeURIComponent(dora?.folder as string);
    const chat = await cara.call("GET", `/api/messages/${messages}/chat?folder=${folder}`);
    const media = (chat.data.messages as { attachments: { file: string; name: string }[] }[])[0]
      ?.attachments[0] as { file: string; name: string };
    expect(media.name).toBe("IMG-7.jpg");
    const got = await cara.call(
      "GET",
      `/api/messages/${messages}/media?folder=${folder}&file=${encodeURIComponent(media.file)}`,
    );
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(got.data).toString()).toBe("picture of the harbour");
    expect(
      (await cara.call("GET", `/api/messages/${messages}/search?q=harbour`)).data.hits,
    ).toHaveLength(1);
    expect((await cara.call("GET", "/api/search?q=harbour")).data.messages).toHaveLength(1);
    // The chat's media as a zip, decrypted on the way.
    const offer = await cara.call("POST", `/api/messages/${messages}/zip`, {
      folders: [dora?.folder],
      name: "Dora",
    });
    const zip = await cara.call("GET", String(offer.data.url));
    expect(zip.headers.get("content-disposition")).toContain("Dora.zip");
    const zipped = Buffer.from(zip.data);
    expect(zipped.includes(Buffer.from("IMG-7.jpg"))).toBe(true);
    expect(zipped.includes(Buffer.from("picture of the harbour"))).toBe(true);
    await cara.call("DELETE", "/api/keys/session");
    expect((await cara.call("GET", `/api/messages/${messages}/chat?folder=${folder}`)).status).toBe(
      423,
    );
  });
});

describe("share links to albums", () => {
  it("shares an album's photos by link, and nothing else of the library", async () => {
    const { photos } = await libraries(admin);
    const made = await admin.call("POST", "/api/shares", {
      libraryId: photos,
      album: "Garden",
    });
    expect(made.status).toBe(200);
    const token = String(made.data.url).slice(3);
    const guest = new Client();
    const page = await guest.call("GET", `/api/public/${token}`);
    expect(page.data).toMatchObject({ kind: "album", title: "Garden" });
    const items = page.data.items as { path: string }[];
    expect(items).toHaveLength(1);
    const file = await guest.call(
      "GET",
      `/api/public/${token}/file?path=${encodeURIComponent(items[0]?.path as string)}`,
    );
    expect(file.status).toBe(200);
    // A photo of the library that isn't in the album isn't opened.
    const all = (await admin.call("GET", `/api/photos/${photos}/items?area=library`)).data
      .items as { path: string }[];
    const outside = all.find((i) => i.path !== items[0]?.path);
    expect(
      (
        await guest.call(
          "GET",
          `/api/public/${token}/file?path=${encodeURIComponent(outside?.path as string)}`,
        )
      ).status,
    ).toBe(404);
    const zip = await guest.call("GET", `/api/public/${token}/zip`);
    expect(zip.headers.get("content-type")).toBe("application/zip");
  });
});
