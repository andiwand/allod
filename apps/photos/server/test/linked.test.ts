// Files another app keeps (a chat's pictures in the Messages archive): shown where they are,
// nothing written there; dated by when they were sent; out of the timeline by their tag; a
// picture the library has already is shown once; one deleted here stays out.

import { copyFile, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import sharp from "sharp";
import { afterAll, beforeEach, expect, it } from "vitest";
import { type LinkedFile, PhotoLibrary } from "../src/index.ts";

let work: string;
let chats: string;
let root: string;
let library: PhotoLibrary;

async function picture(path: string, seed: number) {
  await mkdir(join(path, ".."), { recursive: true });
  await sharp({
    create: {
      width: 50 + seed,
      height: 40,
      channels: 3,
      background: { r: seed * 30, g: 90, b: 60 },
    },
  })
    .jpeg()
    .toFile(path);
}

const sent = (iso: string) => ({
  epochMs: Date.parse(iso),
  zone: "Europe/Vienna",
  source: "source" as const,
  confidence: "medium" as const,
});

const FILES: LinkedFile[] = [
  {
    rel: "whatsapp/Anna/media/IMG-20240501-WA0003.jpg",
    time: sent("2024-05-01T14:30:12+02:00"),
    tags: ["whatsapp"],
    description: "From Anna",
  },
  {
    rel: "whatsapp/Family/media/IMG-20240602-WA0001.jpg",
    time: sent("2024-06-02T09:00:00+02:00"),
    tags: ["whatsapp"],
  },
];

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-linked-"));
  chats = join(work, "messages");
  root = join(work, "photos");
  await picture(join(chats, FILES[0]?.rel as string), 1);
  await picture(join(chats, FILES[1]?.rel as string), 2);
  library = await PhotoLibrary.open(root, { linked: { "messages-1": chats } });
});

afterAll(async () => {
  await library?.close();
});

it("shows a chat's pictures where they are, dated when sent, out of the timeline", async () => {
  const before = await readdir(chats, { recursive: true });
  const summary = await library.scanLinked("messages-1", FILES);
  expect(summary).toMatchObject({ added: 2, copies: 0 });
  expect(await readdir(chats, { recursive: true })).toEqual(before);

  const all = library.items({ tag: "whatsapp" });
  expect(all.map((i) => i.path).sort()).toEqual(
    FILES.map((f) => `linked/messages-1/${f.rel}`).sort(),
  );
  const anna = all.find((i) => i.path.includes("Anna"));
  expect(anna?.taken).toBe("2024-05-01T14:30:12+02:00");
  const record = await library.record(anna?.path as string);
  expect(record).toMatchObject({ origin: "messenger", description: "From Anna" });

  // Out of the timeline by default, and not counted there; found by their tag.
  expect(library.items({ area: "library" })).toEqual([]);
  const s = library.summary();
  expect(s.areas.library ?? 0).toBe(0);
  expect(s.years).toEqual([]);
  expect(s.tags).toContainEqual({ name: "whatsapp", count: 2 });
  expect(s.hiddenTags).toContain("whatsapp");

  // Shown in the timeline once the tag isn't hidden.
  await library.setHiddenTags([]);
  expect(library.items({ area: "library" })).toHaveLength(2);
  expect(library.summary().years).toEqual([{ year: 2024, count: 2 }]);

  // The file is served from where the chat keeps it.
  expect(library.resolve(anna?.path as string)).toBe(join(chats, FILES[0]?.rel as string));
  expect(() => library.resolve("linked/messages-1/../../etc/passwd")).toThrow();
  expect(() => library.resolve("linked/nope/x.jpg")).toThrow();
});

it("keeps the hidden tags in allod.toml", async () => {
  await library.setHiddenTags(["whatsapp", "meme"]);
  await library.close();
  library = await PhotoLibrary.open(root, { linked: { "messages-1": chats } });
  expect(library.hiddenTags).toEqual(["whatsapp", "meme"]);
});

