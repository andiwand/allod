// Better copies and tags: the same picture as an original and as a smaller re-encode (as Google's
// "storage saver" makes them), in both orders; an unclear pair; the user's answers; model scores.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { ExifTool } from "exiftool-vendored";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  better,
  dhash,
  hamming,
  isMono,
  isPhone,
  metaTags,
  onItsSide,
  onlyResized,
  PhotoLibrary,
  parseXmp,
  pictureHash,
} from "../src/index.ts";

let work: string;
let root: string;
let library: PhotoLibrary;
const exiftool = new ExifTool();
const images: Record<string, Buffer> = {};

/** A landscape-like test picture with EXIF, as `width`×`height` JPEG of the given quality. */
async function picture(
  width: number,
  height: number,
  quality: number,
  exif: Record<string, string>,
) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f6c38a"/><stop offset="1" stop-color="#5b3a52"/></linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#g)"/>
    <circle cx="${width * 0.3}" cy="${height * 0.3}" r="${height * 0.12}" fill="#fff6e0"/>
    <polygon points="0,${height} ${width * 0.4},${height * 0.55} ${width * 0.7},${height * 0.75} ${width},${height * 0.5} ${width},${height}" fill="#2f2640"/>
  </svg>`;
  const path = join(work, `${width}x${height}-${quality}.jpg`);
  await writeFile(path, await sharp(Buffer.from(svg)).jpeg({ quality }).toBuffer());
  // biome-ignore lint/suspicious/noExplicitAny: plain tag names
  await exiftool.write(path, exif as any, { writeArgs: ["-overwrite_original"] });
  return readFile(path);
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-copies-"));
  const date = { DateTimeOriginal: "2024:05:01 14:30:12", OffsetTimeOriginal: "+02:00" };
  images.original = await picture(1600, 1200, 92, {
    ...date,
    Make: "Apple",
    Model: "iPhone 15 Pro",
  });
  images.saver = await picture(800, 600, 70, { ...date, Make: "Apple", Model: "iPhone 15 Pro" });
  images.twin = await picture(1600, 1200, 90, date);
  // The camera's file on its side, turned by its orientation (shown 1200×1600), as Canon writes it;
  // `saver` is then Google's copy of it with the turn lost.
  images.sideways = await picture(1600, 1200, 92, {
    ...date,
    Make: "Canon",
    Model: "Canon EOS 500D",
    Orientation: "Rotate 90 CW",
  });
  // Another picture of the same moment, upright: the same scene drawn tall.
  images.tall = await picture(600, 800, 70, date);
  // A bit smaller: not 40 % fewer pixels, so not clearly worse by size alone.
  images.smaller = await picture(1400, 1050, 90, date);
  // The same picture in black and white, as an app's filter makes it (details kept).
  images.mono = await sharp(images.original as Buffer)
    .greyscale()
    .jpeg({ quality: 92 })
    .withMetadata()
    .toBuffer();
});

beforeEach(async () => {
  root = await mkdtemp(join(work, "lib-"));
  await writeFile(join(root, "allod.toml"), '[layout]\ndefault_timezone = "Europe/Vienna"\n');
  library = await PhotoLibrary.open(root);
});

afterEach(async () => {
  await library.close();
});

afterAll(async () => {
  await exiftool.end();
  await rm(work, { recursive: true, force: true });
});

async function add(name: keyof typeof images, source: string, album?: string) {
  const file = await library.stage(Readable.from([images[name] as Buffer]));
  const [r] = await library.ingest(
    {
      members: [
        {
          role: "original",
          file,
          hints: { originalName: `${name}.jpg`, ...(album ? { albums: [{ path: album }] } : {}) },
        },
      ],
    },
    source,
  );
  return r;
}

const read = async (path: string) => parseXmp(await readFile(join(root, `${path}.xmp`), "utf8"));
const deleted = async () =>
  (await readFile(join(root, "deleted.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { sha256: string; supersededBy?: string });

describe("the same picture twice", () => {
  it("knows the same picture with its details rewritten, as Google Photos gives it back", async () => {
    // A comment put in front of the details changes the file, not the picture.
    const original = images.original as Buffer;
    const comment = Buffer.from([0xff, 0xfe, 0x00, 0x08, ...Buffer.from("Google")]);
    images.rewritten = Buffer.concat([original.subarray(0, 2), comment, original.subarray(2)]);
    const path = (name: string) => join(work, `${name}-hash.jpg`);
    await writeFile(path("original"), original);
    await writeFile(path("rewritten"), images.rewritten);
    await writeFile(path("saver"), images.saver as Buffer);
    expect(await pictureHash(path("rewritten"))).toBe(await pictureHash(path("original")));
    expect(await pictureHash(path("saver"))).not.toBe(await pictureHash(path("original")));
    // The Adobe block (how the colours are coded) counts, wherever it stands.
    const adobe = Buffer.from([
      0xff,
      0xee,
      0x00,
      0x0e,
      ...Buffer.from("Adobe"),
      0,
      100,
      0,
      0,
      0,
      0,
      1,
    ]);
    const dqt = original.indexOf(Buffer.from([0xff, 0xdb]));
    const dqtEnd = dqt + 2 + original.readUInt16BE(dqt + 2);
    const before = Buffer.concat([original.subarray(0, dqt), adobe, original.subarray(dqt)]);
    const after = Buffer.concat([original.subarray(0, dqtEnd), adobe, original.subarray(dqtEnd)]);
    await writeFile(path("before"), before);
    await writeFile(path("after"), after);
    expect(await pictureHash(path("before"))).toBe(await pictureHash(path("after")));
    expect(await pictureHash(path("before"))).not.toBe(await pictureHash(path("original")));

    const first = await add("original", "files");
    const again = await add("rewritten", "google-takeout", "Trip");
    expect(again?.status).toBe("duplicate");
    expect(again?.path).toBe(first?.path);
    expect(library.items()).toHaveLength(1);
    expect(library.questions().duplicates).toEqual([]);
    const kept = await read(first?.path as string);
    expect(kept.albums).toContain("Trip");
    expect(kept.provenance.map((p) => p.source)).toEqual(["files", "google-takeout"]);
  });

  it("folds such copies that came in before into one, when it looks for copies", async () => {
    const first = await add("original", "files");
    const path = first?.path as string;
    // As an older import left it: a second file beside it, with its own sidecar.
    const copy = path.replace(/\.jpg$/, "_2.jpg");
    await writeFile(join(root, copy), images.rewritten as Buffer);
    const { createHash } = await import("node:crypto");
    const record = await read(path);
    record.sha256 = createHash("sha256")
      .update(images.rewritten as Buffer)
      .digest("hex");
    record.provenance = [{ source: "google-takeout", at: "2099-01-01T00:00:00Z" }];
    record.albums = ["Trip"];
    const { formatXmp } = await import("../src/index.ts");
    await writeFile(join(root, `${copy}.xmp`), formatXmp(record));
    await library.rebuildIndex();
    expect(library.items().map((i) => i.path)).toEqual([path]);
    expect(library.questions().duplicates).toEqual([]);
    expect((await read(path)).albums).toContain("Trip");
    expect((await deleted()).at(-1)).toMatchObject({ sha256: record.sha256 });
  });

  it("tells a resized copy from another picture of the same moment", async () => {
    const path = async (name: string, bytes: Buffer) => {
      const file = join(work, `${name}-resized.jpg`);
      await writeFile(file, bytes);
      return file;
    };
    const big = {
      path: "a.jpg",
      width: 1600,
      height: 1200,
      bytes: 1,
      file: await path("big", images.original as Buffer),
    };
    const small = {
      path: "b.jpg",
      width: 800,
      height: 600,
      bytes: 1,
      file: await path("small", images.saver as Buffer),
    };
    expect(await onlyResized(big, small)).toBe(true);
    // The same size: not a resize, whatever else it is.
    expect(await onlyResized(big, { ...big, path: "c.jpg" })).toBe(false);
    // Something moved, as in a burst.
    const moved = await sharp(images.saver as Buffer)
      .composite([
        {
          input: { create: { width: 300, height: 200, channels: 3, background: "#ffffff" } },
          left: 400,
          top: 300,
        },
      ])
      .jpeg()
      .toBuffer();
    expect(await onlyResized(big, { ...small, file: await path("moved", moved) })).toBe(false);
  });

  it("keeps the larger copy of a picture that is only resized, without asking", async () => {
    const first = await add("smaller", "google-takeout", "Italy");
    const second = await add("original", "phone");
    expect(second?.status).toBe("replaced");
    expect(library.item(first?.path as string)).toBeUndefined();
    expect((await read(second?.path as string)).albums).toEqual(["Italy"]);
    expect(library.questions().duplicates).toEqual([]);
  });

  it("keeps the larger copy when it finds resized copies that came in before", async () => {
    const first = await add("original", "files");
    const path = first?.path as string;
    // As an older import left it: a smaller copy beside it, with its own sidecar.
    const copy = path.replace(/\.jpg$/, "_2.jpg");
    await writeFile(join(root, copy), images.saver as Buffer);
    const { createHash } = await import("node:crypto");
    const record = await read(path);
    record.sha256 = createHash("sha256")
      .update(images.saver as Buffer)
      .digest("hex");
    record.width = 800;
    record.height = 600;
    record.provenance = [{ source: "google-takeout", at: "2099-01-01T00:00:00Z" }];
    record.albums = ["Trip"];
    const { formatXmp } = await import("../src/index.ts");
    await writeFile(join(root, `${copy}.xmp`), formatXmp(record));
    await library.rebuildIndex();
    expect(library.items().map((i) => i.path)).toEqual([path]);
    expect(library.questions().duplicates).toEqual([]);
    expect((await read(path)).albums).toContain("Trip");
    expect((await deleted()).at(-1)).toMatchObject({ sha256: record.sha256 });
  });

  it("asks only about copies still there after it folded a resized one", async () => {
    await add("twin", "camera-roll");
    const first = await add("original", "files");
    const path = first?.path as string;
    const copy = path.replace(/\.jpg$/, "_2.jpg");
    await writeFile(join(root, copy), images.saver as Buffer);
    const { createHash } = await import("node:crypto");
    const record = await read(path);
    record.sha256 = createHash("sha256")
      .update(images.saver as Buffer)
      .digest("hex");
    record.width = 800;
    record.height = 600;
    record.provenance = [{ source: "google-takeout", at: "2099-01-01T00:00:00Z" }];
    const { formatXmp } = await import("../src/index.ts");
    await writeFile(join(root, `${copy}.xmp`), formatXmp(record));
    await library.rebuildIndex();
    const paths = new Set(library.items().map((i) => i.path));
    expect(paths.has(copy)).toBe(false);
    const questions = library.questions().duplicates;
    expect(questions).toHaveLength(1);
    for (const q of questions) expect([paths.has(q.a), paths.has(q.b)]).toEqual([true, true]);
  });

  it("recognises it by its look, and tells which copy is better", async () => {
    const a = (await dhash(images.original as Buffer)) as string;
    const b = (await dhash(images.saver as Buffer)) as string;
    expect(hamming(a, b)).toBeLessThanOrEqual(6);
    expect(
      better(
        { path: "a.heic", width: 4000, height: 3000, bytes: 3e6, device: "x" },
        { path: "b.jpg", width: 2000, height: 1500, bytes: 5e5 },
      ),
    ).toBe("a");
    expect(
      better(
        { path: "a.jpg", width: 4000, height: 3000, bytes: 1e6 },
        { path: "b.jpg", width: 4000, height: 3000, bytes: 1.1e6 },
      ),
    ).toBe("unsure");
    expect(
      better(
        { path: "a.jpg", width: 4000, height: 3000, bytes: 1e6 },
        { path: "b.heic", width: 4000, height: 3000, bytes: 8e5, device: "iPhone" },
      ),
    ).toBe("b");
  });

  it("keeps the original when a re-encode comes later, with what the re-encode knew", async () => {
    const first = await add("original", "phone");
    expect(first?.status).toBe("added");
    const second = await add("saver", "google-takeout", "Italy");
    expect(second).toMatchObject({ status: "worse", path: first?.path });
    const kept = await read(first?.path as string);
    expect(kept.albums).toEqual(["Italy"]);
    expect(kept.provenance.map((p) => p.source)).toEqual(["phone", "google-takeout"]);
    const gone = await deleted();
    expect(gone).toHaveLength(1);
    expect(gone[0]?.supersededBy).toBe(kept.sha256);
    expect(library.questions().duplicates).toEqual([]);
  });

  it("puts the original in the re-encode's place when the original comes later", async () => {
    const first = await add("saver", "google-takeout", "Italy");
    const second = await add("original", "phone");
    expect(second?.status).toBe("replaced");
    expect(library.item(first?.path as string)).toBeUndefined();
    const kept = await read(second?.path as string);
    expect(kept.albums).toEqual(["Italy"]);
    expect(kept.width).toBe(1600);
    // The album shows the original now; the re-encode stays out of later imports.
    expect(library.items({ album: "Italy" }).map((i) => i.path)).toEqual([second?.path]);
    expect((await add("saver", "google-takeout"))?.status).toBe("deleted");
  });

  it("asks when it can't tell, and remembers the answer", async () => {
    await add("twin", "camera-roll");
    await add("original", "phone");
    const [q] = library.questions().duplicates;
    expect(q).toBeDefined();
    await library.answerDuplicate(q?.key as string, "both");
    expect(library.questions().duplicates).toEqual([]);
    expect(await library.scanCopies()).toBe(0);
    expect((await read(q?.a as string)).notSame).toHaveLength(1);
  });

  it("answers all at once: as versions, or Allod's pick where it has one", async () => {
    await add("twin", "camera-roll");
    await add("original", "phone");
    expect(library.summary().questions).toBe(1);
    // Allod can't tell this pair apart: its pick leaves it asked.
    expect(await library.answerAllDuplicates("suggested")).toBe(0);
    expect(library.questions().duplicates).toHaveLength(1);
    expect(await library.answerAllDuplicates("stack")).toBe(1);
    expect(library.questions().duplicates).toEqual([]);
    expect(library.items({})).toHaveLength(2);
    expect(library.items({ primaryOnly: true })).toHaveLength(1);
  });

  it("finds copies again after a rebuild, without replacing anything", async () => {
    await add("twin", "camera-roll");
    await add("original", "phone");
    await rm(join(root, ".allod", "index.sqlite"));
    await library.rebuildIndex();
    const questions = library.questions().duplicates;
    expect(questions).toHaveLength(1);
    const [q] = questions;
    await library.answerDuplicate(q?.key as string, "a");
    expect(library.items({}).map((i) => i.path)).toEqual([q?.a]);
  });
});

describe("the same picture on its side", () => {
  it("knows a shape on its side", () => {
    expect(onItsSide({ width: 1200, height: 1600 }, { width: 800, height: 600 })).toBe(true);
    expect(onItsSide({ width: 1600, height: 1200 }, { width: 800, height: 600 })).toBe(false);
    expect(onItsSide({ width: 1000, height: 1000 }, { width: 500, height: 500 })).toBe(false);
    expect(onItsSide({ width: 1200, height: 1600 }, {})).toBe(false);
  });

  it("puts the camera's original in the place of Google's copy that lost its turn", async () => {
    const first = await add("saver", "google-takeout", "Italy");
    const second = await add("sideways", "files");
    expect(second?.status).toBe("replaced");
    expect(library.items().map((i) => i.path)).toEqual([second?.path]);
    const kept = await read(second?.path as string);
    expect(kept.albums).toEqual(["Italy"]);
    expect([kept.width, kept.height]).toEqual([1200, 1600]);
    expect((await deleted()).at(-1)?.supersededBy).toBe(kept.sha256);
    expect(library.item(first?.path as string)).toBeUndefined();
    expect(library.questions().duplicates).toEqual([]);
  });

  it("keeps the original when Google's copy comes later", async () => {
    const first = await add("sideways", "files");
    const second = await add("saver", "google-takeout", "Italy");
    expect(second).toMatchObject({ status: "worse", path: first?.path });
    expect(library.items()).toHaveLength(1);
    expect((await read(first?.path as string)).albums).toEqual(["Italy"]);
  });

  it("folds such copies that came in before, when it looks for copies", async () => {
    const first = await add("sideways", "files");
    const path = first?.path as string;
    // As an older import left it: Google's copy beside it, with its own sidecar.
    const copy = path.replace(/\.jpg$/, "_2.jpg");
    await writeFile(join(root, copy), images.saver as Buffer);
    const { createHash } = await import("node:crypto");
    const record = await read(path);
    record.sha256 = createHash("sha256")
      .update(images.saver as Buffer)
      .digest("hex");
    record.width = 800;
    record.height = 600;
    record.phash = (await dhash(images.saver as Buffer)) as string;
    delete record.device;
    record.provenance = [{ source: "google-takeout", at: "2099-01-01T00:00:00Z" }];
    record.albums = ["Trip"];
    const { formatXmp } = await import("../src/index.ts");
    await writeFile(join(root, `${copy}.xmp`), formatXmp(record));
    await library.rebuildIndex();
    expect(library.items().map((i) => i.path)).toEqual([path]);
    expect(library.questions().duplicates).toEqual([]);
    expect((await read(path)).albums).toContain("Trip");
    expect((await deleted()).at(-1)).toMatchObject({ sha256: record.sha256 });
  });

  it("leaves another picture of the same moment alone, though its shape is turned", async () => {
    await add("original", "phone");
    const second = await add("tall", "files");
    expect(second?.status).toBe("added");
    expect(library.items()).toHaveLength(2);
    expect(library.questions().duplicates).toEqual([]);
  });
});

describe("versions of one picture", () => {
  it("stacks a black and white version with its colour one, without asking", async () => {
    expect(await isMono(images.mono as Buffer)).toBe(true);
    expect(await isMono(images.original as Buffer)).toBe(false);
    const colour = await add("original", "phone");
    const mono = await add("mono", "phone");
    expect(mono?.status).toBe("added");
    expect(library.questions().duplicates).toEqual([]);
    const shown = library.items({ primaryOnly: true });
    expect(shown.map((i) => i.path)).toEqual([colour?.path]);
    expect(shown[0]?.stackSize).toBe(2);
    const stack = library.stackOf(library.item(colour?.path as string) as never);
    expect(stack.map((i) => i.path)).toEqual([colour?.path, mono?.path]);
    expect((await read(mono?.path as string)).mono).toBe(true);
    // A rebuilt index finds the stack in the sidecars, and asks nothing about it.
    await rm(join(root, ".allod", "index.sqlite"));
    await library.rebuildIndex();
    expect(library.items({ primaryOnly: true })).toHaveLength(1);
    expect(library.questions().duplicates).toEqual([]);
  });

  it("keeps both as versions when asked, and keeps the stack right when one goes", async () => {
    await add("twin", "camera-roll");
    await add("original", "phone");
    const [q] = library.questions().duplicates;
    await library.answerDuplicate(q?.key as string, "stack");
    expect(library.questions().duplicates).toEqual([]);
    expect(library.items({ primaryOnly: true })).toHaveLength(1);
    // Another one on top, then one taken out: two single photos again.
    await library.setCover(q?.b as string);
    expect(library.items({ primaryOnly: true }).map((i) => i.path)).toEqual([q?.b]);
    await library.unstack(q?.a as string);
    expect(library.items({ primaryOnly: true })).toHaveLength(2);
    expect(library.item(q?.b as string)?.stack).toBeUndefined();
    // Stacked again, and the cover deleted: the other one is a single photo, not hidden.
    await library.stack([q?.a as string], q?.b as string);
    await library.delete(q?.b as string);
    expect(library.items({ primaryOnly: true }).map((i) => i.path)).toEqual([q?.a]);
    expect(library.item(q?.a as string)?.stack).toBeUndefined();
  });

  it("gives a better copy the worse one's place in its stack", async () => {
    await add("twin", "camera-roll");
    await add("original", "phone");
    const [q] = library.questions().duplicates;
    await library.answerDuplicate(q?.key as string, "stack");
    const mono = await add("mono", "phone");
    const cover = library.stackOf(library.item(mono?.path as string) as never)[0]?.path;
    const colour = [q?.a, q?.b].find((p) => p !== cover);
    // The keeper a single photo, the worse copy the cover of a stack.
    await library.unstack(colour as string);
    expect(library.stackOf(library.item(mono?.path as string) as never)).toHaveLength(2);
    await library.supersede(cover as string, colour as string);
    const shown = library.items({ primaryOnly: true });
    expect(shown.map((i) => [i.path, i.stackSize])).toEqual([[colour, 2]]);
  });

  it("keeps a stack in the gallery when its cover's file is gone", async () => {
    await add("twin", "camera-roll");
    await add("original", "phone");
    const [q] = library.questions().duplicates;
    await library.answerDuplicate(q?.key as string, "stack");
    const cover = library.items({ primaryOnly: true })[0]?.path as string;
    await rm(join(root, cover));
    await rm(join(root, ".allod", "index.sqlite"));
    await library.rebuildIndex();
    expect(library.items({ primaryOnly: true }).map((i) => i.path)).toEqual([
      cover === q?.a ? q?.b : q?.a,
    ]);
  });
});

describe("dates the user gives", () => {
  it("dates undated photos, moves them into place, and keeps their albums", async () => {
    const undated = await sharp({
      create: { width: 64, height: 48, channels: 3, background: "#3a6" },
    })
      .jpeg()
      .toBuffer();
    images.undated = undated;
    const r = await add("undated", "phone", "Garden");
    expect(r?.path).toMatch(/^library\/undated\//);
    expect(library.summary().areas.undated).toBe(1);
    const [moved] = await library.setDate([r?.path as string], "2016-07-12T14:30");
    expect(moved).toBe("library/2016/2016-07/2016-07-12_143000.jpg");
    const record = await read(moved as string);
    expect(record).toMatchObject({ dateConfidence: "user", dateSource: "user" });
    expect(record.taken).toBe("2016-07-12T14:30:00+02:00");
    expect(library.summary().areas.undated ?? 0).toBe(0);
    // The album still shows it (its link is the same file).
    expect(library.items({ album: "Garden" }).map((i) => i.path)).toEqual([moved]);
    await expect(library.setDate([moved as string], "tomorrow")).rejects.toThrow(/date/);
  });
});

describe("tags", () => {
  it("gives tags from the camera, the origin and the kind", () => {
    expect(isPhone("Apple iPhone 15 Pro")).toBe(true);
    expect(isPhone("SM-G991B")).toBe(true);
    expect(isPhone("Canon EOS R6")).toBe(false);
    expect(metaTags({ device: "Google Pixel 8", origin: "camera", kind: "photo" })).toEqual([
      "phone",
    ]);
    expect(metaTags({ device: "Canon EOS R6", origin: "camera", kind: "video" })).toEqual([
      "camera",
      "video",
    ]);
    expect(metaTags({ origin: "download", kind: "photo" })).toEqual(["internet"]);
  });

  it("takes a model's sure tags, asks about the unsure ones, and keeps the answers", async () => {
    const r = await add("original", "phone");
    const path = r?.path as string;
    expect((await read(path)).tags).toEqual(["phone"]);
    expect(library.unscored().map((i) => i.path)).toEqual([path]);

    await library.setModelTags(path, { landscape: 0.82, animal: 0.31, meme: 0.05 });
    expect((await read(path)).tags).toEqual(["phone", "landscape"]);
    expect(library.questions().tags.map((i) => [i.path, i.asks])).toEqual([[path, ["animal"]]]);
    expect(library.unscored()).toEqual([]);
    expect(library.items({ tag: "landscape" }).map((i) => i.path)).toEqual([path]);

    await library.answerTag(path, "animal", false);
    await library.answerTag(path, "landscape", false);
    expect(library.questions().tags).toEqual([]);
    // Rejected tags never come back, even when a model is sure later.
    await library.setModelTags(path, { landscape: 0.95 });
    expect((await read(path)).tags).toEqual(["phone"]);
    expect(library.summary().tags).toEqual([{ name: "phone", count: 1 }]);
  });

  it("asks about one tag for many photos, and takes the answers at once", async () => {
    const a = (await add("original", "phone"))?.path as string;
    const b = (await add("twin", "camera-roll"))?.path as string;
    await library.setModelTags(a, { animal: 0.31, food: 0.3 });
    await library.setModelTags(b, { animal: 0.4 });
    expect(library.questions().tagCounts).toEqual([
      { tag: "animal", count: 2 },
      { tag: "food", count: 1 },
    ]);
    expect(library.summary().tagChecks).toBe(2);
    expect(library.questions("food").tags.map((i) => i.path)).toEqual([a]);
    await library.answerTags("animal", [
      { path: a, fits: false },
      { path: b, fits: true },
    ]);
    expect(library.questions().tagCounts).toEqual([{ tag: "food", count: 1 }]);
    expect((await read(b)).tags).toContain("animal");
    expect((await read(a)).tagsRejected).toEqual(["animal"]);
  });
});
