// The bin: deleting moves to a hidden folder of the place; restoring puts it back, emptying and
// age remove it for good. Ids from requests can't lead out of the bin.

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BIN_FOLDER, FileBin, FileSpace } from "../src/index.ts";

let work: string;
let root: string;
let space: FileSpace;
let clock: Date;
let bin: FileBin;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-files-bin-"));
  root = join(work, "anna");
  await mkdir(join(root, "Trips", "Italy"), { recursive: true });
  await writeFile(join(root, "Trips", "Italy", "a.jpg"), "aaaa");
  await writeFile(join(root, "Trips", "Italy", ".hidden"), "hh");
  await writeFile(join(root, "notes.txt"), "hello");
  await writeFile(join(work, "secret.txt"), "not anna's");
  space = new FileSpace(root, { writable: true });
  clock = new Date("2026-03-01T10:00:00Z");
  bin = new FileBin(space, { now: () => clock });
});

afterEach(() => rm(work, { recursive: true, force: true }));

describe("the bin", () => {
  it("moves a file there, out of sight, with where it was", async () => {
    const item = await bin.trash("notes.txt", "anna");
    expect(existsSync(join(root, "notes.txt"))).toBe(false);
    expect(item).toMatchObject({ name: "notes.txt", path: "notes.txt", by: "anna", size: 5 });
    expect(item.dir).toBe(false);
    expect(item.deletedAt).toBe("2026-03-01T10:00:00.000Z");
    // On disk: <place>/.allod-bin/<id>/item.json and content/<name>.
    const dir = join(root, BIN_FOLDER, item.id);
    expect(await readFile(join(dir, "content", "notes.txt"), "utf8")).toBe("hello");
    expect(JSON.parse(await readFile(join(dir, "item.json"), "utf8"))).toMatchObject({
      path: "notes.txt",
      by: "anna",
    });
    // The bin is hidden, and unreachable like every dot name.
    expect((await space.list("")).map((e) => e.name)).toEqual(["Trips"]);
    await expect(space.list(BIN_FOLDER)).rejects.toThrow(/no such file/);
    expect(await bin.list()).toEqual([item]);
  });

  it("moves a whole folder, counting what is in it", async () => {
    const item = await bin.trash("Trips", "anna");
    expect(item).toMatchObject({ name: "Trips", dir: true, size: 6 });
    expect(existsSync(join(root, "Trips"))).toBe(false);
    expect(await bin.bytes()).toBeGreaterThanOrEqual(6);
  });

  it("puts things back, making missing folders again", async () => {
    const item = await bin.trash("Trips/Italy/a.jpg", "anna");
    await rm(join(root, "Trips"), { recursive: true });
    expect(await bin.restore(item.id)).toBe("Trips/Italy/a.jpg");
    expect(await readFile(join(root, "Trips", "Italy", "a.jpg"), "utf8")).toBe("aaaa");
    expect(await bin.list()).toEqual([]);
    expect(await readdir(join(root, BIN_FOLDER))).toEqual([]);
  });

  it("gives a taken name (restored), then (restored 2)", async () => {
    const first = await bin.trash("notes.txt", "anna");
    await writeFile(join(root, "notes.txt"), "second");
    const second = await bin.trash("notes.txt", "anna");
    await writeFile(join(root, "notes.txt"), "new");
    expect(await bin.restore(first.id)).toBe("notes (restored).txt");
    expect(await bin.restore(second.id)).toBe("notes (restored 2).txt");
    expect(await readFile(join(root, "notes (restored 2).txt"), "utf8")).toBe("second");
    const folder = await bin.trash("Trips", "anna");
    await mkdir(join(root, "Trips"));
    expect(await bin.restore(folder.id)).toBe("Trips (restored)");
    expect(existsSync(join(root, "Trips (restored)", "Italy", "a.jpg"))).toBe(true);
  });

  it("deletes one item for good, or empties the bin", async () => {
    const a = await bin.trash("notes.txt", "anna");
    const b = await bin.trash("Trips", "jonas");
    await bin.purge(a.id);
    expect((await bin.list()).map((i) => i.id)).toEqual([b.id]);
    expect(await bin.empty()).toBe(1);
    expect(await bin.list()).toEqual([]);
    expect(await bin.bytes()).toBe(0);
  });

  it("removes what has been there for more than 30 days", async () => {
    const old = await bin.trash("notes.txt", "anna");
    clock = new Date("2026-03-20T10:00:00Z");
    const recent = await bin.trash("Trips", "anna");
    clock = new Date("2026-03-31T10:00:01Z");
    expect(await bin.purgeOld()).toBe(1);
    expect((await bin.list()).map((i) => i.id)).toEqual([recent.id]);
    expect(existsSync(join(root, BIN_FOLDER, old.id))).toBe(false);
    clock = new Date("2026-05-01T00:00:00Z");
    expect(await bin.purgeOld()).toBe(1);
    expect(await bin.list()).toEqual([]);
  });

  it("lists newest first", async () => {
    const a = await bin.trash("notes.txt", "anna");
    clock = new Date("2026-03-02T10:00:00Z");
    const b = await bin.trash("Trips", "anna");
    expect((await bin.list()).map((i) => i.id)).toEqual([b.id, a.id]);
  });

  it("takes only its own ids: nothing outside the bin is reached", async () => {
    await bin.trash("notes.txt", "anna");
    for (const id of ["..", "../..", "../Trips", "x/../../Trips", "", ".", "Trips", "%2e%2e"]) {
      await expect(bin.restore(id)).rejects.toThrow(/no such item/);
      await expect(bin.purge(id)).rejects.toThrow(/no such item/);
    }
    expect(existsSync(join(root, "Trips", "Italy", "a.jpg"))).toBe(true);
    // Neither the bin nor a deleted item's path can be used to reach outside the place.
    await expect(bin.trash("../secret.txt", "anna")).rejects.toThrow(/not a path/);
    await expect(bin.trash(BIN_FOLDER, "anna")).rejects.toThrow(/no such file/);
    await expect(bin.trash("", "anna")).rejects.toThrow(/itself/);
    expect(existsSync(join(work, "secret.txt"))).toBe(true);
  });

  it("restores only into the place, whatever item.json says", async () => {
    const item = await bin.trash("notes.txt", "anna");
    const meta = join(root, BIN_FOLDER, item.id, "item.json");
    await writeFile(meta, JSON.stringify({ path: "../../escaped/notes.txt" }));
    await expect(bin.restore(item.id)).rejects.toThrow(/not a path/);
    expect(existsSync(join(work, "escaped"))).toBe(false);
  });

  it("refuses a bin that is a link to elsewhere", async () => {
    await mkdir(join(work, "elsewhere"));
    await symlink(join(work, "elsewhere"), join(root, BIN_FOLDER));
    await expect(bin.trash("notes.txt", "anna")).rejects.toThrow(/not a folder/);
    expect(existsSync(join(root, "notes.txt"))).toBe(true);
  });

  it("is for those who may change the place", async () => {
    const look = new FileBin(new FileSpace(root, { writable: false }));
    await expect(look.trash("notes.txt", "anna")).rejects.toThrow(/only look/);
    await expect(look.empty()).rejects.toThrow(/only look/);
  });
});
