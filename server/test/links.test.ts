// Imports from a link: the server fetches the file itself into an upload, which is then
// detected and imported like a dropped one. Only public addresses; web pages and sign-in
// pages are refused; a dropped connection goes on from where it was.

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import yazl from "yazl";
import {
  directLink,
  dispositionName,
  LinkError,
  openLink,
  publicAddress,
  safeName,
} from "../src/links.ts";
import { serve } from "../src/serve.ts";

describe("links", () => {
  it("tells public addresses from the server's own network", () => {
    for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700::1111", "64:ff9b::808:808"])
      expect(publicAddress(a)).toBe(true);
    for (const a of [
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.100.1.1",
      "0.0.0.0",
      "::1",
      "::",
      "fd00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:192.168.0.1",
      "::ffff:7f00:1",
      "::7f00:1",
      "64:ff9b::a00:1",
      "64:ff9b::192.168.1.1",
      "64:ff9b:1::1",
      "not an address",
    ])
      expect(publicAddress(a)).toBe(false);
  });

  it("turns sharing pages into downloads", () => {
    expect(directLink("https://drive.google.com/file/d/AbC-1_x/view?usp=sharing").href).toBe(
      "https://drive.usercontent.google.com/download?id=AbC-1_x&export=download&confirm=t",
    );
    expect(directLink("https://drive.google.com/open?id=AbC").searchParams.get("id")).toBe("AbC");
    const dropbox = directLink("https://www.dropbox.com/scl/fi/x/a.zip?rlkey=k&dl=0");
    expect(dropbox.searchParams.get("dl")).toBe("1");
    expect(dropbox.searchParams.get("rlkey")).toBe("k");
    expect(directLink("https://example.com/a.zip").href).toBe("https://example.com/a.zip");
    expect(() => directLink("ftp://example.com/a.zip")).toThrow(LinkError);
    expect(() => directLink("not a link")).toThrow(LinkError);
    expect(() => directLink("https://me:pw@example.com/a.zip")).toThrow(LinkError);
  });

  it("reads the file name a server gives", () => {
    expect(dispositionName('attachment; filename="takeout-001.zip"')).toBe("takeout-001.zip");
    expect(dispositionName("attachment; filename*=UTF-8''F%C3%BCr%20Anna.zip")).toBe(
      "Für Anna.zip",
    );
    expect(dispositionName("attachment; filename=plain.tgz; size=3")).toBe("plain.tgz");
    expect(dispositionName("inline")).toBeUndefined();
    expect(safeName("evil\nname/../x.zip")).toBe("evil_name_.._x.zip");
    expect(safeName("..")).toBe("download");
  });

  it("refuses the server's own network, also by name", async () => {
    await expect(openLink(new URL("http://127.0.0.1:9/x.zip"))).rejects.toThrow(
      /server's own network/,
    );
    await expect(openLink(new URL("http://localhost:9/x.zip"))).rejects.toThrow(
      /server's own network/,
    );
  });
});

// ---------- against the server ----------

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
let files: Server;
let filesBase: string;
const logs: string[] = [];
let cookie = "";
let chat: Buffer;
/** The next answer for /drop.zip breaks off half-way (once). */
let dropOnce = true;
let rangesAsked: string[] = [];

