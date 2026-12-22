// Loose files: released from their folders, put back, tidied up; and the ids behind it.

import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newEntryKey, newId, sealName } from "@allod/seal";
import { appendName } from "@allod/seal/node";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FileBin, FileIndex, FileSpace, isShelf, looseItem, shelfFor } from "../src/index.ts";

let work: string;
let root: string;
let space: FileSpace;
const NOV = new Date("2025-11-05T10:00:00Z");
const put = async (path: string, text = path, date = NOV) => {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), text);
  await utimes(join(root, path), date, date);
};
const loose = async () =>
  Object.fromEntries((await space.loose()).map((e) => [e.path, e.from ?? null]));
const there = (path: string) =>
  stat(join(root, path)).then(
    () => true,
    () => false,
  );
const line = async (path: string) => space.labelsAt(join(root, path));
const data = (text: string) =>
  (async function* () {
    yield new TextEncoder().encode(text);
  })();

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-loose-"));
  root = join(work, "place");
  await put("Taxes/2024/Invoice.pdf");
  await put("Taxes/Notes.txt");
  await put("top.txt");
  space = new FileSpace(root, { writable: true });
});
afterEach(() => rm(work, { recursive: true, force: true }));

it("knows what is loose by its path", () => {
  expect(looseItem("a.txt", false)).toBe("a.txt");
  expect(looseItem("Folder", true)).toBeUndefined();
  expect(looseItem("Folder/a.txt", false)).toBeUndefined();
  expect(looseItem("Unsorted/2025/2025-11/a.txt", false)).toBe("Unsorted/2025/2025-11/a.txt");
  expect(looseItem("Unsorted/2025/2025-11/Site/x/a.txt", false)).toBe("Unsorted/2025/2025-11/Site");
  // The user's own things in a folder of this name are loose too, never hidden.
  expect(looseItem("Unsorted/Mine", true)).toBe("Unsorted/Mine");
  expect(looseItem("Unsorted/2025", false)).toBe("Unsorted/2025");
  expect(looseItem("Unsorted/2025", true)).toBeUndefined();
  expect(isShelf("Unsorted/2025/2025-11")).toBe(true);
  expect(isShelf("Unsorted/2025/2025-11/Site")).toBe(false);
  const now = new Date("2026-12-22T00:00:00Z");
  expect(shelfFor(NOV, now)).toBe("Unsorted/2025/2025-11");
  expect(shelfFor(new Date(0), now)).toBe("Unsorted/2026/2026-12");
});

it("releases a file and puts it back, labels and all", async () => {
  await space.label(["Taxes/2024/Invoice.pdf"], { add: ["tax"] });
  const id = (await line("Taxes/2024/Invoice.pdf"))?.id;
  expect(id).toMatch(/^[a-z2-7]{26}$/);
  const [moved] = await space.release("Taxes/2024/Invoice.pdf");
  expect(moved?.to).toBe("Unsorted/2025/2025-11/Invoice.pdf");
  expect(await line(moved?.to ?? "")).toMatchObject({
    id,
    labels: ["tax"],
    from: "Taxes/2024/Invoice.pdf",
  });
  await expect(space.release(moved?.to ?? "")).rejects.toThrow(/no folder already/);
  // Another of its name in the same month.
  await put("Taxes/2024/Invoice.pdf", "another");
  expect((await space.release("Taxes/2024/Invoice.pdf"))[0]?.to).toBe(
    "Unsorted/2025/2025-11/Invoice (2).pdf",
  );
  // The folder is gone meanwhile: made again, and each back under its own name.
  await rm(join(root, "Taxes"), { recursive: true });
  expect((await space.putBack("Unsorted/2025/2025-11/Invoice (2).pdf")).to).toBe(
    "Taxes/2024/Invoice.pdf",
  );
  expect((await space.putBack(moved?.to ?? "")).to).toBe("Taxes/2024/Invoice (2).pdf");
  const back = await line("Taxes/2024/Invoice (2).pdf");
  expect(back).toMatchObject({ id, labels: ["tax"] });
  expect(back?.from).toBeUndefined();
  expect(await loose()).toEqual({ "top.txt": null });
});

