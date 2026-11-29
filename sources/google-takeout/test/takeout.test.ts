import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PhotoLibrary, parseXmp } from "@allod/photos-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importTakeout, matchSidecars, parseMediaName } from "../src/index.ts";
import {
  closeFixtures,
  LONG_NAME,
  split,
  type TakeoutFiles,
  typicalTakeout,
  writeFolder,
  writeTgz,
  writeZip,
} from "./fixtures.ts";

let files: TakeoutFiles;
let work: string;

beforeAll(async () => {
  files = await typicalTakeout();
  work = await mkdtemp(join(tmpdir(), "allod-takeout-"));
});

afterAll(async () => {
  await closeFixtures();
  await rm(work, { recursive: true, force: true });
});

async function newLibrary(name: string): Promise<string> {
  const root = join(work, name);
  await import("node:fs/promises").then((fs) => fs.mkdir(root, { recursive: true }));
  await writeFile(join(root, "allod.toml"), '[layout]\ndefault_timezone = "Europe/Vienna"\n');
  return root;
}

async function tree(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== ".allod") await walk(path);
      } else out.push(relative(root, path));
    }
  }
  await walk(root);
  return out.sort();
}

async function sidecarOf(root: string, path: string) {
  return parseXmp(await readFile(join(root, `${path}.xmp`), "utf8"));
}

async function run(root: string, parts: string[]) {
  const library = await PhotoLibrary.open(root);
  try {
    return await importTakeout(library, parts);
  } finally {
    await library.close();
  }
}

const EXPECTED_TREE = [
  "albums/Italy 2024/.album.toml",
  "albums/Italy 2024/2024-05-01_143012.jpg",
  "albums/Italy 2024/2024-05-01_143012.mp4",
  "allod.toml",
  "library/2024/2024-05/2024-05-01_143012.jpg",
  "library/2024/2024-05/2024-05-01_143012.jpg.xmp",
  "library/2024/2024-05/2024-05-01_143012.mp4",
  "library/2024/2024-05/2024-05-01_143012.mp4.xmp",
  "library/2024/2024-05/2024-05-02_090000.jpg",
  "library/2024/2024-05/2024-05-02_090000.jpg.xmp",
  "library/2024/2024-05/2024-05-02_090000_edited.jpg",
  "library/2024/2024-05/2024-05-02_090000_edited.jpg.xmp",
  "library/2024/2024-06/2024-06-01_100000.jpg",
  "library/2024/2024-06/2024-06-01_100000.jpg.xmp",
  "library/2024/2024-06/2024-06-02_100000.jpg",
  "library/2024/2024-06/2024-06-02_100000.jpg.xmp",
  "library/2024/2024-07/2024-07-10_182000.jpg",
  "library/2024/2024-07/2024-07-10_182000.jpg.xmp",
  "library/undated/scan_0001.jpg",
  "library/undated/scan_0001.jpg.xmp",
  "received/messenger/2024/2024-03/2024-03-01_120000.jpg",
  "received/messenger/2024/2024-03/2024-03-01_120000.jpg.xmp",
];

