// `allod seal open` on encrypted Mail and Messages: a Maildir that mail programs read, and plain
// chat folders again.

import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { MailLibrary } from "@allod/mail-server";
import { MessageLibrary } from "@allod/messages-server";
import { keyPairFromWords, newRecoveryWords } from "@allod/seal";
import { writeRecipients } from "@allod/seal/node";
import { afterAll, beforeAll, expect, it } from "vitest";
import { mail } from "../../apps/mail/server/test/fixtures.ts";
import { openSealedTree } from "../src/seal-open.ts";

let work: string;
let identity: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-seal-open-"));
  const me = await keyPairFromWords(newRecoveryWords());
  identity = me.identity;
  for (const place of ["mail", "messages"])
    await writeRecipients(join(work, place), [{ recipient: me.recipient, comment: "anna" }]);
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
  await rm(`${work}-out`, { recursive: true, force: true });
});

it("opens encrypted mail as a Maildir and encrypted chats as chat folders", async () => {
  const lib = await MailLibrary.open(join(work, "mail"));
  await lib.setEncryption(true);
  await lib.add(
    "anna@example.org",
    "INBOX",
    mail({ id: "x@y", subject: "Harbour", text: "at dawn" }),
    {
      flags: "S",
    },
  );
  await lib.settle();
  lib.close();
  await writeFile(join(work, "messages", "allod.toml"), '[layout]\ndefault_timezone = "UTC"\n');
  const chats = await MessageLibrary.open(join(work, "messages"), {
    lookupKey: new Uint8Array(32).fill(3),
  });
  await chats.setEncryption(true);
  const photo = await chats.stage(Readable.from([Buffer.from("PICTURE")]));
  await chats.importChat(
    { service: "whatsapp", title: "Dora", kind: "direct" },
    [
      {
        id: "d1",
        time: "2024-05-01T10:00:00Z",
        sender: "Dora",
        text: "hello",
        attachments: [{ name: "IMG-1.jpg", file: photo, kind: "image" }],
      },
    ],
    "test",
  );

  await expect(openSealedTree(work, join(work, "inside"), identity)).rejects.toThrow(/inside/);
  const out = `${work}-out`;
  const summary = await openSealedTree(work, out, identity);
  expect(summary.failed).toEqual([]);
  const cur = join(out, "mail", "anna@example.org", "INBOX", "cur");
  const [file] = await readdir(cur);
  expect(file).toMatch(/:2,S$/);
  expect(await readFile(join(cur, file as string), "utf8")).toContain("Subject: Harbour");
  const chat = join(out, "messages", "whatsapp", "Dora");
  expect(await readFile(join(chat, "chat.toml"), "utf8")).toContain('title = "Dora"');
  const line = JSON.parse((await readFile(join(chat, "messages.jsonl"), "utf8")).trim());
  expect(line).toMatchObject({
    id: "d1",
    text: "hello",
    attachments: [{ file: "media/IMG-1.jpg" }],
  });
  expect(await readFile(join(chat, "media", "IMG-1.jpg"), "utf8")).toBe("PICTURE");
  // A plain copy reads as an archive again.
  const again = await MessageLibrary.open(join(out, "messages"));
  expect((await again.chats()).map((c) => [c.title, c.count])).toEqual([["Dora", 1]]);
});
