// Telling what was dropped in, by names alone.

import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ZipFile } from "yazl";
import { detect } from "../src/detect.ts";

let work: string;

async function zip(name: string, files: string[]) {
  const path = join(work, name);
  const z = new ZipFile();
  for (const f of files) z.addBuffer(Buffer.from("x"), f);
  z.end();
  await new Promise<void>((resolve, reject) =>
    z.outputStream.pipe(createWriteStream(path)).on("close", resolve).on("error", reject),
  );
  return path;
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-detect-"));
});
afterAll(() => rm(work, { recursive: true, force: true }));

it("tells sources apart by the names in them", async () => {
  const cases: [string[], string | undefined][] = [
    [["Takeout/Google Photos/Photos from 2024/IMG_1.jpg"], "google-takeout"],
    [["_chat.txt", "IMG-1.jpg"], "whatsapp"],
    [["WhatsApp Chat with Anna.txt"], "whatsapp"],
    [["WhatsApp/Databases/msgstore.db.crypt15", "WhatsApp/Media/x.jpg"], "whatsapp-backup"],
    [["ChatExport/result.json"], "telegram"],
    [["Signal/config.json", "Signal/sql/db.sqlite"], "signal"],
    [
      [
        "SignalBackups/files/00/0028ab",
        "SignalBackups/signal-backup-2026-11-30-21-50-30/metadata",
        "SignalBackups/signal-backup-2026-11-30-21-50-30/main",
      ],
      "signal-backup",
    ],
    [["contacts.csv", "message_ABCD1234.csv"], "threema"],
    [["Italy/IMG_1.jpg", "Italy/IMG_1.mov"], "files"],
    [["Takeout/Mail/All mail Including Spam and Trash.mbox"], "mbox"],
    [["Export/Inbox.mbox/mbox", "Export/Inbox.mbox/Info.plist"], "mbox"],
    [["notes.txt"], undefined],
  ];
  for (const [i, [files, kind]] of cases.entries()) {
    expect((await detect(await zip(`${i}.zip`, files))).kinds, files.join(", ")).toEqual(
      kind ? [kind] : [],
    );
  }
  await writeFile(join(work, "IMG_9.HEIC"), "x");
  expect(await detect(join(work, "IMG_9.HEIC"))).toEqual({ kinds: ["files"], media: 1 });
  await mkdir(join(work, "folder"));
  await writeFile(join(work, "folder", "a.jpg"), "x");
  expect(await detect(join(work, "folder"))).toEqual({ kinds: ["files"], media: 1 });
});

it("finds everything in one Takeout part", async () => {
  // Contacts and Calendar in one part: both, not only the first.
  const both = await zip("mixed.zip", [
    "Takeout/Contacts/All Contacts/All Contacts.vcf",
    "Takeout/Contacts/All Contacts/anna.jpg",
    "Takeout/Calendar/anna@gmail.com.ics",
  ]);
  expect((await detect(both)).kinds.sort()).toEqual(["ics", "vcf"]);
  // Drive is files, not photos, however many pictures it has.
  const drive = await zip("drive.zip", [
    "Takeout/Drive/Trips/IMG_1.jpg",
    "Takeout/Drive/Trips/IMG_2.jpg",
    "Takeout/Drive/Thesis.pdf",
    "Takeout/Drive/Old/contacts.vcf",
  ]);
  expect(await detect(drive)).toEqual({ kinds: ["google-drive"], media: 0 });
  // A part with only Gmail's settings: said what it is, not "can't tell".
  const settings = await zip("settings.zip", [
    "Takeout/Mail/User Settings/Filters.json",
    "Takeout/Mail/User Settings/Blocked Addresses.json",
  ]);
  expect(await detect(settings)).toEqual({
    kinds: [],
    media: 0,
    takeout: ["Mail/User Settings"],
  });
});