describe("importing a Takeout folder", () => {
  let root: string;
  let summary: Awaited<ReturnType<typeof run>>;

  beforeAll(async () => {
    const takeout = await writeFolder(files, join(work, "takeout-folder"));
    root = await newLibrary("lib-folder");
    summary = await run(root, [takeout]);
  });

  it("lays out the library by the template", async () => {
    expect(await tree(root)).toEqual(EXPECTED_TREE);
  });

  it("reports what happened", () => {
    expect(summary).toMatchObject({
      mediaFiles: 11,
      added: 9,
      duplicates: 2,
      trashed: 1,
      undated: 1,
      received: 1,
      albums: ["Italy 2024"],
      errors: [],
    });
  });

  it("keeps a Live Photo together and merges Google's metadata", async () => {
    const photo = await sidecarOf(root, "library/2024/2024-05/2024-05-01_143012.jpg");
    expect(photo).toMatchObject({
      originalName: "IMG_1001.JPG",
      taken: "2024-05-01T14:30:12+02:00",
      dateSource: "exif",
      dateConfidence: "high",
      origin: "camera",
      role: "original",
      pair: "2024-05-01_143012",
      device: "Apple iPhone 15 Pro",
      rating: 5,
      subjects: ["Anna"],
      albums: ["Italy 2024"],
    });
    expect(photo.gps?.latitude).toBeCloseTo(45.4408, 4);
    expect(photo.provenance).toHaveLength(1);
    expect(photo.provenance[0]).toMatchObject({ source: "google-takeout", id: "AF1QipLive" });

    const video = await sidecarOf(root, "library/2024/2024-05/2024-05-01_143012.mp4");
    expect(video).toMatchObject({
      role: "live-video",
      pair: "2024-05-01_143012",
      dateSource: "quicktime",
      taken: "2024-05-01T14:30:12+02:00",
    });
  });

  it("makes albums out of hard links, not copies", async () => {
    for (const ext of ["jpg", "mp4"]) {
      const a = await stat(join(root, `library/2024/2024-05/2024-05-01_143012.${ext}`));
      const b = await stat(join(root, `albums/Italy 2024/2024-05-01_143012.${ext}`));
      expect(b.ino).toBe(a.ino);
      expect(a.nlink).toBe(2);
    }
    const album = await readFile(join(root, "albums/Italy 2024/.album.toml"), "utf8");
    expect(album).toContain('description = "Summer by the sea"');
  });

  it("names edited copies after their original", async () => {
    const edited = await sidecarOf(root, "library/2024/2024-05/2024-05-02_090000_edited.jpg");
    expect(edited).toMatchObject({ role: "edited", pair: "2024-05-02_090000" });
  });

  it("matches Google's (1) sidecars to the right photo", async () => {
    const first = await sidecarOf(root, "library/2024/2024-06/2024-06-01_100000.jpg");
    const second = await sidecarOf(root, "library/2024/2024-06/2024-06-02_100000.jpg");
    expect(first.description).toBe("first");
    expect(second.description).toBe("second");
    expect(second.originalName).toBe("IMG_1003(1).JPG");
  });

  it("finds sidecars whose names Google cut", async () => {
    const long = await sidecarOf(root, "library/2024/2024-07/2024-07-10_182000.jpg");
    expect(long).toMatchObject({
      originalName: LONG_NAME,
      description: "long one",
      dateSource: "takeout",
      dateConfidence: "medium",
    });
  });

  it("keeps WhatsApp media out of the timeline", async () => {
    const wa = await sidecarOf(root, "received/messenger/2024/2024-03/2024-03-01_120000.jpg");
    expect(wa).toMatchObject({
      origin: "messenger",
      dateSource: "filename",
      dateConfidence: "low",
    });
  });

  it("does not take an upload time as the capture time", async () => {
    const scan = await sidecarOf(root, "library/undated/scan_0001.jpg");
    expect(scan.taken).toBeUndefined();
    expect(scan).toMatchObject({
      dateConfidence: "none",
      dateGuess: "2024-08-01T12:00:00+02:00",
      dateGuessSource: "upload",
    });
  });

  it("can run again without doing anything twice", async () => {
    const again = await run(root, [join(work, "takeout-folder")]);
    expect(again).toMatchObject({ added: 0, duplicates: 0, alreadyDone: 11 });
    expect(await tree(root)).toEqual(EXPECTED_TREE);
  });

  it("rebuilds its index from the sidecars", async () => {
    await rm(join(root, ".allod"), { recursive: true, force: true });
    const again = await run(root, [join(work, "takeout-folder")]);
    expect(again).toMatchObject({ added: 0, duplicates: 11, alreadyDone: 0 });
    expect(await tree(root)).toEqual(EXPECTED_TREE);
  });
});

