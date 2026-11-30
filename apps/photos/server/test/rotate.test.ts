// Turning photos: kept in the sidecar (the file stays as it is), in the gallery's items, with
// the photo's pair, back to none after a full turn; not for videos.

import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PhotoLibrary } from "../src/index.ts";

let library: PhotoLibrary;

beforeEach(async () => {
  library = await PhotoLibrary.open(await mkdtemp(join(tmpdir(), "allod-rotate-")));
});
afterEach(() => library.close());

async function add(name: string, bytes: Buffer, pairWith?: string) {
  const file = await library.stage(Readable.from([bytes]));
  const members = [{ role: "original" as const, file, hints: { originalName: name } }];
  if (pairWith) {
    const video = await library.stage(Readable.from([Buffer.from("not really a video")]));
    members.push({ role: "live-video" as never, file: video, hints: { originalName: pairWith } });
  }
  const results = await library.ingest({ members }, "test");
  return results.map((r) => r.path);
}

it("turns a photo in its sidecar, leaving the file, round to none", async () => {
  const jpeg = await sharp({
    create: { width: 60, height: 40, channels: 3, background: "#468" },
  })
    .jpeg()
    .toBuffer();
  const [path] = await add("IMG_20240501_143012.jpg", jpeg);
  const p = path as string;
  expect(await library.rotate([p], 90)).toEqual({ [p]: 90 });
  expect(library.item(p)).toMatchObject({ rotation: 90, width: 60, height: 40 });
  expect((await library.record(p)).rotation).toBe(90);
  expect(await readFile(library.resolve(p))).toEqual(jpeg);

  expect(await library.rotate([p], -90)).toEqual({ [p]: 0 });
  expect(library.item(p)?.rotation).toBeUndefined();
  await library.rotate([p], 270);
  await library.rotate([p], 180);
  expect(library.item(p)?.rotation).toBe(90);

  // A rebuild reads it from the sidecar.
  await library.rebuildIndex();
  expect(library.item(p)?.rotation).toBe(90);
  await expect(library.rotate([p], 45)).rejects.toThrow();
});

it("turns a photo's pair with it, but not its video", async () => {
  const jpeg = await sharp({ create: { width: 30, height: 20, channels: 3, background: "#864" } })
    .jpeg()
    .toBuffer();
  const [photo, video] = await add("IMG_0001.jpg", jpeg, "IMG_0001.mov");
  expect(video).toBeDefined();
  const turned = await library.rotate([photo as string], 90);
  expect(turned).toEqual({ [photo as string]: 90 });
  expect(library.item(video as string)?.rotation).toBeUndefined();
});
