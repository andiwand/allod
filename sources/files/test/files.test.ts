// Plain photos and videos: loose files, folders and zips; albums from folders; pairs kept together.

import { createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PhotoLibrary } from "@allod/photos-server";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ZipFile } from "yazl";
import { albumOf, importFiles } from "../src/index.ts";

let work: string;
let library: PhotoLibrary;

/** A small JPEG, different for every seed (so each is its own photo). */
const jpeg = (seed: number) =>
  sharp({
    create: {
      width: 40 + seed,
      height: 30,
      channels: 3,
      background: { r: seed * 20, g: 90, b: 200 - seed * 10 },
    },
  })
    .jpeg()
    .toBuffer();

async function zip(path: string, files: Record<string, Buffer>) {
  const z = new ZipFile();
  for (const [name, data] of Object.entries(files)) z.addBuffer(data, name);
  z.end();
  await new Promise<void>((resolve, reject) =>
    z.outputStream.pipe(createWriteStream(path)).on("close", resolve).on("error", reject),
  );
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-files-"));
  const root = join(work, "lib");
  await mkdir(root);
  await writeFile(join(root, "allod.toml"), '[layout]\ndefault_timezone = "Europe/Vienna"\n');
  library = await PhotoLibrary.open(root);
});

afterAll(async () => {
  await library.close();
  await rm(work, { recursive: true, force: true });
});

describe("albums from folders", () => {
  it("takes the nearest folder that isn't one every camera makes", () => {
    expect(albumOf("Italy 2024/DCIM/100APPLE")).toBe("Italy 2024");
    expect(albumOf("Trips/Italy")).toBe("Italy");
    expect(albumOf("2024/2024-05")).toBeUndefined();
    expect(albumOf("")).toBeUndefined();
    expect(albumOf("WhatsApp Images")).toBeUndefined();
  });
});

describe("importing files", () => {
  it("imports a zip with folders, keeps pairs together and skips junk", async () => {
    const path = join(work, "Summer-20240501T101010Z-001.zip");
    await zip(path, {
      "Italy/IMG_1.jpg": await jpeg(1),
      "Italy/IMG_1.mov": Buffer.from("not really a video"),
      "Italy/notes.txt": Buffer.from("hello"),
      "DCIM/100APPLE/IMG_2.jpg": await jpeg(2),
      "__MACOSX/Italy/._IMG_1.jpg": Buffer.from("junk"),
      ".DS_Store": Buffer.from("junk"),
    });
    const summary = await importFiles(library, [path]);
    expect(summary).toMatchObject({ files: 3, added: 3, ignored: 1, albums: 2 });
    const albums = library
      .summary()
      .albums.map((a) => a.name)
      .sort();
    // Files at the zip's top or in camera folders go to the zip's own album.
    expect(albums).toEqual(["Italy", "Summer"]);
    // The Live Photo: one item in the gallery, its video next to it.
    const italy = library.items({ album: "Italy", primaryOnly: true });
    expect(italy).toHaveLength(1);
    expect(
      library
        .items({ album: "Italy" })
        .map((i) => i.role)
        .sort(),
    ).toEqual(["live-video", "original"]);
  });

  it("imports loose files with the folder they were dropped from, and nothing twice", async () => {
    const dir = join(work, "loose");
    await mkdir(dir);
    await writeFile(join(dir, "a.jpg"), await jpeg(3));
    await writeFile(join(dir, "b.jpg"), await jpeg(4));
    const inputs = [join(dir, "a.jpg"), join(dir, "b.jpg")];
    const first = await importFiles(library, inputs, {
      folders: { [join(dir, "a.jpg")]: "Garden" },
    });
    expect(first).toMatchObject({ files: 2, added: 2, albums: 1 });
    expect(library.items({ album: "Garden" })).toHaveLength(1);
    const again = await importFiles(library, inputs);
    expect(again).toMatchObject({ added: 0, duplicates: 2 });
  });

  it("reports a file it can't read and imports the rest", async () => {
    const dir = join(work, "unreadable");
    await mkdir(dir);
    await writeFile(join(dir, "c.jpg"), await jpeg(7));
    await writeFile(join(dir, "d.jpg"), await jpeg(8));
    await chmod(join(dir, "d.jpg"), 0o000);
    const r = await importFiles(library, [join(dir, "c.jpg"), join(dir, "d.jpg")]);
    expect(r).toMatchObject({ files: 2, added: 1, errors: [{ path: "files:d.jpg" }] });
  });

  it("doesn't pair loose files of the same name from different folders", async () => {
    for (const [dir, seed] of [
      ["one", 5],
      ["two", 6],
    ] as const) {
      await mkdir(join(work, dir));
      await writeFile(join(work, dir, "IMG_5.jpg"), await jpeg(seed));
    }
    const r = await importFiles(library, [
      join(work, "one", "IMG_5.jpg"),
      join(work, "two", "IMG_5.jpg"),
    ]);
    expect(r).toMatchObject({ files: 2, added: 2 });
    const items = library.items({}).filter((i) => i.path.includes("IMG_5"));
    expect(items.map((i) => i.pair)).toEqual([undefined, undefined]);
  });
});
