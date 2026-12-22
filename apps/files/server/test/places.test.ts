// One file or folder in several folders: it is in one, and others show it too, by its id.

import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { newEntryKey, newId, sealName } from "@allod/seal";
import { appendName } from "@allod/seal/node";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FileBin, FileIndex, FileSpace, ITEMS_FILE, type Places } from "../src/index.ts";

let work: string;
let root: string;
let index: FileIndex;
let space: FileSpace;
const put = async (path: string, text = path) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
};
const shown = async (folder: string) => (await space.extras(folder)).map((e) => e.path).sort();
const file = (path: string) => readFile(join(root, path), "utf8").catch(() => "");

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-places-"));
  root = join(work, "place");
  await put("Taxes/Invoice.pdf");
  await put("Taxes/2024/Return.pdf");
  await put("Club/Minutes.txt");
  await put("Car/Papers.txt");
  index = new FileIndex(join(work, "index.sqlite"), root);
  const fresh = async () => {
    await index.list(root);
    return index;
  };
  const places: Places = {
    paths: async (id, look) => (look ? await fresh() : index).pathsOf(id),
    folders: async (id) => index.foldersShowing(id),
    foldersOf: async (path) => (await fresh()).foldersShowingFrom(path),
    note: (id, folder, on) => index.noteRef(id, folder, on),
  };
  space = new FileSpace(root, { writable: true, places });
});
afterEach(async () => {
  index.close();
  await rm(work, { recursive: true, force: true });
});

it("shows a file in other folders, wherever it goes", async () => {
  await space.addPlace("Taxes/Invoice.pdf", "Club");
  await space.addPlace("Taxes/Invoice.pdf", "Car");
  const [entry] = await space.extras("Club");
  expect(entry).toMatchObject({ name: "Invoice.pdf", path: "Taxes/Invoice.pdf", extra: true });
  const real = async (folder: string) =>
    (await space.list(folder, { labels: true })).find((e) => e.name.startsWith("Inv"));
  expect((await real("Taxes"))?.also).toEqual(["Car", "Club"]);
  // Renamed, moved, released; its folder renamed; the folder showing it renamed, too.
  await space.move("Taxes/Invoice.pdf", undefined, "Invoice 7.pdf");
  expect(await shown("Club")).toEqual(["Taxes/Invoice 7.pdf"]);
  await space.move("Taxes", undefined, "Money");
  await space.move("Club", undefined, "Chess club");
  expect(await shown("Chess club")).toEqual(["Money/Invoice 7.pdf"]);
  const [moved] = await space.release("Money/Invoice 7.pdf");
  expect(await shown("Chess club")).toEqual([moved?.to]);
  // Moved into a folder that shows it: there once.
  await space.move(moved?.to ?? "", "Car", "Invoice.pdf");
  expect(await shown("Car")).toEqual([]);
  expect((await real("Car"))?.also).toEqual(["Chess club"]);
  // Taken out of the last other folder: only the entry goes, and nothing is left to remember.
  await space.removePlace("Chess club", entry?.id ?? "");
  expect(await file("Car/Invoice.pdf")).toBe("Taxes/Invoice.pdf");
  expect(await file(`Chess club/${ITEMS_FILE}`)).toBe("");
  expect(await file(`Car/${ITEMS_FILE}`)).toBe("");
  await expect(space.removePlace("Chess club", entry?.id ?? "")).rejects.toThrow(/isn't shown/);
});

it("goes with the file to the bin and back, and with its folder", async () => {
  await space.addPlace("Taxes/2024/Return.pdf", "Club");
  expect(await space.shownIn("Taxes")).toEqual(["Club"]);
  const bin = new FileBin(space);
  const item = await bin.trash("Taxes", "anna");
  expect(await shown("Club")).toEqual([]);
  await bin.restore(item.id);
  expect(await shown("Club")).toEqual(["Taxes/2024/Return.pdf"]);
  const one = await bin.trash("Taxes/2024/Return.pdf", "anna");
  expect(await shown("Club")).toEqual([]);
  await bin.restore(one.id);
  expect(await shown("Club")).toEqual(["Taxes/2024/Return.pdf"]);
  // The folder that shows it goes: the file stays.
  await bin.trash("Club", "anna");
  expect(await file("Taxes/2024/Return.pdf")).not.toBe("");
});

it("shows folders too, but none in itself, and only what is there", async () => {
  await space.addPlace("Taxes/2024", "Club");
  await space.addPlace("Club", "Taxes");
  expect(await shown("Club")).toEqual(["Taxes/2024"]);
  expect(await space.countExtras("Taxes")).toBe(1);
  await expect(space.addPlace("Taxes", "Taxes/2024")).rejects.toThrow(/in itself/);
  await expect(space.addPlace("Taxes", "Taxes")).rejects.toThrow(/in itself/);
  await expect(space.addPlace("Taxes/Invoice.pdf", "Taxes")).rejects.toThrow(/already/);
  await expect(space.addPlace("Taxes/Invoice.pdf", "")).rejects.toThrow(/only shown in folders/);
  await expect(space.addPlace("nothing", "Club")).rejects.toThrow(/no such file/);
  // A reference written by hand leads nowhere outside, and to nothing hidden.
  const ref = newId();
  for (const path of ["../secret", ".hidden", "Taxes/../../secret"])
    await writeFile(join(root, "Car", ITEMS_FILE), `${JSON.stringify({ ref, path })}\n`);
  expect(await shown("Car")).toEqual([]);
  // A shared folder's own view shows only what is in it.
  const shared = new FileSpace(join(root, "Club"), { writable: true });
  expect(await shared.extras("")).toEqual([]);
  await expect(shared.addPlace("Minutes.txt", "")).rejects.toThrow(/one folder only/);
});

it("finds what another program moved, and keeps a copied folder's things apart", async () => {
  await space.addPlace("Taxes/Invoice.pdf", "Club");
  await index.list(root);
  await rename(join(root, "Taxes"), join(root, "Old taxes"));
  expect(await shown("Club")).toEqual(["Old taxes/Invoice.pdf"]);
  await cp(join(root, "Old taxes"), join(root, "Copy"), { recursive: true });
  await index.list(root);
  for (const path of index.twins()) await space.renewId(path);
  expect(await shown("Club")).toEqual(["Old taxes/Invoice.pdf"]);
  expect((await space.list("Copy", { labels: true })).some((e) => e.also)).toBe(false);
});

it("stays the same thing when it is encrypted, and decrypted again", async () => {
  await space.addPlace("Taxes/Invoice.pdf", "Club");
  const id = (await space.extras("Club"))[0]?.id ?? "";
  const key = await newEntryKey(["age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p"]);
  const details = { name: "Invoice.pdf", type: "", size: 1, modified: new Date().toISOString() };
  await put(`Taxes/${id}.age`, "sealed");
  await appendName(join(root, "Taxes"), sealName(key, id, details, false));
  await space.succeed("Taxes/Invoice.pdf", `Taxes/${id}.age`);
  await space.remove("Taxes/Invoice.pdf");
  expect((await space.extras("Club"))[0]).toMatchObject({ encrypted: { id }, id });
  await put("Taxes/Plain again.pdf");
  await space.succeed(`Taxes/${id}.age`, "Taxes/Plain again.pdf");
  await index.list(root);
  expect(index.twins()).toEqual([]);
  await space.remove(`Taxes/${id}.age`);
  expect(await shown("Club")).toEqual(["Taxes/Plain again.pdf"]);
});
