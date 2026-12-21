// What a folder holds, app by app, for an admin adding it.

import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hasContent, spareFolder, survey, writable } from "../src/survey.ts";

let work: string;

async function tree(root: string, files: string[]) {
  for (const f of files) {
    const path = join(root, f);
    if (f.endsWith("/")) await mkdir(path, { recursive: true });
    else {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "x");
    }
  }
  return root;
}

const apps = (s: Awaited<ReturnType<typeof survey>>) =>
  s.apps.map((a) => [a.app, a.inPlace ? `in place ${a.inPlace}` : a.path]);

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-survey-"));
});
afterAll(() => rm(work, { recursive: true, force: true }));

it("offers Files for any folder, and Photos to read its pictures in place", async () => {
  const root = await tree(join(work, "family"), [
    "Taxes/2024.pdf",
    "Pictures/Italy/IMG_1.jpg",
    "Pictures/Italy/IMG_2.HEIC",
    "Pictures/clip.mov",
    ".hidden/IMG_9.jpg",
    "README.md",
  ]);
  const s = await survey(root, [], "/data/shared/family/photos");
  expect(s.name).toBe("family");
  expect(apps(s)).toEqual([
    ["files", root],
    ["photos", `in place ${root}`],
  ]);
  expect(s.apps[0]?.found).toBe("5 files in 3 folders");
  expect(s.apps[1]?.path).toBe("/data/shared/family/photos");
  expect(s.apps[1]?.found).toBe("3 photos and videos, read in place");
  expect(s.partial).toBe(false);
});

it("finds Allod's own layouts, as in a user's folder", async () => {
  const root = await tree(join(work, "anna"), [
    "files/letter.odt",
    "photos/allod.toml",
    "photos/library/2024/2024-05/2024-05-01_143012.heic",
    "messages/allod.toml",
    "messages/whatsapp/Ben/chat.toml",
    "messages/whatsapp/Ben/media/IMG-1.jpg",
    "mail/allod.toml",
    "mail/anna@example.org/account.toml",
    "mail/anna@example.org/INBOX/cur/1717230000.M1.allod:2,S",
    "mail/anna@example.org/INBOX/new/",
    "notes/Groceries.md",
    "notes/Home/Plumber.md",
    "calendar/Calendar/calendar.toml",
    "calendar/Calendar/a@allod.ics",
    "contacts/Contacts/addressbook.toml",
    "contacts/Contacts/b.vcf",
  ]);
  const s = await survey(root, [], "/spare");
  expect(apps(s)).toEqual([
    ["files", root],
    ["photos", join(root, "photos")],
    ["mail", join(root, "mail")],
    ["messages", join(root, "messages")],
    ["notes", join(root, "notes")],
    ["calendar", join(root, "calendar")],
    ["contacts", join(root, "contacts")],
  ]);
  const what = Object.fromEntries(s.apps.map((a) => [a.app, a.found]));
  expect(what).toMatchObject({
    messages: "1 chat",
    mail: "1 message",
    notes: "2 notes",
    calendar: "1 event or task",
    contacts: "1 contact",
  });
  // The pictures in the Photos and Messages libraries are theirs: nothing to read in place.
  expect(s.notes).toEqual([]);
});

it("offers Photos in place or the libraries inside, not both", async () => {
  const root = await tree(join(work, "mixed"), [
    "photos/allod.toml",
    "photos/library/2024/a.jpg",
    "Notes/Packing.md",
    "Camera/IMG_1.jpg",
  ]);
  const s = await survey(root, [], "/spare");
  expect(apps(s)).toEqual([
    ["files", root],
    ["photos", join(root, "photos")],
    ["photos", `in place ${root}`],
    ["notes", join(root, "Notes")],
  ]);
  expect(s.apps[2]?.clashes).toEqual(["photos", "notes"]);
  expect(s.apps[2]?.found).toBe("1 photo or video, read in place");
});

it("doesn't offer Photos in place around a library there is", async () => {
  const root = await tree(join(work, "around"), ["Camera/IMG_1.jpg", "notes/x.md"]);
  const s = await survey(
    root,
    [{ id: 7, app: "notes", name: "Ours", path: join(root, "notes") }],
    "/spare",
  );
  expect(apps(s)).toEqual([
    ["files", root],
    ["notes", join(root, "notes")],
  ]);
  expect(s.apps[1]?.existing?.id).toBe(7);
  expect(s.notes[0]).toMatch(/notes library “Ours” is in this folder/);
});

it("is a library itself: no Files on the same folder", async () => {
  const root = await tree(join(work, "Notes"), ["Groceries.md"]);
  const s = await survey(root, [], "/spare");
  expect(apps(s)).toEqual([["notes", root]]);
});

it("marks what is added already", async () => {
  const root = await tree(join(work, "added"), ["a.jpg", "notes/x.md"]);
  const s = await survey(
    root,
    [
      { id: 4, app: "files", name: "Added", path: root },
      { id: 5, app: "photos", name: "Added", path: "/elsewhere", inPlace: root },
    ],
    "/spare",
  );
  expect(s.apps.map((a) => [a.app, a.existing?.id])).toEqual([
    ["files", 4],
    ["photos", 5],
    ["notes", undefined],
  ]);
});

it("says of a folder not there yet whether Allod can make it", async () => {
  const s = await survey(join(work, "nothing", "yet"), [], join(work, "spare", "photos"));
  expect(s).toMatchObject({ exists: false, writable: true, spareWritable: true, apps: [] });
});

it.skipIf(process.getuid?.() === 0)("tells a folder Allod can't write to", async () => {
  const root = await tree(join(work, "read-only"), ["IMG_1.jpg"]);
  await chmod(root, 0o555);
  try {
    expect(await writable(root)).toBe(false);
    expect(await writable(join(root, "below"))).toBe(false);
    const s = await survey(root, [], join(work, "spare2", "photos"));
    expect(s).toMatchObject({ exists: true, writable: false, spareWritable: true });
    expect(s.apps.map((a) => a.app)).toEqual(["files", "photos"]);
  } finally {
    await chmod(root, 0o755);
  }
});

it("keeps a shared Photos library's own data apart, by the folder's name", () => {
  const taken = new Set(["/data/shared/family/photos"]);
  expect(spareFolder("/data/shared", "/mnt/family", (p) => taken.has(p))).toBe(
    "/data/shared/family-2/photos",
  );
  expect(spareFolder("/data/shared", "/mnt/a:b", () => false)).toBe("/data/shared/a_b/photos");
});

it("tells an empty library from one with something in it", async () => {
  const empty = await tree(join(work, "empty-calendar"), [
    "Calendar/calendar.toml",
    ".allod/index.sqlite",
    "Work/",
  ]);
  expect(await hasContent(empty)).toBe(false);
  expect(await hasContent(join(work, "missing"))).toBe(false);
  await tree(empty, ["Calendar/a@allod.ics"]);
  expect(await hasContent(empty)).toBe(true);
});