it("hides a deleted one for good, leaves the chat's file, and follows what the chat no longer has", async () => {
  await library.scanLinked("messages-1", FILES);
  const path = `linked/messages-1/${FILES[0]?.rel}`;
  expect(library.writable(path, await library.record(path))).toBe(false);
  await library.delete(path);
  expect(library.item(path)).toBeUndefined();
  expect(await readdir(join(chats, "whatsapp/Anna/media"))).toHaveLength(1);
  expect(await library.scanLinked("messages-1", FILES)).toMatchObject({ added: 0, hidden: 1 });

  // The chat no longer lists one: it leaves the gallery.
  expect(await library.scanLinked("messages-1", [FILES[0] as LinkedFile])).toMatchObject({
    gone: 1,
  });
  expect(library.items({ tag: "whatsapp" })).toEqual([]);
});

it("shows a picture once when the library has it already, and after a rebuild", async () => {
  await library.scanLinked("messages-1", FILES);
  // The same bytes in a second chat (forwarded): once.
  const again = "whatsapp/Ben/media/IMG-20240501-WA0009.jpg";
  await mkdir(join(chats, "whatsapp/Ben/media"), { recursive: true });
  await copyFile(join(chats, FILES[0]?.rel as string), join(chats, again));
  const summary = await library.scanLinked("messages-1", [
    ...FILES,
    { rel: again, tags: ["whatsapp"] },
  ]);
  expect(summary.copies).toBe(1);
  expect(library.items({ tag: "whatsapp" })).toHaveLength(2);

  expect(await library.rebuildIndex()).toBe(2);
  expect(library.items({ tag: "whatsapp" })).toHaveLength(2);
});

it("keeps its own copy of a picture imported after a chat had it, and drops the chat's", async () => {
  await library.scanLinked("messages-1", FILES);
  const linked = `linked/messages-1/${FILES[0]?.rel}`;
  const file = await library.stage(
    Readable.from([await readFile(join(chats, FILES[0]?.rel as string))]),
  );
  const [r] = await library.ingest(
    { members: [{ role: "original", file, hints: { originalName: "IMG-20240501-WA0003.jpg" } }] },
    "phone",
  );
  expect(r?.status).toBe("added");
  expect(r?.path?.startsWith("linked/")).toBe(false);
  expect(library.item(linked)).toBeUndefined();
  // Looking at the chat again, or rebuilding, shows it once: from the library.
  expect(await library.scanLinked("messages-1", FILES)).toMatchObject({ copies: 1, added: 0 });
  expect(await library.rebuildIndex()).toBe(2);
  const all = [...library.items({ tag: "whatsapp" }), ...library.items({ area: "received" })];
  expect(all.filter((i) => i.sha256 === library.item(r?.path as string)?.sha256)).toHaveLength(1);
});

it("keeps its own copy over a chat's when only the details differ", async () => {
  // A chat's picture with a camera date, and the same picture from elsewhere, details rewritten.
  const { ExifTool } = await import("exiftool-vendored");
  const exiftool = new ExifTool();
  const chat = join(chats, FILES[0]?.rel as string);
  // A picture with something in it (a flat one has no fingerprint to compare).
  await sharp({
    create: {
      width: 120,
      height: 80,
      channels: 3,
      background: "#000",
      noise: { type: "gaussian", mean: 128, sigma: 60 },
    },
  })
    .jpeg()
    .toFile(chat);
  await exiftool.write(chat, { DateTimeOriginal: "2024:04:30 10:00:00" } as never, {
    writeArgs: ["-overwrite_original"],
  });
  await exiftool.end();
  await library.scanLinked("messages-1", FILES);
  const linked = `linked/messages-1/${FILES[0]?.rel}`;
  expect(library.item(linked)).toBeDefined();
  const bytes = await readFile(chat);
  const comment = Buffer.from([0xff, 0xfe, 0x00, 0x06, ...Buffer.from("Gpho")]);
  const rewritten = Buffer.concat([bytes.subarray(0, 2), comment, bytes.subarray(2)]);
  await writeFile(join(work, "rewritten.jpg"), rewritten);
  const file = await library.stage(Readable.from([rewritten]));
  const [r] = await library.ingest(
    { members: [{ role: "original", file, hints: { originalName: "DSC_0001.jpg" } }] },
    "phone",
  );
  expect(r?.status).toBe("added");
  expect(r?.path?.startsWith("library/")).toBe(true);
  expect(library.item(linked)).toBeUndefined();
  expect(library.item(r?.path as string)).toBeDefined();
  // The chat keeps its file.
  expect(await readFile(chat)).toEqual(bytes);
});
