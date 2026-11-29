import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entryPath } from "@allod/archive";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPart } from "../src/index.ts";
import { type TakeoutFiles, writeTgz, writeZip } from "./fixtures.ts";

let work: string;
const files: TakeoutFiles = new Map([
  ["a/1.jpg", Buffer.alloc(200_000, 1)],
  ["a/2.jpg", Buffer.alloc(10, 2)],
  ["b/3.jpg", Buffer.alloc(10, 3)],
]);

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-archive-"));
});

afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

describe("archives", () => {
  for (const kind of ["zip", "tgz"] as const) {
    it(`goes on after a visitor stops reading early (.${kind})`, async () => {
      const path = join(work, `early.${kind}`);
      await (kind === "zip" ? writeZip : writeTgz)(files, path);
      const seen: [string, number][] = [];
      await (await openPart(path)).forEach(async (entry, open) => {
        if (entry.path === "a/2.jpg") return seen.push([entry.path, -1]) && undefined;
        const stream = open();
        let size = 0;
        for await (const chunk of stream) {
          size += (chunk as Buffer).length;
          // Like a size limit: give up after the first chunk.
          if (entry.path === "a/1.jpg") {
            stream.destroy();
            break;
          }
        }
        seen.push([entry.path, size]);
      });
      expect(seen.map(([p]) => p)).toEqual(["a/1.jpg", "a/2.jpg", "b/3.jpg"]);
      expect(seen[2]).toEqual(["b/3.jpg", 10]);
    });
  }

  for (const kind of ["zip", "tgz"] as const) {
    it(`ends with the visitor's error (.${kind})`, async () => {
      const path = join(work, `fails.${kind}`);
      await (kind === "zip" ? writeZip : writeTgz)(files, path);
      const part = await openPart(path);
      await expect(
        part.forEach(async (_e, open) => {
          open();
          throw new Error("stop");
        }),
      ).rejects.toThrow("stop");
    });
  }

  it("keeps tar entries inside the part", () => {
    expect(entryPath("./a/b.jpg")).toBe("a/b.jpg");
    expect(entryPath("a//./b.jpg")).toBe("a/b.jpg");
    for (const bad of ["../x.jpg", "a/../../x", "/etc/passwd", "C:/x", "."]) {
      expect(entryPath(bad)).toBeUndefined();
    }
  });

  it("fails on a broken .tgz instead of stopping quietly", async () => {
    const path = join(work, "broken.tgz");
    await writeTgz(files, path);
    const { readFile } = await import("node:fs/promises");
    const bytes = await readFile(path);
    await writeFile(path, bytes.subarray(0, bytes.length >> 1));
    const part = await openPart(path);
    await expect(part.forEach(async (_e, open) => void open().resume())).rejects.toThrow();
  });
});
