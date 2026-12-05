// One search across the apps: files by name and document text, photo albums by name.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serve } from "../src/serve.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];
let cookie = "";

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-search-"));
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
  // biome-ignore lint/suspicious/noExplicitAny: test data
  return { status: res.status, data: (await res.json()) as any };
}

async function upload(name: string, bytes: Uint8Array, folder?: string): Promise<string> {
  const made = await call("POST", "/api/uploads", {
    name,
    size: bytes.length,
    ...(folder ? { folder } : {}),
  });
  const id = made.data.upload.id as string;
  await call("PUT", `/api/uploads/${id}`, undefined, bytes, {
    "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
  });
  return id;
}

it("finds files by name and by what documents say, and albums by name", async () => {
  const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
  await call("POST", "/api/setup", {
    code,
    username: "anna",
    password: "long enough",
    displayName: "Anna",
  });
  const me = (await call("GET", "/api/me")).data;
  const files = me.libraries.find((l: { app: string }) => l.app === "files").id;
  const photos = me.libraries.find((l: { app: string }) => l.app === "photos").id;
  const enc = new TextEncoder();
  for (const [name, text] of [
    ["Tax return 2024.txt", "Deductions for the home office"],
    ["notes.md", "Call the plumber about the boiler"],
  ] as const) {
    const id = await upload(name, enc.encode(text));
    await call("POST", `/api/files/${files}/upload`, { path: "", uploads: [id] });
  }
  const sharp = (await import("sharp")).default;
  const jpeg = new Uint8Array(
    await sharp({ create: { width: 20, height: 20, channels: 3, background: "#456" } })
      .jpeg()
      .toBuffer(),
  );
  const job = await call("POST", "/api/jobs", {
    libraryId: photos,
    kind: "files",
    uploads: [await upload("a.jpg", jpeg, "Boiler room")],
  });
  expect(job.status).toBe(200);
  await server.context.idle();

  const r = (await call("GET", `/api/search?q=${encodeURIComponent("boiler")}`)).data;
  expect(r.files[0].hits.map((h: { name: string }) => h.name)).toEqual(["notes.md"]);
  expect(r.files[0].hits[0].snippet).toContain("«boiler»");
  expect(r.photos[0].albums.map((a: { title: string }) => a.title)).toEqual(["Boiler room"]);
  const tax = (await call("GET", "/api/search?q=tax")).data;
  expect(tax.files[0].hits.map((h: { name: string }) => h.name)).toEqual(["Tax return 2024.txt"]);
  // A new file shows at once: Files tells the index.
  const id = await upload("taxi receipts.txt", enc.encode("Fare"));
  await call("POST", `/api/files/${files}/upload`, { path: "", uploads: [id] });
  const again = (await call("GET", "/api/search?q=tax")).data;
  expect(again.files[0].hits.map((h: { name: string }) => h.name).sort()).toEqual([
    "Tax return 2024.txt",
    "taxi receipts.txt",
  ]);
  expect((await call("GET", "/api/search?q=")).data).toEqual({
    q: "",
    photos: [],
    mail: [],
    messages: [],
    files: [],
    notes: [],
    calendar: [],
    contacts: [],
  });
});

it("saves changes made in a document's page, only where the file may be changed", async () => {
  const me = (await call("GET", "/api/me")).data;
  const files = me.libraries.find((l: { app: string }) => l.app === "files").id;
  const none = JSON.stringify({ version: 3, ops: [] });
  // Not a document; no changes; no such file.
  expect(
    (await call("POST", `/api/files/${files}/doc/save`, { path: "taxi receipts.txt" })).status,
  ).toBe(400);
  expect(
    (await call("POST", `/api/files/${files}/doc/save`, { path: "nope.odt", operations: none }))
      .status,
  ).toBe(404);
  const saved = await call("POST", `/api/files/${files}/doc/save`, {
    path: "taxi receipts.txt",
    operations: none,
  });
  expect(saved.status).toBe(200);
  // The page in edit mode says it is editing.
  const page = await fetch(
    `${base}/api/files/${files}/doc?path=${encodeURIComponent("Tax return 2024.txt")}&edit=1`,
    {
      headers: { cookie },
    },
  );
  expect(await page.text()).toContain(`"editing":true`);
});

it("writes marks made in a pdf's page into it", async () => {
  const me = (await call("GET", "/api/me")).data;
  const files = me.libraries.find((l: { app: string }) => l.app === "files").id;
  const stream = "BT /F1 24 Tf 72 720 Td (Marked) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let text = "%PDF-1.4\n";
  const at: number[] = [];
  objects.forEach((o, i) => {
    at.push(text.length);
    text += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const n of at) text += `${String(n).padStart(10, "0")} 00000 n \n`;
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const id = await upload("form.pdf", new TextEncoder().encode(text));
  await call("POST", `/api/files/${files}/upload`, { path: "", uploads: [id] });
  const page = await fetch(`${base}/api/files/${files}/doc?path=form.pdf`, { headers: { cookie } });
  expect(await page.text()).toContain(`"annotatable":true`);
  const marks = JSON.stringify({ version: 1, annotations: [] });
  const saved = await call("POST", `/api/files/${files}/doc/save`, {
    path: "form.pdf",
    annotations: marks,
  });
  expect(saved.status).toBe(200);
  const broken = await call("POST", `/api/files/${files}/doc/save`, {
    path: "form.pdf",
    annotations: "not json",
  });
  expect(broken.status).toBe(400);
});
