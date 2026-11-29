// Notes on disk: Markdown with front matter, titles as file names, one writer at a time.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it } from "vitest";
import { formatNote, NotesLibrary, parseNote } from "../src/index.ts";

let root: string;
let notes: NotesLibrary;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "allod-notes-"));
  notes = new NotesLibrary(root);
});
afterEach(() => rm(root, { recursive: true, force: true }));

it("reads and writes front matter, keeping what it doesn't know", () => {
  const text = `---\nid: abc\ncreated: 2024-05-01T10:00:00Z\nupdated: 2024-05-02T10:00:00Z\npinned: true\ncolor: yellow\nlabels: [home, "to do"]\naliases: [x]\n---\nBuy milk\n`;
  const { meta, body } = parseNote(text);
  expect(meta).toMatchObject({
    id: "abc",
    pinned: true,
    color: "yellow",
    labels: ["home", "to do"],
  });
  expect(meta.extra).toEqual({ aliases: "[x]" });
  expect(body).toBe("Buy milk\n");
  const again = formatNote(
    {
      id: "abc",
      created: "2024-05-01T10:00:00Z",
      updated: "2024-05-02T10:00:00Z",
      labels: ["to do", "yes"],
      extra: { aliases: "[x]" },
    },
    "Buy milk\n",
  );
  expect(parseNote(again).meta).toMatchObject({
    labels: ["to do", "yes"],
    extra: { aliases: "[x]" },
  });
  // Block lists (as Obsidian writes tags) and a file without front matter.
  expect(parseNote("---\ntags:\n  - a\n  - b\n---\nx").meta.labels).toEqual(["a", "b"]);
  expect(parseNote("# Just text").body).toBe("# Just text");
});

it("makes, renames, moves and finds notes; titles are file names", async () => {
  const a = await notes.save({
    title: "Shopping: list",
    body: "- [ ] milk\n- [x] eggs\n",
    labels: ["home"],
  });
  expect(a.path).toBe("Shopping  list.md".replace("  ", " "));
  expect(a.checklist).toEqual({ done: 1, total: 2 });
  const file = await readFile(join(root, a.path), "utf8");
  expect(file).toMatch(/^---\nid: [0-9a-f-]{36}\n/);
  expect(file).toContain("labels: [home]");
  const b = await notes.save({ title: "Shopping list", body: "other" });
  expect(b.path).toBe("Shopping list (2).md");
  // Renamed: the file follows the title; the id stays.
  const renamed = await notes.save({
    path: a.path,
    etag: a.etag,
    title: "Groceries",
    body: a.body,
  });
  expect(renamed.path).toBe("Groceries.md");
  expect(renamed.id).toBe(a.id);
  // Into a notebook, with its attachment.
  await notes.attach(renamed.path, "photo.jpg", Readable.from([Buffer.from("jpeg")]));
  const moved = await notes.move(renamed.path, "Home");
  expect(moved.path).toBe("Home/Groceries.md");
  expect(moved.attachments).toEqual(["photo.jpg"]);
  expect(await readFile(await notes.attachment(moved.path, "photo.jpg"), "utf8")).toBe("jpeg");
  expect(await notes.folders()).toEqual(["Home"]);
  expect((await notes.search("milk")).map((n) => n.path)).toEqual(["Home/Groceries.md"]);
  expect((await notes.search("home eggs")).map((n) => n.path)).toEqual(["Home/Groceries.md"]);
});

it("never overwrites a change made elsewhere", async () => {
  const a = await notes.save({ title: "Plan", body: "one" });
  // Another editor changes the file.
  await new Promise((r) => setTimeout(r, 5));
  await writeFile(join(root, a.path), "---\nid: x\n---\nchanged elsewhere");
  await expect(
    notes.save({ path: a.path, etag: a.etag, title: "Plan", body: "two" }),
  ).rejects.toThrow(/changed elsewhere/);
  expect((await notes.note(a.path)).body).toBe("changed elsewhere");
});

it("reads notes other apps wrote, and refuses paths out of the library", async () => {
  await mkdir(join(root, "Work"));
  await writeFile(join(root, "Work", "Ideas.md"), "No front matter here");
  await mkdir(join(root, ".obsidian"));
  await writeFile(join(root, ".obsidian", "x.md"), "hidden");
  const list = await notes.list();
  expect(list.map((n) => n.path)).toEqual(["Work/Ideas.md"]);
  expect(list[0]?.title).toBe("Ideas");
  await expect(notes.note("../outside.md")).rejects.toThrow(/not a path/);
  await expect(notes.note(".obsidian/x.md")).rejects.toThrow(/not a path/);
});
