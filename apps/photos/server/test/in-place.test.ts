// A folder read in place: indexed as it is, nothing in it renamed, moved or written (but imports
// into its subfolder); albums are its folders; deleting hides unless allowed.

import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { ExifTool } from "exiftool-vendored";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PhotoLibrary } from "../src/index.ts";

let work: string;
let folder: string;
let root: string;
let library: PhotoLibrary;
const exiftool = new ExifTool();

async function photo(path: string, seed: number, date?: string) {
  await mkdir(join(path, ".."), { recursive: true });
  await sharp({
    create: {
      width: 60 + seed,
      height: 40,
      channels: 3,
      background: { r: seed * 25, g: 120, b: 90 },
    },
  })
    .jpeg()
    .toFile(path);
  if (date) {
    await exiftool.write(
      path,
      { DateTimeOriginal: date, Make: "Apple", Model: "iPhone 15" } as never,
      {
        writeArgs: ["-overwrite_original"],
      },
    );
  }
}

/** Every file in a folder, as relative paths. */
async function tree(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-inplace-"));
});

beforeEach(async () => {
  folder = await mkdtemp(join(work, "Pictures-"));
  root = await mkdtemp(join(work, "lib-"));
  await photo(join(folder, "Trips", "Italy", "IMG_1.jpg"), 1, "2024:05:01 14:30:12");
  await writeFile(join(folder, "Trips", "Italy", "IMG_1.mov"), "not really a video");
  await photo(join(folder, "2023", "2023-08", "beach.jpg"), 2, "2023:08:10 10:00:00");
  await photo(join(folder, "Garden", "DCIM", "rose.jpg"), 3);
  await writeFile(join(folder, ".DS_Store"), "x");
  await writeFile(
    join(root, "allod.toml"),
    `[layout]\ndefault_timezone = "Europe/Vienna"\n\n[in_place]\nfolder = "${folder}"\n`,
  );
  library = await PhotoLibrary.open(root);
});

afterAll(async () => {
  await exiftool.end();
  await rm(work, { recursive: true, force: true });
});