describe("importing archives", () => {
  it("reads a .zip the same way as a folder", async () => {
    const root = await newLibrary("lib-zip");
    await run(root, [await writeZip(files, join(work, "takeout.zip"))]);
    expect(await tree(root)).toEqual(EXPECTED_TREE);
  });

  it("reads a .tgz the same way as a folder", async () => {
    const root = await newLibrary("lib-tgz");
    await run(root, [await writeTgz(files, join(work, "takeout.tgz"))]);
    expect(await tree(root)).toEqual(EXPECTED_TREE);
  });

  it("reads an export split over several parts", async () => {
    const [a, b] = split(files);
    const root = await newLibrary("lib-split");
    const summary = await run(root, [
      await writeZip(a, join(work, "takeout-001.zip")),
      await writeTgz(b, join(work, "takeout-002.tgz")),
    ]);
    expect(summary.errors).toEqual([]);
    expect(await tree(root)).toEqual(EXPECTED_TREE);
  });
});

describe("importing again", () => {
  it("gives a Live Photo video that comes later the name of its photo", async () => {
    const photoOnly: TakeoutFiles = new Map(
      [...files].filter(([path]) => !path.endsWith("IMG_1001.MP4")),
    );
    const root = await newLibrary("lib-later");
    await run(root, [await writeFolder(photoOnly, join(work, "takeout-photo-only"))]);
    const summary = await run(root, [join(work, "takeout-folder")]);
    expect(summary.errors).toEqual([]);
    expect(summary.added).toBe(1);
    expect(await tree(root)).toEqual(EXPECTED_TREE);
    const video = await sidecarOf(root, "library/2024/2024-05/2024-05-01_143012.mp4");
    expect(video).toMatchObject({ role: "live-video", pair: "2024-05-01_143012" });
  });
});

describe("sidecar names", () => {
  it("parses Google's media names", () => {
    expect(parseMediaName("IMG_1(2).JPG")).toEqual({
      stem: "IMG_1",
      ext: ".JPG",
      dup: 2,
      edited: false,
    });
    expect(parseMediaName("IMG_1-bearbeitet.jpg")).toEqual({
      stem: "IMG_1",
      ext: ".jpg",
      edited: true,
    });
    for (const name of ["IMG_1-edited(2).jpg", "IMG_1(2)-edited.jpg"]) {
      expect(parseMediaName(name), name).toEqual({
        stem: "IMG_1",
        ext: ".jpg",
        dup: 2,
        edited: true,
      });
    }
  });

  it("matches every known pattern", () => {
    const media = [
      "a.jpg",
      "b.jpg",
      "c(1).jpg",
      "d.jpg",
      "d-edited.jpg",
      "e.heic",
      "e.mov",
      "f.png",
      "g.jpg",
      "h(1).jpg",
      `${LONG_NAME.slice(0, -4)}(1).jpg`,
    ];
    const json = [
      "a.jpg.json",
      "b.jpg.supplemental-metadata.json",
      "c.jpg(1).json",
      "d.jpg.json",
      "e.heic.supplemental-meta.json",
      "f.json",
      "unrelated.json",
      "h.jpg.supplemental-metadata(1).json",
      `${`${LONG_NAME}.supplemental-metadata`.slice(0, 46)}(1).json`,
    ];
    const titles = new Map([["unrelated.json", "g.jpg"]]);
    expect(Object.fromEntries(matchSidecars({ media, json }, titles))).toEqual({
      "a.jpg": "a.jpg.json",
      "b.jpg": "b.jpg.supplemental-metadata.json",
      "c(1).jpg": "c.jpg(1).json",
      "d.jpg": "d.jpg.json",
      "d-edited.jpg": "d.jpg.json",
      "e.heic": "e.heic.supplemental-meta.json",
      "e.mov": "e.heic.supplemental-meta.json",
      "f.png": "f.json",
      "g.jpg": "unrelated.json",
      "h(1).jpg": "h.jpg.supplemental-metadata(1).json",
      [`${LONG_NAME.slice(0, -4)}(1).jpg`]: `${`${LONG_NAME}.supplemental-metadata`.slice(0, 46)}(1).json`,
    });
  });

  it("does not mistake a stem for another file's sidecar", () => {
    const result = matchSidecars({ media: ["IMG_2.jpg"], json: ["IMG.json"] });
    expect(result.size).toBe(0);
  });
});
