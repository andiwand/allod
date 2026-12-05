import { mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  formatXmp,
  type ItemMember,
  PhotoLibrary,
  type PhotoRecord,
  parseXmp,
  type Role,
  type SourceTime,
} from "../src/index.ts";

// The smallest valid baseline JPEG (1×1 pixel); bytes after its end make each one unique.
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);
const TAKEN: SourceTime = {
  epochMs: Date.UTC(2024, 4, 1, 12, 30, 12),
  source: "takeout",
  confidence: "medium",
};

let work: string;
let root: string;
let library: PhotoLibrary;

beforeEach(async () => {
  work ??= await mkdtemp(join(tmpdir(), "allod-library-"));
  root = await mkdtemp(join(work, "lib-"));
  await writeFile(join(root, "allod.toml"), '[layout]\ndefault_timezone = "Europe/Vienna"\n');
  library = await PhotoLibrary.open(root);
});

afterEach(async () => {
  await library.close();
});

afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

async function member(
  name: string,
  id: string,
  role: Role = "original",
  albums: string[] = [],
): Promise<ItemMember> {
  const file = await library.stage(Readable.from([Buffer.concat([JPEG, Buffer.from(id)])]));
  return {
    role,
    file,
    hints: {
      originalName: name,
      time: { ...TAKEN },
      albums: albums.map((path) => ({ path })),
    },
  };
}

async function sidecar(path: string): Promise<PhotoRecord> {
  return parseXmp(await readFile(join(root, `${path}.xmp`), "utf8"));
}

const DIR = "library/2024/2024-05";

