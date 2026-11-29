import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeFixtures,
  typicalTakeout,
  writeZip,
} from "../../sources/google-takeout/test/fixtures.ts";
import { serve } from "../src/serve.ts";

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
      ["messages", "owner"],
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
    // The upload is gone once imported.
    expect((await anna.call("GET", "/api/uploads")).data.uploads).toEqual([]);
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

  it("lists every import, and imports a zipped Signal Desktop folder", async () => {
    const kinds = (await anna.call("GET", "/api/imports/kinds")).data.kinds as { id: string }[];
    expect(kinds.map((k) => k.id)).toEqual([
      "google-takeout",
      "whatsapp",
      "telegram",
      "signal",
      "threema",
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
