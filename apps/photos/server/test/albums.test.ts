// Albums by date: the newest photo with a date decides, not an undated one's guess (often the
// day it was imported); their dates span from the first to the newest dated photo.

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PhotoLibrary } from "../src/index.ts";

let library: PhotoLibrary;
let seed = 0;

beforeEach(async () => {
  library = await PhotoLibrary.open(await mkdtemp(join(tmpdir(), "allod-albums-")));
});
afterEach(() => library.close());

async function add(name: string, album: string, mtime?: Date) {
  seed++;
  const bytes = await sharp({
    create: {
      width: 30 + seed,
      height: 20,
      channels: 3,
      background: { r: seed * 20, g: 80, b: 40 },
    },
  })
    .jpeg()
    .toBuffer();
  const file = await library.stage(Readable.from([bytes]), mtime);
  await library.ingest(
    {
      members: [
        { role: "original", file, hints: { originalName: name, albums: [{ path: album }] } },
      ],
    },
    "test",
  );
}

it("orders albums by their newest dated photo, and knows their span", async () => {
  await add("IMG_20150913_100000.jpg", "Steiermark");
  await add("IMG_20180728_100000.jpg", "Steiermark");
  // Undated, its only time when it was copied: yesterday.
  await add("scan.jpg", "Steiermark", new Date(Date.now() - 86_400_000));
  await add("IMG_20230817_100000.jpg", "Grillen");

  const albums = library.summary().albums;
  expect(albums.map((a) => a.name)).toEqual(["Grillen", "Steiermark"]);
  const steiermark = albums.find((a) => a.name === "Steiermark");
  expect(new Date(steiermark?.oldest as number).getFullYear()).toBe(2015);
  expect(new Date(steiermark?.newest as number).getFullYear()).toBe(2018);
  expect(steiermark?.count).toBe(3);
});

it("dates an album with no dated photo by its guesses", async () => {
  await add("scan-1.jpg", "Scans", new Date("2020-01-02T10:00:00Z"));
  const [scans] = library.summary().albums;
  expect(scans?.oldest).toBeUndefined();
  expect(new Date(scans?.newest as number).getFullYear()).toBe(2020);
});