describe("the library", () => {
  it("gives a second group with the same name the next base, for all its files", async () => {
    await library.ingest({ members: [await member("a.jpg", "a")] }, "test");
    const results = await library.ingest(
      { members: [await member("b.jpg", "b"), await member("b.mov", "bv", "live-video")] },
      "test",
    );
    expect(results.map((r) => r.path)).toEqual([
      `${DIR}/2024-05-01_143012_2.jpg`,
      `${DIR}/2024-05-01_143012_2.mov`,
    ]);
    expect((await sidecar(`${DIR}/2024-05-01_143012_2.mov`)).pair).toBe("2024-05-01_143012_2");
    expect(await readdir(join(root, ".allod/tmp"))).toEqual([]);
  });

  it("never overwrites a file it does not know", async () => {
    await mkdir(join(root, DIR), { recursive: true });
    await writeFile(join(root, DIR, "2024-05-01_143012.jpg"), "not mine");
    const results = await library.ingest(
      { members: [await member("a.jpg", "a"), await member("a.mov", "av", "live-video")] },
      "test",
    );
    expect(results.map((r) => r.path)).toEqual([
      `${DIR}/2024-05-01_143012_2.jpg`,
      `${DIR}/2024-05-01_143012_2.mov`,
    ]);
    expect(await readFile(join(root, DIR, "2024-05-01_143012.jpg"), "utf8")).toBe("not mine");
  });

  it("pairs a file that comes later with the one imported before", async () => {
    const photo = await member("a.jpg", "a");
    photo.hints.time = {
      epochMs: Date.UTC(2024, 4, 1, 12, 30, 12),
      source: "source",
      confidence: "high",
    };
    await library.ingest({ members: [photo] }, "test");
    const video = await member("a.mov", "av", "live-video");
    delete video.hints.time;
    const results = await library.ingest({ members: [await member("a.jpg", "a"), video] }, "test");
    expect(results.map((r) => [r.status, r.path])).toEqual([
      ["duplicate", `${DIR}/2024-05-01_143012.jpg`],
      ["added", `${DIR}/2024-05-01_143012.mov`],
    ]);
    expect((await sidecar(`${DIR}/2024-05-01_143012.jpg`)).pair).toBe("2024-05-01_143012");
    // The video has no time of its own: it takes the photo's.
    expect(await sidecar(`${DIR}/2024-05-01_143012.mov`)).toMatchObject({
      pair: "2024-05-01_143012",
      dateConfidence: "high",
      taken: "2024-05-01T14:30:12+02:00",
    });
  });

  it("does not pull a duplicate from elsewhere into a pair", async () => {
    await library.ingest({ members: [await member("x.jpg", "shared")] }, "test");
    const other = await member("y.jpg", "y");
    other.hints.time = { ...TAKEN, epochMs: TAKEN.epochMs + 3_600_000 };
    await library.ingest(
      { members: [other, await member("y.mov", "shared", "live-video")] },
      "test",
    );
    expect((await sidecar(`${DIR}/2024-05-01_143012.jpg`)).pair).toBeUndefined();
  });

  it("deletes for good, album links and copies too, and keeps the content out", async () => {
    const [added] = await library.ingest(
      { members: [await member("a.jpg", "a", "original", ["Trip"])] },
      "test",
    );
    const path = added?.path ?? "";
    // A sync tool turned the link into a copy; the next import makes it a link again.
    const linked = join(root, "albums/Trip/2024-05-01_143012.jpg");
    const bytes = await readFile(linked);
    await unlink(linked);
    await writeFile(linked, bytes);
    await library.ingest({ members: [await member("a.jpg", "a", "original", ["Trip"])] }, "test");
    expect((await stat(linked)).ino).toBe((await stat(join(root, path))).ino);
    // And a copy under another name in another album the sidecar knows.
    await mkdir(join(root, "albums/Other"), { recursive: true });
    await writeFile(join(root, "albums/Other/copy.jpg"), bytes);
    const record = await sidecar(path);
    record.albums.push("Other");
    await writeFile(join(root, `${path}.xmp`), formatXmp(record));

    expect(await library.delete(path, { by: "anna" })).toEqual([path]);
    expect(await readdir(join(root, "albums/Trip"))).toEqual([".album.toml"]);
    expect(await readdir(join(root, "albums/Other"))).toEqual([]);
    expect(library.items()).toEqual([]);
    const deleted = JSON.parse(await readFile(join(root, "deleted.jsonl"), "utf8"));
    expect(deleted).toMatchObject({ path, originalName: "a.jpg", by: "anna" });

    // The photo stays out; its Live Photo video comes in on its own.
    const results = await library.ingest(
      { members: [await member("a.jpg", "a"), await member("a.mov", "av", "live-video")] },
      "test",
    );
    expect(results.map((r) => r.status)).toEqual(["deleted", "added"]);
    expect(await readdir(join(root, ".allod/tmp"))).toEqual([]);
  });

  it("shows one file per pair, and a pair's last file when the others are gone", async () => {
    await library.ingest(
      {
        members: [
          await member("a.jpg", "a"),
          await member("a-edited.jpg", "ae", "edited"),
          await member("a.mov", "av", "live-video"),
        ],
      },
      "test",
    );
    const primary = () => library.items({ primaryOnly: true }).map((i) => i.path);
    expect(primary()).toEqual([`${DIR}/2024-05-01_143012.jpg`]);
    const photo = library.item(`${DIR}/2024-05-01_143012.jpg`);
    expect(photo && library.pairOf(photo).map((i) => i.path)).toEqual([
      `${DIR}/2024-05-01_143012.mov`,
      `${DIR}/2024-05-01_143012_edited.jpg`,
    ]);
    await library.delete(`${DIR}/2024-05-01_143012.jpg`);
    expect(primary()).toEqual([`${DIR}/2024-05-01_143012_edited.jpg`]);
    await library.delete(`${DIR}/2024-05-01_143012_edited.jpg`);
    expect(primary()).toEqual([`${DIR}/2024-05-01_143012.mov`]);
    expect(library.summary().areas).toEqual({ library: 1 });
  });

  it("refuses paths outside the library but not names starting with two dots", () => {
    expect(library.resolve("library/..foo.jpg")).toBe(join(root, "library/..foo.jpg"));
    expect(() => library.resolve("../x")).toThrow();
    expect(() => library.resolve("library/../../x")).toThrow();
    expect(() => library.resolve("a\0b")).toThrow();
  });

  it("fills {source} in the template", async () => {
    await library.close();
    await writeFile(join(root, "allod.toml"), '[layout]\nlibrary = "{source}/{original}"\n');
    library = await PhotoLibrary.open(root);
    const [r] = await library.ingest({ members: [await member("a.jpg", "a")] }, "my-phone");
    expect(r?.path).toBe("library/my-phone/a.jpg");
  });

  it("rebuilds its index without files that are gone", async () => {
    await library.ingest({ members: [await member("a.jpg", "a")] }, "test");
    await library.ingest({ members: [await member("b.jpg", "b")] }, "test");
    await rm(join(root, DIR, "2024-05-01_143012_2.jpg"));
    expect(await library.rebuildIndex()).toBe(1);
    expect(library.items().map((i) => i.path)).toEqual([`${DIR}/2024-05-01_143012.jpg`]);
    expect(library.stats()).toEqual({ files: 1, areas: { library: 1 } });
  });

  it("dates photos again by their names when their EXIF date is far off", async () => {
    // As an earlier Allod left a photo whose camera wrote one fixed date into its EXIF.
    const [r] = await library.ingest(
      {
        members: [
          await member("IMG_20120625_131226.jpg", "a"),
          await member("IMG_20120625_131226.mov", "av", "live-video"),
        ],
      },
      "test",
    );
    const old = r?.path as string;
    for (const path of [old, old.replace(/\.jpg$/, ".mov")]) {
      const record = await sidecar(path);
      record.taken = "2002-12-08T12:00:00+01:00";
      record.dateSource = "exif";
      record.dateConfidence = "high";
      await writeFile(join(root, `${path}.xmp`), formatXmp(record));
    }
    await library.rebuildIndex();
    expect(library.items().map((i) => i.path)).toEqual([
      "library/2012/2012-06/2012-06-25_131226.mov",
      "library/2012/2012-06/2012-06-25_131226.jpg",
    ]);
    expect(await sidecar("library/2012/2012-06/2012-06-25_131226.jpg")).toMatchObject({
      taken: "2012-06-25T13:12:26+02:00",
      dateSource: "filename",
      dateConfidence: "medium",
    });
    expect(await sidecar("library/2012/2012-06/2012-06-25_131226.mov")).toMatchObject({
      taken: "2012-06-25T13:12:26+02:00",
      pair: "2012-06-25_131226",
    });
  });
});
