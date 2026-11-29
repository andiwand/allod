// Search in a place: names and document text, brought up to date by reading the folder again.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FileIndex } from "../src/index.ts";

let work: string;
let root: string;
let index: FileIndex;
const textOf = async (abs: string, name: string) =>
  name.endsWith(".txt") ? (await import("node:fs/promises")).readFile(abs, "utf8") : undefined;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-files-search-"));
  root = join(work, "place");
  await mkdir(join(root, "Taxes 2024"), { recursive: true });
  await writeFile(join(root, "Taxes 2024", "receipts.txt"), "Dentist bill, paid in March");
  await writeFile(join(root, "Holiday plan.txt"), "Train to Trieste");
  await writeFile(join(root, ".secret.txt"), "dentist");
  index = new FileIndex(join(work, "cache", "index.sqlite"));
});

afterEach(async () => {
  index.close();
  await rm(work, { recursive: true, force: true });
});

it("finds names and words in documents, not hidden files", async () => {
  expect(await index.refresh(root, textOf)).toBe(3);
  expect(index.search("taxes").map((h) => h.path)).toEqual(["Taxes 2024"]);
  const dentist = index.search("dent");
  expect(dentist.map((h) => h.path)).toEqual(["Taxes 2024/receipts.txt"]);
  expect(dentist[0]?.snippet).toContain("«Dentist»");
  expect(index.search("trieste train").map((h) => h.path)).toEqual(["Holiday plan.txt"]);
  expect(index.search("")).toEqual([]);
  expect(index.search('" OR *')).toEqual([]);
});

it("follows changes: new, changed and gone files", async () => {
  await index.refresh(root, textOf);
  expect(await index.refresh(root, textOf)).toBe(0);
  await writeFile(join(root, "Holiday plan.txt"), "Ferry to Split");
  await rm(join(root, "Taxes 2024"), { recursive: true });
  await writeFile(join(root, "new.txt"), "dentist again");
  await index.refresh(root, textOf);
  expect(index.search("trieste")).toEqual([]);
  expect(index.search("split").map((h) => h.path)).toEqual(["Holiday plan.txt"]);
  expect(index.search("dentist").map((h) => h.path)).toEqual(["new.txt"]);
});