it("puts a loose file into another folder, and follows a folder that was renamed", async () => {
  const [a] = await space.release("Taxes/2024/Invoice.pdf");
  const [b] = await space.release("Taxes/Notes.txt");
  await space.move("Taxes", undefined, "Money");
  expect(await line(a?.to ?? "")).toMatchObject({ from: "Money/2024/Invoice.pdf" });
  await space.move(b?.to ?? "", "Money", "Notes.txt");
  expect(await line("Money/Notes.txt")).toBeUndefined();
  await expect(space.putBack("Money/Notes.txt")).rejects.toThrow(/isn't known/);
  expect((await space.putBack(a?.to ?? "")).to).toBe("Money/2024/Invoice.pdf");
});

it("releases a folder as a whole", async () => {
  await space.label(["Taxes"], { add: ["money"] });
  const [moved] = await space.release("Taxes");
  const to = moved?.to ?? "";
  expect(to).toMatch(/^Unsorted\/\d{4}\/\d{4}-\d{2}\/Taxes$/);
  expect(await there(`${to}/2024/Invoice.pdf`)).toBe(true);
  expect(await loose()).toEqual({ "top.txt": null, [to]: "Taxes" });
  expect(await space.countLoose()).toEqual({ all: 2, top: 1 });
  expect((await space.putBack(to)).to).toBe("Taxes");
  expect(await line("Taxes")).toMatchObject({ labels: ["money"] });
});

it("takes a folder apart, and each file back to its place", async () => {
  await space.label(["Taxes/2024"], { add: ["old"] });
  await put("Taxes/.DS_Store", "x");
  const [whole] = await space.release("Taxes");
  const moved = await space.release(whole?.to ?? "", { apart: true, label: "Taxes" });
  expect(moved).toHaveLength(2);
  expect(await there(whole?.to ?? "")).toBe(false);
  expect(await line("Unsorted/2025/2025-11/Invoice.pdf")).toMatchObject({
    labels: ["Taxes", "old"],
    from: "Taxes/2024/Invoice.pdf",
  });
  for (const m of moved) await space.putBack(m.to);
  expect(await there("Taxes/2024/Invoice.pdf")).toBe(true);
  expect(await there("Taxes/Notes.txt")).toBe(true);
  // What isn't listed is never lost: such a folder stays.
  await put("Taxes/.git/config", "x");
  await space.release("Taxes", { apart: true });
  expect(await readdir(join(root, "Taxes"))).toContain(".git");
});

it("keeps encrypted folders whole, and their names with them", async () => {
  const key = await newEntryKey(["age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p"]);
  const dir = newId();
  const seal = (id: string, name: string, isDir: boolean) =>
    sealName(key, id, { name, type: "", size: 1, modified: NOV.toISOString() }, isDir);
  await appendName(join(root, "Taxes"), seal(dir, "Secret", true));
  const file = newId();
  await put(`Taxes/${dir}/${file}.age`, "sealed");
  await appendName(join(root, "Taxes", dir), seal(file, "Will.pdf", false));
  await expect(space.release("Taxes", { apart: true })).rejects.toThrow(/as a whole/);
  expect(await there("Taxes/Notes.txt")).toBe(true);
  const [one] = await space.release(`Taxes/${dir}/${file}.age`);
  expect(one?.encrypted?.id).toBe(file);
  expect((await space.loose()).find((e) => e.path === one?.to)?.encrypted?.id).toBe(file);
  expect((await line(one?.to ?? ""))?.id).toBe(file);
  await space.putBack(one?.to ?? "");
  const [all] = await space.release(`Taxes/${dir}`);
  expect((await space.loose()).find((e) => e.path === all?.to)?.encrypted?.id).toBe(dir);
  await space.putBack(all?.to ?? "");
  // Its folder gone: it can't be made again without its name.
  const [again] = await space.release(`Taxes/${dir}/${file}.age`);
  await rm(join(root, "Taxes", dir), { recursive: true });
  await expect(space.putBack(again?.to ?? "")).rejects.toThrow(/encrypted folder is gone/);
});

it("tidies up the top, which has nowhere to go back to", async () => {
  await put(".hidden");
  await space.tidy();
  expect(await loose()).toEqual({ "Unsorted/2025/2025-11/top.txt": null });
  expect(await there("Taxes/Notes.txt")).toBe(true);
  expect(await there(".hidden")).toBe(true);
});

it("comes back from the bin as loose as it was", async () => {
  const [moved] = await space.release("Taxes/Notes.txt");
  const bin = new FileBin(space);
  const item = await bin.trash(moved?.to ?? "", "anna");
  expect(await bin.restore(item.id)).toBe(moved?.to);
  expect((await space.putBack(moved?.to ?? "")).to).toBe("Taxes/Notes.txt");
});

it("knows a file deleted and written anew, and gives two of one id to nobody", async () => {
  await space.label(["Taxes/Notes.txt"], { add: ["a"] });
  const id = (await line("Taxes/Notes.txt"))?.id;
  const bin = new FileBin(space);
  const item = await bin.trash("Taxes/Notes.txt", "anna");
  await space.write("Taxes/Notes.txt", data("saved anew"));
  expect(await line("Taxes/Notes.txt")).toMatchObject({ id, labels: ["a"] });
  const old = await bin.restore(item.id);
  const other = await line(old);
  expect(other?.labels).toEqual(["a"]);
  expect(other?.id).not.toBe(id);
  // By a rename, only when a program saves.
  await space.remove("Taxes/Notes.txt");
  await space.move("top.txt", "Taxes", "Notes.txt", { saving: true });
  expect(await line("Taxes/Notes.txt")).toMatchObject({ id });
  await space.copy("Taxes/Notes.txt", "", "Copy.txt");
  expect((await line("Copy.txt"))?.id).not.toBe(id);
});

it("finds a file by its content when its date is lost too, and tells copies apart", async () => {
  await space.label(["Taxes/Notes.txt"], { add: ["a"] });
  const index = new FileIndex(join(work, "index.sqlite"), root);
  const { createHash } = await import("node:crypto");
  const hash = async (path: string) =>
    createHash("sha256")
      .update(await readFile(join(root, path)))
      .digest("hex");
  try {
    await index.list(root);
    const [unnoted] = index.unnoted();
    expect(unnoted?.path).toBe("Taxes/Notes.txt");
    await space.noteFile("Taxes/Notes.txt", { sha256: await hash("Taxes/Notes.txt") });
    await index.list(root);
    expect(index.unnoted()).toEqual([]);
    await rm(join(root, "Taxes/Notes.txt"));
    await put("Letters/Moved.txt", "Taxes/Notes.txt", new Date());
    await index.list(root);
    expect(await index.moved(hash)).toEqual([{ from: "Taxes/Notes.txt", to: "Letters/Moved.txt" }]);
    await space.followLabels("Taxes/Notes.txt", "Letters/Moved.txt");
    await index.list(root);
    await cp(join(root, "Letters"), join(root, "Copied"), { recursive: true });
    await index.list(root);
    expect(index.twins()).toEqual(["Copied/Moved.txt"]);
    await space.renewId("Copied/Moved.txt");
    await index.list(root);
    expect(index.twins()).toEqual([]);
  } finally {
    index.close();
  }
});