describe("a folder read in place", () => {
  it("indexes it as it is, with its folders as albums, and writes nothing into it", async () => {
    const before = await tree(folder);
    const summary = await library.scanFolder();
    expect(summary).toMatchObject({ files: 4, added: 4, gone: 0 });
    expect(await tree(folder)).toEqual(before);

    const paths = library
      .items({ primaryOnly: true })
      .map((i) => i.path)
      .sort();
    expect(paths).toEqual([
      "folder/2023/2023-08/beach.jpg",
      "folder/Garden/DCIM/rose.jpg",
      "folder/Trips/Italy/IMG_1.jpg",
    ]);
    expect(
      library
        .items({ album: "Trips/Italy" })
        .map((i) => i.role)
        .sort(),
    ).toEqual(["live-video", "original"]);
    const s = library.summary();
    expect(s.albums.map((a) => a.name).sort()).toEqual(["Garden", "Trips/Italy"]);
    expect(s.albums.find((a) => a.name === "Trips/Italy")?.cover).toBe(
      "folder/Trips/Italy/IMG_1.jpg",
    );
    expect(s.inPlace).toMatchObject({ folder, imports: "Imports", write: false });
    // Undated photos stay where they are, and show as undated.
    expect(library.items({ area: "undated" }).map((i) => i.path)).toEqual([
      "folder/Garden/DCIM/rose.jpg",
    ]);

    // A name in the app; the folder keeps its own.
    await library.nameAlbum("Trips/Italy", "Italy 2024");
    expect(library.summary().albums.find((a) => a.name === "Trips/Italy")?.title).toBe(
      "Italy 2024",
    );
    expect(await tree(folder)).toEqual(before);
    expect(await readFile(join(root, "albums.toml"), "utf8")).toContain("Italy 2024");

    // A second scan finds nothing new.
    expect(await library.scanFolder()).toMatchObject({ added: 0, changed: 0, gone: 0 });
  });

  it("leaves out what Files put in its bin, and sees it again when it is back", async () => {
    await library.scanFolder();
    // Deleting in Files moves to <place>/.allod-bin/<id>/content/<name> (spec/files.md).
    const binned = join(folder, ".allod-bin", "m1-0123456789ab", "content", "Garden");
    await mkdir(join(binned, ".."), { recursive: true });
    await rename(join(folder, "Garden"), binned);
    expect(await library.scanFolder()).toMatchObject({ files: 3, gone: 1 });
    expect(library.items({ primaryOnly: true }).map((i) => i.path)).not.toContain(
      "folder/Garden/DCIM/rose.jpg",
    );
    // Restored, it comes back with what was known about it (its sidecar stayed).
    await rename(binned, join(folder, "Garden"));
    expect(await library.scanFolder()).toMatchObject({ files: 4 });
    expect(library.items({ primaryOnly: true }).map((i) => i.path)).toContain(
      "folder/Garden/DCIM/rose.jpg",
    );
  });

  it("imports into its subfolder under their own names", async () => {
    await library.scanFolder();
    const staged = await library.stage(
      Readable.from([
        await sharp({ create: { width: 30, height: 30, channels: 3, background: "#456" } })
          .jpeg()
          .toBuffer(),
      ]),
    );
    const tmp = join(work, "new.jpg");
    await writeFile(tmp, await readFile(staged.path));
    await library.discard(staged);
    await exiftool.write(tmp, { DateTimeOriginal: "2026:01:02 09:00:00" } as never, {
      writeArgs: ["-overwrite_original"],
    });
    const file = await library.stage(Readable.from([await readFile(tmp)]));
    const [r] = await library.ingest(
      {
        members: [
          {
            role: "original",
            file,
            hints: { originalName: "PXL_0001.jpg", albums: [{ path: "Winter" }] },
          },
        ],
      },
      "phone",
    );
    expect(r).toMatchObject({ status: "added", path: "folder/Imports/2026/PXL_0001.jpg" });
    expect(await tree(join(folder, "Imports"))).toEqual(["2026/PXL_0001.jpg"]);
    // Its album lives in the sidecar, not as a folder of links.
    expect(library.items({ album: "Winter" })).toHaveLength(1);
    expect(await readdir(root)).not.toContain("albums");
    // Imports are Allod's own: deleting them deletes the file.
    await library.delete(r?.path as string);
    expect(await tree(join(folder, "Imports"))).toEqual([]);
  });

  it("hides what is deleted (the file stays), and keeps it hidden", async () => {
    await library.scanFolder();
    await library.delete("folder/2023/2023-08/beach.jpg");
    expect(await tree(folder)).toContain("2023/2023-08/beach.jpg");
    expect(library.item("folder/2023/2023-08/beach.jpg")).toBeUndefined();
    expect(await library.scanFolder()).toMatchObject({ hidden: 1, added: 0 });
    expect(library.item("folder/2023/2023-08/beach.jpg")).toBeUndefined();
  });

  it("follows a moved folder, keeping what the user said", async () => {
    await library.scanFolder();
    await library.answerTag("folder/Garden/DCIM/rose.jpg", "plant", true);
    await rename(join(folder, "Garden"), join(folder, "Flowers"));
    const summary = await library.scanFolder();
    expect(summary).toMatchObject({ moved: 1, gone: 0, added: 0 });
    const rose = await library.record("folder/Flowers/DCIM/rose.jpg");
    expect(rose.tags).toContain("plant");
    expect(rose.albums).toEqual(["Flowers"]);
  });

  it("reads a file edited in place again, keeping what the user said", async () => {
    await library.scanFolder();
    const path = "folder/2023/2023-08/beach.jpg";
    await library.answerTag(path, "landscape", true);
    const before = library.item(path)?.sha256;
    await photo(join(folder, "2023", "2023-08", "beach.jpg"), 7, "2023:08:10 10:00:00");
    expect(await library.scanFolder()).toMatchObject({ changed: 1, added: 0, gone: 0 });
    const item = library.item(path);
    expect(item?.sha256).not.toBe(before);
    expect(item?.tags).toContain("landscape");
    expect(library.stats().files).toBe(4);
  });

  it("keeps a user's own files in the imports folder, unless allowed", async () => {
    await photo(join(folder, "Imports", "mine.jpg"), 4, "2022:01:01 12:00:00");
    await library.scanFolder();
    await library.delete("folder/Imports/mine.jpg");
    expect(await tree(folder)).toContain("Imports/mine.jpg");
    expect(library.item("folder/Imports/mine.jpg")).toBeUndefined();
  });

  it("keeps a stack in the gallery when its cover is gone from the folder", async () => {
    await library.scanFolder();
    await library.stack(["folder/Garden/DCIM/rose.jpg"], "folder/2023/2023-08/beach.jpg");
    expect(library.items({ primaryOnly: true })).toHaveLength(2);
    await rm(join(folder, "2023"), { recursive: true });
    expect(await library.scanFolder()).toMatchObject({ gone: 1 });
    expect(library.items({ primaryOnly: true }).map((i) => i.path)).toContain(
      "folder/Garden/DCIM/rose.jpg",
    );
    // Moved, a version stays in its stack.
    await library.stack(["folder/Garden/DCIM/rose.jpg"], "folder/Trips/Italy/IMG_1.jpg");
    await rename(join(folder, "Garden"), join(folder, "Flowers"));
    expect(await library.scanFolder()).toMatchObject({ moved: 1, gone: 0 });
    expect(library.item("folder/Flowers/DCIM/rose.jpg")?.stack).toBe(
      library.item("folder/Trips/Italy/IMG_1.jpg")?.sha256,
    );
  });

  it("keeps a moved file's albums from imports", async () => {
    await library.scanFolder();
    const staged = await library.stage(
      Readable.from([await readFile(join(folder, "Garden", "DCIM", "rose.jpg"))]),
    );
    await library.ingest(
      {
        members: [
          {
            role: "original",
            file: staged,
            hints: { originalName: "rose.jpg", albums: [{ path: "Roses" }] },
          },
        ],
      },
      "google-takeout",
    );
    expect((await library.record("folder/Garden/DCIM/rose.jpg")).albums).toEqual([
      "Garden",
      "Roses",
    ]);
    await rename(join(folder, "Garden"), join(folder, "Flowers"));
    await library.scanFolder();
    expect((await library.record("folder/Flowers/DCIM/rose.jpg")).albums.sort()).toEqual([
      "Flowers",
      "Roses",
    ]);
  });

  it("rebuilds its index from the sidecars, and leaves everything alone when the drive is gone", async () => {
    await library.scanFolder();
    await library.close();
    await rm(join(root, ".allod", "index.sqlite"));
    library = await PhotoLibrary.open(root);
    expect(library.items({}).length).toBe(4);

    await rename(folder, `${folder}-away`);
    await mkdir(folder);
    await expect(library.scanFolder()).rejects.toThrow(/mounted/);
    expect(library.items({}).length).toBe(4);
    await rm(folder, { recursive: true });
    await rename(`${folder}-away`, folder);
  });

  it("reads many files ahead and writes them in the folder's order: the first copy stays", async () => {
    // More groups than the scan reads ahead, and the same picture twice: in "A" first, then "Z".
    for (let i = 0; i < 12; i++) await photo(join(folder, "Many", `IMG_${i}.jpg`), 4 + i);
    const same = await readFile(join(folder, "Garden", "DCIM", "rose.jpg"));
    await mkdir(join(folder, "A"), { recursive: true });
    await mkdir(join(folder, "Z"), { recursive: true });
    await writeFile(join(folder, "A", "twin.jpg"), same);
    await writeFile(join(folder, "Z", "twin.jpg"), same);
    await rm(join(folder, "Garden"), { recursive: true });
    const seen: number[] = [];
    const summary = await library.scanFolder((done) => seen.push(done));
    expect(summary).toMatchObject({ files: 17, added: 16, copies: 1 });
    expect(seen).toEqual(seen.toSorted((a, b) => a - b));
    const paths = library.items().map((i) => i.path);
    expect(paths).toContain("folder/A/twin.jpg");
    expect(paths).not.toContain("folder/Z/twin.jpg");
    expect(await library.scanFolder()).toMatchObject({ added: 0, changed: 0, gone: 0 });
  });

  it("allowed to write but on a disk that takes none, deleting only leaves the file out", async () => {
    // As a read-only mount of a folder the library was told it may change (write = true).
    await writeFile(
      join(root, "allod.toml"),
      `[layout]\ndefault_timezone = "Europe/Vienna"\n\n[in_place]\nfolder = "${folder}"\nwrite = true\n`,
    );
    library = await PhotoLibrary.open(root);
    await library.scanFolder();
    const dir = join(folder, "2023", "2023-08");
    await chmod(dir, 0o555);
    try {
      expect(await library.delete("folder/2023/2023-08/beach.jpg")).toEqual([
        "folder/2023/2023-08/beach.jpg",
      ]);
      expect(await tree(dir)).toEqual(["beach.jpg"]);
      expect(library.items().map((i) => i.path)).not.toContain("folder/2023/2023-08/beach.jpg");
      // Later reads leave it out, and fail on nothing.
      expect(await library.scanFolder()).toMatchObject({ hidden: 1, added: 0 });
    } finally {
      await chmod(dir, 0o755);
    }
  });
});