async function zipOf(entries: Record<string, string>): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const [name, text] of Object.entries(entries)) zip.addBuffer(Buffer.from(text), name);
  zip.end();
  const chunks: Buffer[] = [];
  for await (const c of zip.outputStream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-links-"));
  chat = await zipOf({
    "_chat.txt": "[01.05.24, 14:30:15] Ben: Hello Anna\n[13.05.24, 09:00:00] Anna: Hi Ben",
  });
  // A web server with files on it, as a download link leads to.
  files = createServer((req, res) => {
    const url = req.url ?? "";
    if (url === "/chat.zip") {
      res.writeHead(200, {
        "content-type": "application/zip",
        "content-length": chat.length,
        "content-disposition": 'attachment; filename="WhatsApp Chat - Ben.zip"',
      });
      return res.end(chat);
    }
    if (url === "/go") {
      res.writeHead(302, { location: "/chat.zip" });
      return res.end();
    }
    if (url === "/export.php") {
      // No length, no name: told by its first bytes.
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.write(chat.subarray(0, 10));
      return res.end(chat.subarray(10));
    }
    if (url === "/drop.zip") {
      rangesAsked.push(String(req.headers.range ?? ""));
      const from = Number(/bytes=(\d+)-/.exec(String(req.headers.range ?? ""))?.[1] ?? 0);
      const rest = chat.subarray(from);
      res.writeHead(from ? 206 : 200, {
        "content-type": "application/zip",
        "accept-ranges": "bytes",
        etag: '"v1"',
        "content-length": rest.length,
        ...(from ? { "content-range": `bytes ${from}-${chat.length - 1}/${chat.length}` } : {}),
      });
      if (dropOnce) {
        dropOnce = false;
        res.write(rest.subarray(0, 20));
        setTimeout(() => res.destroy(), 20);
        return;
      }
      return res.end(rest);
    }
    if (url === "/slow.zip") {
      // A byte every 20 ms: slow enough to pause in the middle.
      const from = Number(/bytes=(\d+)-/.exec(String(req.headers.range ?? ""))?.[1] ?? 0);
      rangesAsked.push(String(req.headers.range ?? ""));
      res.writeHead(from ? 206 : 200, {
        "content-type": "application/zip",
        "accept-ranges": "bytes",
        "content-length": chat.length - from,
        ...(from ? { "content-range": `bytes ${from}-${chat.length - 1}/${chat.length}` } : {}),
      });
      if (from) return res.end(chat.subarray(from));
      let at = 0;
      const t = setInterval(() => {
        if (res.destroyed || at >= chat.length) {
          clearInterval(t);
          return res.end();
        }
        res.write(chat.subarray(at, at + 1));
        at++;
      }, 20);
      res.on("close", () => clearInterval(t));
      return;
    }
    if (url === "/nowhere") {
      res.writeHead(302);
      return res.end();
    }
    if (url === "/page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end("<html>Click to download</html>");
    }
    if (url === "/signin") {
      res.writeHead(302, { location: "https://accounts.google.com/ServiceLogin" });
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => files.listen(0, "127.0.0.1", r));
  filesBase = `http://127.0.0.1:${(files.address() as { port: number }).port}`;
  server = await serve({
    port: 0,
    host: "127.0.0.1",
    dataDir: join(work, "data"),
    // The test's web server is on this machine.
    localLinks: true,
    vision: {
      model: "fake",
      look: async () => ({ scores: {}, vector: new Float32Array(8) }),
      text: async () => new Float32Array(8),
    },
    webDir: join(work, "no-web"),
    log: (line) => logs.push(line),
  });
  base = `http://127.0.0.1:${server.port}`;
  const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
  await call("POST", "/api/setup", { code, username: "anna", password: "long enough" });
});

afterAll(async () => {
  await server.close();
  await new Promise((r) => files.close(r));
  await rm(work, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: unknown) {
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
  // biome-ignore lint/suspicious/noExplicitAny: test data
  const data: any = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

interface UploadView {
  id: string;
  name: string;
  size: number;
  received: number;
  url: string | null;
  error: string | null;
  fetching: boolean;
  path?: string;
}

/** Waits until the server has fetched (or given up on) an upload's link. */
async function fetched(id: string): Promise<UploadView> {
  for (let i = 0; i < 200; i++) {
    const uploads = (await call("GET", "/api/uploads")).data.uploads as UploadView[];
    const upload = uploads.find((u) => u.id === id);
    if (upload && !upload.fetching) return upload;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the link never came in");
}

describe("fetching links on the server", () => {
  it("fetches a link into an upload, which is detected and imported", async () => {
    const res = await call("POST", "/api/uploads/link", { url: `${filesBase}/go` });
    expect(res.status).toBe(200);
    expect(res.data.upload).toMatchObject({ name: "WhatsApp Chat - Ben.zip", size: chat.length });
    // Where it is on the server isn't told.
    expect(res.data.upload.path).toBeUndefined();
    const upload = await fetched(res.data.upload.id);
    expect(upload).toMatchObject({ received: chat.length, error: null });

    const found = await call("POST", "/api/imports/detect", { uploads: [upload.id] });
    expect(found.data.groups).toMatchObject([{ kind: "whatsapp", uploads: [upload.id] }]);
    const me = await call("GET", "/api/me");
    const messages = me.data.libraries.find((l: { app: string }) => l.app === "messages").id;
    const job = await call("POST", "/api/jobs", {
      libraryId: messages,
      kind: "whatsapp",
      uploads: [upload.id],
    });
    expect(job.status).toBe(200);
    await server.context.idle();
    const chats = await call("GET", `/api/messages/${messages}/chats`);
    expect(chats.data.chats).toMatchObject([{ title: "Ben", count: 2 }]);
    // Kept a week after the import, out of the batch.
    expect((await call("GET", "/api/uploads")).data.uploads).toMatchObject([
      { id: upload.id, doneAt: expect.any(String), expiresAt: expect.any(String) },
    ]);
    await call("DELETE", `/api/uploads/${upload.id}`);
  });

  it("names a file without a name by what it is", async () => {
    const res = await call("POST", "/api/uploads/link", { url: `${filesBase}/export.php` });
    // Size unknown until it is all there.
    expect(res.data.upload).toMatchObject({ name: "export.php", size: 0 });
    const upload = await fetched(res.data.upload.id);
    expect(upload).toMatchObject({ name: "export.php.zip", size: chat.length, error: null });
    const found = await call("POST", "/api/imports/detect", { uploads: [upload.id] });
    expect(found.data.groups[0]?.kind).toBe("whatsapp");
    await call("DELETE", `/api/uploads/${upload.id}`);
  });

  it("goes on from where it was when the connection drops", async () => {
    rangesAsked = [];
    const res = await call("POST", "/api/uploads/link", { url: `${filesBase}/drop.zip` });
    const upload = await fetched(res.data.upload.id);
    expect(upload).toMatchObject({ received: chat.length, size: chat.length, error: null });
    expect(rangesAsked).toEqual(["", "bytes=20-"]);
    const found = await call("POST", "/api/imports/detect", { uploads: [upload.id] });
    expect(found.data.groups[0]?.kind).toBe("whatsapp");
    await call("DELETE", `/api/uploads/${upload.id}`);
  }, 20_000);

  it("pauses a link, and goes on from where it was", async () => {
    rangesAsked = [];
    const res = await call("POST", "/api/uploads/link", { url: `${filesBase}/slow.zip` });
    const id = res.data.upload.id as string;
    await new Promise((r) => setTimeout(r, 1300));
    const paused = await call("POST", `/api/uploads/${id}/pause`);
    expect(paused.data.upload).toMatchObject({ paused: true, fetching: false, error: null });
    expect(paused.data.upload.received).toBeGreaterThan(0);
    expect(paused.data.upload.received).toBeLessThan(chat.length);
    const resumed = await call("POST", `/api/uploads/${id}/retry`);
    expect(resumed.data.upload).toMatchObject({ paused: false });
    const upload = await fetched(id);
    expect(upload).toMatchObject({ received: chat.length, error: null, paused: false });
    expect(rangesAsked[0]).toBe("");
    expect(rangesAsked[1]).toMatch(/^bytes=\d+-$/);
    const found = await call("POST", "/api/imports/detect", { uploads: [id] });
    expect(found.data.groups[0]?.kind).toBe("whatsapp");
    await call("DELETE", `/api/uploads/${id}`);
  });

  it("says right away what's wrong with a link", async () => {
    const page = await call("POST", "/api/uploads/link", { url: `${filesBase}/page` });
    expect(page.status).toBe(400);
    expect(page.data.error).toMatch(/web page, not a file/);
    const signin = await call("POST", "/api/uploads/link", { url: `${filesBase}/signin` });
    expect(signin.data.error).toMatch(/needs signing in/);
    const missing = await call("POST", "/api/uploads/link", { url: `${filesBase}/nothing` });
    expect(missing.data.error).toMatch(/nothing at this link/);
    const nowhere = await call("POST", "/api/uploads/link", { url: `${filesBase}/nowhere` });
    expect(nowhere.data.error).toMatch(/without saying where/);
    const bad = await call("POST", "/api/uploads/link", { url: "file:///etc/passwd" });
    expect(bad.data.error).toMatch(/only http/);
    // Nothing is kept of a link that was refused.
    expect((await call("GET", "/api/uploads")).data.uploads).toEqual([]);
  });

  it("doesn't take pieces from the browser for a link", async () => {
    const res = await call("POST", "/api/uploads/link", { url: `${filesBase}/chat.zip` });
    await fetched(res.data.upload.id);
    const put = await fetch(`${base}/api/uploads/${res.data.upload.id}`, {
      method: "PUT",
      headers: { "x-allod": "1", cookie, "content-range": "bytes 0-0/1" },
      body: new Uint8Array(1),
    });
    expect(put.status).toBe(409);
    await call("DELETE", `/api/uploads/${res.data.upload.id}`);
  });
});
