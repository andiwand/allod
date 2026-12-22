// Labels: kept in the folder, going along with what they are on, and "All files" by them.

import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newEntryKey, newId, openName, sealName } from "@allod/seal";
import { appendName } from "@allod/seal/node";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FileBin, FileIndex, FileSpace, ITEMS_FILE } from "../src/index.ts";

let work: string;
let root: string;
let space: FileSpace;
let index: FileIndex;
const put = (path: string, text: string) => writeFile(join(root, path), text);
const labelsIn = async (path: string) =>
  Object.fromEntries(
    (await space.list(path, { labels: true })).map((e) => [e.name, e.labels ?? []]),
  );
const names = (query: Parameters<FileIndex["all"]>[0] = {}) =>
  index.all(query).entries.map((e) => e.path);

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-labels-"));
  root = join(work, "place");
  await mkdir(join(root, "Taxes"), { recursive: true });
  await mkdir(join(root, "Phones"));
  await put("loose.pdf", "loose");
  await put("Taxes/2024.pdf", "twenty twenty-four");
  await put("Phones/IMG_1.jpg", "picture");
  space = new FileSpace(root, { writable: true });
  index = new FileIndex(join(work, "index.sqlite"), root);
});

afterEach(async () => {
  index.close();
  await rm(work, { recursive: true, force: true });
});

it("adds and takes away labels, upper and lower case the same", async () => {
  await space.label(["loose.pdf", "Taxes/2024.pdf"], { add: ["Tax", " to  do "] });
  await space.label(["loose.pdf"], { add: ["TAX"], remove: ["To Do"] });
  expect(await labelsIn("")).toMatchObject({ "loose.pdf": ["Tax"], Taxes: [] });
  expect(await labelsIn("Taxes")).toEqual({ "2024.pdf": ["Tax", "to do"] });
  // Not told to who isn't asked to see them (a share link).
  expect((await space.list("Taxes"))[0]?.labels).toBeUndefined();
  await expect(space.label(["loose.pdf"], { add: ["x".repeat(65)] })).rejects.toThrow(/label/);
  await expect(space.label(["loose.pdf", "gone"], { add: ["a"] })).rejects.toThrow(/no such/);
  expect((await labelsIn(""))["loose.pdf"]).toEqual(["Tax"]);
  // Without labels left, nothing is left in the folder.
  await space.label(["loose.pdf"], { remove: ["tax"] });
  await expect(readFile(join(root, ITEMS_FILE))).rejects.toThrow(/ENOENT/);
});

it("keeps labels through a rename, a move, a copy and saving", async () => {
  await space.label(["loose.pdf"], { add: ["a"] });
  await space.move("loose.pdf", "Taxes", "moved.pdf");
  expect(await labelsIn("Taxes")).toMatchObject({ "moved.pdf": ["a"] });
  await space.copy("Taxes", "", "Copy");
  expect(await labelsIn("Copy")).toMatchObject({ "moved.pdf": ["a"] });
  await space.write("Taxes/moved.pdf", (async function* () {})(), { overwrite: true });
  expect(await labelsIn("Taxes")).toMatchObject({ "moved.pdf": ["a"] });
  // Some apps save by moving a new file over the old one.
  await put("tmp.pdf", "new");
  await space.move("tmp.pdf", "Taxes", "moved.pdf", { overwrite: true });
  expect(await labelsIn("Taxes")).toMatchObject({ "moved.pdf": ["a"] });
  // A new file of a name that is gone starts without.
  await rm(join(root, "Taxes", "moved.pdf"));
  await space.write("Taxes/moved.pdf", (async function* () {})());
  expect(await labelsIn("Taxes")).toMatchObject({ "moved.pdf": [] });
});

it("counts a label once whatever its case, umlauts too", async () => {
  await space.label(["loose.pdf"], { add: ["Ärzte"] });
  await space.label(["Taxes/2024.pdf"], { add: ["ärzte"] });
  await index.list(root);
  expect(index.labels()).toEqual([{ name: "Ärzte", count: 2 }]);
  expect(names({ labels: ["ÄRZTE"] })).toHaveLength(2);
});

it("gives labels back from the bin", async () => {
  await space.label(["loose.pdf"], { add: ["a"] });
  await space.hideFolder("Phones", true);
  const bin = new FileBin(space);
  const file = await bin.trash("loose.pdf", "anna");
  const folder = await bin.trash("Phones", "anna");
  await put("loose.pdf", "another");
  expect((await labelsIn(""))["loose.pdf"]).toEqual([]);
  await bin.restore(file.id);
  await bin.restore(folder.id);
  expect(await labelsIn("")).toMatchObject({ "loose.pdf": [], "loose (restored).pdf": ["a"] });
  expect((await space.list("", { labels: true })).find((e) => e.name === "Phones")?.hidden).toBe(
    true,
  );
});

