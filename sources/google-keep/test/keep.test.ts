// Google Keep from a Takeout into Notes: text and lists, colours, labels, pictures, the bin.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotesLibrary } from "@allod/notes-server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { hasKeep, importKeep } from "../src/index.ts";

let work: string;
let takeout: string;
let notes: NotesLibrary;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-keep-"));
  takeout = join(work, "Takeout");
  const keep = join(takeout, "Keep");
  await mkdir(keep, { recursive: true });
  await writeFile(
    join(keep, "Groceries.json"),
    JSON.stringify({
      title: "Groceries",
      listContent: [
        { text: "Milk", isChecked: false },
        { text: "Eggs", isChecked: true },
      ],
      color: "YELLOW",
      isPinned: true,
      isTrashed: false,
      isArchived: false,
      labels: [{ name: "Home" }],
      createdTimestampUsec: 1714557600000000,
      userEditedTimestampUsec: 1714644000000000,
    }),
  );
  await writeFile(
    join(keep, "2024-05-03T10_00_00.000+02_00.json"),
    JSON.stringify({
      title: "",
      textContent: "Call the plumber\nabout the boiler",
      annotations: [{ url: "https://example.org", title: "Plumber" }],
      attachments: [{ filePath: "boiler.jpg", mimetype: "image/jpeg" }],
      isTrashed: false,
      createdTimestampUsec: 1714723200000000,
    }),
  );
  await writeFile(join(keep, "boiler.jpg"), "jpeg bytes");
  await writeFile(
    join(keep, "Old.json"),
    JSON.stringify({ title: "Old", textContent: "x", isTrashed: true }),
  );
  await writeFile(join(keep, "Labels.txt"), "Home\n");
  notes = new NotesLibrary(join(work, "notes"));
});
afterEach(() => rm(work, { recursive: true, force: true }));

it("imports notes, lists, colours, labels and attachments; the bin stays out", async () => {
  expect(await hasKeep([takeout])).toBe(true);
  expect(await hasKeep([`${work}/nothing`])).toBe(false);
  const s = await importKeep(notes, [takeout]);
  expect(s).toMatchObject({ notes: 2, attachments: 1, trashed: 1, known: 0 });
  const list = await notes.list();
  expect(list.map((n) => n.title).sort()).toEqual(["Call the plumber", "Groceries"]);
  const groceries = await notes.note("Groceries.md");
  expect(groceries.body).toBe("- [ ] Milk\n- [x] Eggs\n");
  expect(groceries).toMatchObject({ pinned: true, color: "yellow", labels: ["Home"] });
  expect(groceries.created).toBe("2024-05-01T10:00:00.000Z");
  const plumber = await notes.note("Call the plumber.md");
  expect(plumber.body).toContain("[Plumber](https://example.org)");
  expect(plumber.attachments).toEqual(["boiler.jpg"]);
  expect(await readFile(await notes.attachment(plumber.path, "boiler.jpg"), "utf8")).toBe(
    "jpeg bytes",
  );
  // Again: nothing doubles.
  const again = await importKeep(notes, [takeout]);
  expect(again).toMatchObject({ notes: 0, known: 2 });
  expect(await notes.list()).toHaveLength(2);
});
