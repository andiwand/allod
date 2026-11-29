// Writing into a folder (for WebDAV): streamed files, copies, overwriting, dates; still nothing
// outside it reachable.

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileSpace, FileSpaceError } from "../src/index.ts";

let work: string;
let root: string;
let space: FileSpace;

const stream = (text: string) => Readable.from([Buffer.from(text)]);
const status = (p: Promise<unknown>) =>
  p.then(
    () => 0,
    (e: unknown) => (e instanceof FileSpaceError ? e.status : -1),
  );

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-files-write-"));
  root = join(work, "anna");
  await mkdir(join(root, "Docs"), { recursive: true });
  await writeFile(join(root, "Docs", "a.txt"), "a");
  await mkdir(join(work, "elsewhere"));
  await symlink(join(work, "elsewhere"), join(root, "outside"));
  space = new FileSpace(root, { writable: true });
});

afterAll(() => rm(work, { recursive: true, force: true }));

describe("writing into a folder", () => {
  it("writes a stream into place, with its date, and leaves no temporary file", async () => {
    const at = new Date("2020-02-02T10:00:00Z");
    const written = await space.write("Docs/b.txt", stream("bee"), { modified: at });
    expect(written).toEqual({ path: "Docs/b.txt", created: true });
    expect(await readFile(join(root, "Docs", "b.txt"), "utf8")).toBe("bee");
    expect((await stat(join(root, "Docs", "b.txt"))).mtime.toISOString()).toBe(at.toISOString());
    expect((await readdir(join(root, "Docs"))).sort()).toEqual(["a.txt", "b.txt"]);
    const info = await space.info("Docs/b.txt");
    expect(info).toMatchObject({ name: "b.txt", dir: false, size: 3 });
    expect((await space.info("")).dir).toBe(true);
  });

  it("replaces only when asked, and never a folder", async () => {
    expect(await status(space.write("Docs/a.txt", stream("x")))).toBe(412);
    const replaced = await space.write("Docs/a.txt", stream("new"), { overwrite: true });
    expect(replaced.created).toBe(false);
    expect(await readFile(join(root, "Docs", "a.txt"), "utf8")).toBe("new");
    expect(await status(space.write("Docs", stream("x"), { overwrite: true }))).toBe(409);
  });

  it("needs the folder to be there, and refuses hidden names and paths outside", async () => {
    expect(await status(space.write("Nope/c.txt", stream("x")))).toBe(409);
    expect(await status(space.write("Docs/.secret", stream("x")))).toBe(400);
    expect(await status(space.write("outside/c.txt", stream("x")))).toBe(400);
    expect(await status(space.write("../c.txt", stream("x")))).toBe(400);
    expect(existsSync(join(work, "elsewhere", "c.txt"))).toBe(false);
  });

  it("stops at the limit and keeps nothing of it", async () => {
    expect(await status(space.write("Docs/big.txt", stream("0123456789"), { limit: 5 }))).toBe(507);
    expect(existsSync(join(root, "Docs", "big.txt"))).toBe(false);
    expect((await readdir(join(root, "Docs"))).some((n) => n.startsWith("."))).toBe(false);
  });

  it("copies files and folders, and overwrites only when asked", async () => {
    expect(await space.copy("Docs", "", "Docs copy")).toBe("Docs copy");
    expect((await readdir(join(root, "Docs copy"))).sort()).toEqual(["a.txt", "b.txt"]);
    expect(await status(space.copy("Docs/a.txt", "Docs copy", "b.txt"))).toBe(412);
    await space.copy("Docs/a.txt", "Docs copy", "b.txt", { overwrite: true });
    expect(await readFile(join(root, "Docs copy", "b.txt"), "utf8")).toBe("new");
    expect(await status(space.copy("Docs", "Docs", "inner"))).toBe(400);
    expect(await status(space.copy("Docs/a.txt", "outside", "a.txt"))).toBe(400);
  });

  it("moves over what is there when asked, and sets dates", async () => {
    expect(await status(space.move("Docs copy/a.txt", "Docs", "b.txt"))).toBe(409);
    await space.move("Docs copy/a.txt", "Docs", "b.txt", { overwrite: true });
    expect(await readFile(join(root, "Docs", "b.txt"), "utf8")).toBe("new");
    const at = new Date("2019-01-01T00:00:00Z");
    await space.touch("Docs/b.txt", at);
    expect((await space.info("Docs/b.txt")).modified).toBe(at.toISOString());
  });

  it("writes nothing in a folder to look at only", async () => {
    const readOnly = new FileSpace(root, { writable: false });
    expect(await status(readOnly.write("Docs/z.txt", stream("x")))).toBe(403);
    expect(await status(readOnly.copy("Docs/a.txt", "", "z.txt"))).toBe(403);
    expect(await status(readOnly.touch("Docs/a.txt", new Date()))).toBe(403);
  });
});
