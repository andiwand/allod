// Encrypted items in a folder: listed with their names lines, moved and copied with them.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newEntryKey, newId, sealName } from "@allod/seal";
import { appendName } from "@allod/seal/node";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FileSpace } from "../src/index.ts";

let root: string;
let space: FileSpace;
let id: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "allod-files-enc-"));
  await mkdir(join(root, "Trip"));
  id = newId();
  await writeFile(join(root, "Trip", `${id}.age`), "age-encryption.org/v1\n…");
  const entry = await newEntryKey([
    "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p",
  ]);
  await appendName(
    join(root, "Trip"),
    sealName(entry, id, { name: "a.jpg", type: "image/jpeg", size: 1, modified: "" }),
  );
  space = new FileSpace(root, { writable: true });
});

afterEach(() => rm(root, { recursive: true, force: true }));

it("copies a folder with the names of the encrypted items in it", async () => {
  await space.copy("Trip", "", "Trip copy");
  const copied = await space.list("Trip copy");
  expect(copied).toHaveLength(1);
  expect(copied[0]?.encrypted?.id).toBe(id);
});

it("moves an encrypted item with its names line, under its own name only", async () => {
  await space.mkdir("", "Other");
  await expect(space.move(`Trip/${id}.age`, "Other", "a.jpg")).rejects.toThrow(
    /renamed in the app/,
  );
  await space.move(`Trip/${id}.age`, "Other", `${id}.age`);
  expect((await space.list("Other"))[0]?.encrypted?.id).toBe(id);
  expect(await space.list("Trip")).toEqual([]);
});
