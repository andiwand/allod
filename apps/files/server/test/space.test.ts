// A folder as it is: listing, adding, renaming, deleting; nothing outside it reachable.

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileSpace } from "../src/index.ts";

let work: string;
let root: string;
let space: FileSpace;

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-files-"));
  root = join(work, "anna");
  await mkdir(join(root, "Taxes"), { recursive: true });
  await writeFile(join(root, "Taxes", "2024.pdf"), "pdf");
  await writeFile(join(root, "notes.txt"), "hi");
  await writeFile(join(root, ".hidden"), "x");
  await mkdir(join(root, ".ssh"));
  await writeFile(join(root, ".ssh", "id_ed25519"), "key");
  await writeFile(join(root, "IMG_1.jpg.xmp"), "x");
  await writeFile(join(work, "secret.txt"), "not anna's");
  await symlink(join(work, "secret.txt"), join(root, "link.txt"));
  await symlink(work, join(root, "outside"));
  space = new FileSpace(root, { writable: true, hide: /\.xmp$/i });
});

afterAll(() => rm(work, { recursive: true, force: true }));

describe("a folder as it is", () => {
  it("lists folders first, without hidden files", async () => {
    const names = (await space.list("")).map((e) => e.name);
    expect(names).toEqual(["outside", "Taxes", "link.txt", "notes.txt"]);
    expect(names).not.toContain(".hidden");
    expect(names).not.toContain("IMG_1.jpg.xmp");
  });

  it("reaches nothing outside it, links included", async () => {
    await expect(space.resolve("../secret.txt")).rejects.toThrow(/not a path/);
    await expect(space.file("link.txt")).rejects.toThrow(/not a path/);
    await expect(space.list("outside")).rejects.toThrow(/not a path/);
    await expect(space.mkdir("outside", "x")).rejects.toThrow(/not a path/);
    // Also through folders that don't exist yet, and folders a dropped folder would make.
    await expect(space.resolve("outside/new/deeper")).rejects.toThrow(/not a path/);
    await expect(space.move("Taxes/2024.pdf", "outside/new", "2024.pdf")).rejects.toThrow(
      /not a path/,
    );
    const upload = join(work, "drop.txt");
    await writeFile(upload, "x");
    await expect(space.put(upload, "", "outside/Made/drop.txt")).rejects.toThrow(/not a path/);
    expect(existsSync(join(work, "Made"))).toBe(false);
  });

  it("keeps hidden files out of reach, and out of new names", async () => {
    await expect(space.file(".ssh/id_ed25519")).rejects.toThrow(/no such file/);
    await expect(space.list(".ssh")).rejects.toThrow(/no such file/);
    await expect(space.remove(".hidden")).rejects.toThrow(/no such file/);
    await expect(space.file("IMG_1.jpg.xmp")).rejects.toThrow(/no such file/);
    await expect(space.mkdir("", ".config")).rejects.toThrow(/hidden/);
    await expect(space.move("notes.txt", undefined, ".notes.txt")).rejects.toThrow(/hidden/);
    await expect(space.move("missing.txt", undefined, "found.txt")).rejects.toThrow(/no such/);
  });

  it("makes folders, renames, moves, takes uploads and deletes", async () => {
    expect(await space.mkdir("", "Trips")).toBe("Trips");
    await expect(space.mkdir("", "Trips")).rejects.toThrow(/exists/);
    await expect(space.mkdir("", "a/b")).rejects.toThrow(/name/);
    expect(await space.move("notes.txt", "Trips", "notes.txt")).toBe("Trips/notes.txt");
    expect(await space.move("Trips/notes.txt", undefined, "Italy.txt")).toBe("Trips/Italy.txt");
    await expect(space.move("Trips", "Trips", "Trips")).rejects.toThrow(/itself/);

    const upload = join(work, "up.jpg");
    await writeFile(upload, "jpg");
    expect(await space.put(upload, "Trips", "Rome/day 1.jpg")).toBe("Trips/Rome/day 1.jpg");
    await writeFile(upload, "jpg2");
    expect(await space.put(upload, "Trips", "Rome/day 1.jpg")).toBe("Trips/Rome/day 1 (2).jpg");
    expect(await readdir(join(root, "Trips", "Rome"))).toHaveLength(2);

    await space.remove("Trips");
    expect((await space.list("")).map((e) => e.name)).not.toContain("Trips");
    await expect(space.remove("")).rejects.toThrow(/itself/);
  });

  it("only lets people look when it isn't theirs to change", async () => {
    const look = new FileSpace(root, { writable: false });
    expect((await look.list("Taxes")).map((e) => e.name)).toEqual(["2024.pdf"]);
    await expect(look.mkdir("", "x")).rejects.toThrow(/only look/);
    await expect(look.remove("Taxes")).rejects.toThrow(/only look/);
  });
});
