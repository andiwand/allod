// Address books on disk: Google's export split into a file per contact, contacts made and
// changed, what the web doesn't show kept.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ContactsLibrary } from "../src/index.ts";

let root: string;
let c: ContactsLibrary;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "allod-contacts-"));
  c = new ContactsLibrary(join(root, "contacts"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const GOOGLE = `BEGIN:VCARD
VERSION:3.0
FN:Ben Maier
N:Maier;Ben;;;
EMAIL;TYPE=INTERNET;TYPE=HOME:ben@example.org
TEL;TYPE=CELL:+43 660 1234567
BDAY:1990-04-02
ORG:Allod Ltd.
X-CUSTOM:kept
CATEGORIES:myContacts
END:VCARD
BEGIN:VCARD
VERSION:3.0
FN:Clara
EMAIL;TYPE=INTERNET:clara@example.org
END:VCARD
`;

it("imports Google's export again without doubling it", async () => {
  const [book] = await c.books();
  const id = book?.id as string;
  expect(await c.importVcf(id, GOOGLE)).toEqual({ added: 2, updated: 0 });
  expect(await c.importVcf(id, GOOGLE)).toEqual({ added: 0, updated: 2 });
  expect((await c.contacts()).map((x) => x.fullName)).toEqual(["Ben Maier", "Clara"]);
  // A card with the same content as one there is found too, whatever it is called on disk.
  const twice = `${GOOGLE.split("END:VCARD")[0]}END:VCARD\n${GOOGLE.split("END:VCARD")[0]}END:VCARD\n`;
  expect(await c.importVcf(id, twice)).toEqual({ added: 0, updated: 2 });
  expect(await c.contacts()).toHaveLength(2);
});

it("imports Google's contacts, a file each, and changes one keeping what it doesn't show", async () => {
  const [book] = await c.books();
  const id = book?.id as string;
  expect(await c.importVcf(id, GOOGLE)).toEqual({ added: 2, updated: 0 });
  const all = await c.contacts();
  expect(all.map((x) => x.fullName)).toEqual(["Ben Maier", "Clara"]);
  const ben = all[0];
  expect(ben).toMatchObject({
    given: "Ben",
    family: "Maier",
    org: "Allod Ltd.",
    birthday: "1990-04-02",
    emails: [{ value: "ben@example.org", type: "internet" }],
    phones: [{ value: "+43 660 1234567", type: "cell" }],
  });
  const changed = await c.save(
    id,
    { ...(ben as NonNullable<typeof ben>), phones: [{ value: "+43 660 7654321", type: "cell" }] },
    { name: ben?.name as string, etag: ben?.etag as string },
  );
  const text = await readFile(join(root, "contacts", "Contacts", changed.name), "utf8");
  expect(text).toContain("+43 660 7654321");
  expect(text).toContain("X-CUSTOM:kept");
  await expect(
    c.save(
      id,
      { ...(ben as NonNullable<typeof ben>) },
      { name: ben?.name as string, etag: ben?.etag as string },
    ),
  ).rejects.toThrow(/changed elsewhere/);
  const made = await c.save(id, {
    fullName: "",
    given: "Dora",
    family: "Huber",
    emails: [{ value: "dora@example.org", type: "work" }],
    phones: [],
    addresses: [{ value: "Main street 1, Vienna", type: "home" }],
  });
  expect(await c.contact(id, made.name)).toMatchObject({
    fullName: "Dora Huber",
    addresses: [{ value: "Main street 1, Vienna", type: "home" }],
  });
});

it("lists contacts from those kept outside while their files are as they were", async () => {
  let kept: Record<string, { etag: string; contact: { fullName: string } }> = {};
  const cards = {
    load: () => structuredClone(kept) as never,
    save: (all: never) => {
      kept = structuredClone(all);
    },
  };
  const first = new ContactsLibrary(join(root, "kept"), { cards });
  const [book] = await first.books();
  const id = book?.id as string;
  await first.importVcf(id, GOOGLE);
  expect((await first.contacts()).map((x) => x.fullName)).toEqual(["Ben Maier", "Clara"]);
  await new Promise((r) => setTimeout(r, 300));
  expect(Object.keys(kept)).toHaveLength(2);

  // Kept: not read again. Changed: read again.
  for (const k of Object.values(kept))
    if (k.contact.fullName === "Clara") k.contact.fullName = "Clara (kept)";
  const again = new ContactsLibrary(join(root, "kept"), { cards });
  expect((await again.contacts()).map((x) => x.fullName)).toEqual(["Ben Maier", "Clara (kept)"]);
  const clara = (await again.contacts()).find((x) => x.fullName === "Clara (kept)");
  await again.save(
    id,
    { fullName: "Clara Berger", emails: [], phones: [], addresses: [] },
    {
      name: clara?.name as string,
      etag: clara?.etag as string,
    },
  );
  expect((await again.contacts()).map((x) => x.fullName)).toEqual(["Ben Maier", "Clara Berger"]);
});
