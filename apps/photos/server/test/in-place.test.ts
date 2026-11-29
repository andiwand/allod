// A folder read in place: indexed as it is, nothing in it renamed, moved or written (but imports
// into its subfolder); albums are its folders; deleting hides unless allowed.

import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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
    expect(summary).toMatchObject({ moved: 1, gone: 1, added: 0 });
    const rose = await library.record("folder/Flowers/DCIM/rose.jpg");
    expect(rose.tags).toContain("plant");
    expect(rose.albums).toEqual(["Flowers"]);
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
});