it("lists every file, by date, label and kind, without folders kept out", async () => {
  await utimes(join(root, "loose.pdf"), 1000, 1000);
  await utimes(join(root, "Taxes", "2024.pdf"), 2000, 2000);
  await utimes(join(root, "Phones", "IMG_1.jpg"), 3000, 3000);
  await space.label(["Taxes"], { add: ["tax"] });
  await index.list(root);
  // By the file's own date, not when it came here.
  expect(names()).toEqual(["Phones/IMG_1.jpg", "Taxes/2024.pdf", "loose.pdf"]);
  expect(names({ reverse: true })[0]).toBe("loose.pdf");
  expect(names({ sort: "name" })[0]).toBe("Taxes/2024.pdf");
  expect(names({ kind: "picture" })).toEqual(["Phones/IMG_1.jpg"]);
  expect(names({ limit: 1, offset: 1 })).toEqual(["Taxes/2024.pdf"]);
  // A folder's label counts for what is in it.
  expect(names({ labels: ["TAX"] })).toEqual(["Taxes/2024.pdf"]);
  expect(index.all({ labels: ["tax"] }).entries[0]).toMatchObject({ inherited: ["tax"] });
  expect(index.labels()).toEqual([{ name: "tax", count: 1 }]);

  await space.hideFolder("Phones", true);
  await space.label(["loose.pdf"], { add: ["paper"] });
  await index.list(root);
  expect(names()).toEqual(["Taxes/2024.pdf", "loose.pdf"]);
  expect(index.all().total).toBe(2);
  expect(index.search("paper").map((h) => h.path)).toEqual(["loose.pdf"]);
  // Kept out of the list, not of search.
  expect(index.search("img_1")).toHaveLength(1);
  await space.hideFolder("Phones", false);
  await index.list(root);
  expect(names()).toHaveLength(3);
});

it("finds a labelled file again that something else moved, edited since or not", async () => {
  await space.label(["loose.pdf"], { add: ["a"] });
  await put("loose.pdf", "edited since it was labelled");
  await index.list(root);
  await rename(join(root, "loose.pdf"), join(root, "Taxes", "renamed.pdf"));
  await index.list(root);
  const moved = await index.moved();
  expect(moved).toEqual([{ from: "loose.pdf", to: "Taxes/renamed.pdf" }]);
  expect(await space.followLabels("loose.pdf", "Taxes/renamed.pdf")).toBe(true);
  expect(await labelsIn("Taxes")).toMatchObject({ "renamed.pdf": ["a"] });
  // A folder something else renamed has its labels in it.
  await rename(join(root, "Taxes"), join(root, "Tax"));
  await index.list(root);
  expect(names({ labels: ["a"] })).toEqual(["Tax/renamed.pdf"]);
});

it("doesn't guess between two files alike", async () => {
  await space.label(["loose.pdf"], { add: ["a"] });
  await index.list(root);
  await rm(join(root, "loose.pdf"));
  for (const name of ["one.pdf", "two.pdf"]) {
    await put(name, "loose");
    await utimes(join(root, name), 5000, 5000);
  }
  await put("three.pdf", "loose");
  await index.list(root);
  expect(await index.moved()).toEqual([]);
});

it("keeps what was known when the folder isn't there", async () => {
  await index.list(root);
  await rename(root, `${root}-away`);
  await expect(index.list(root)).rejects.toThrow(/ENOENT/);
  expect(index.all().total).toBe(3);
});

it("seals an encrypted item's labels in its name, never beside it", async () => {
  const entry = await newEntryKey([
    "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p",
  ]);
  const id = newId();
  await put(`${id}.age`, "age-encryption.org/v1\n…");
  const line = sealName(entry, id, {
    name: "a.pdf",
    type: "",
    size: 1,
    modified: "",
    labels: ["secret"],
  });
  await appendName(root, line);
  expect(openName(entry.key, line).labels).toEqual(["secret"]);
  await expect(space.label([`${id}.age`], { add: ["secret"] })).rejects.toThrow(/encrypted/);
  await index.list(root);
  expect(names()).not.toContain(`${id}.age`);
  expect(index.sealed().files).toMatchObject([{ path: `${id}.age`, encrypted: { id } }]);
});
