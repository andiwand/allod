import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyPairFromWords, newRecoveryWords } from "@allod/seal";
import { writeRecipients } from "@allod/seal/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isSealedBytes, MailLibrary, MailLocked } from "../src/index.ts";
import { mail } from "./fixtures.ts";

let work: string;
let identity: string;
let other: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-mail-sealed-"));
  const me = await keyPairFromWords(newRecoveryWords());
  identity = me.identity;
  other = (await keyPairFromWords(newRecoveryWords())).identity;
  await writeRecipients(join(work, "mail"), [{ recipient: me.recipient, comment: "anna" }]);
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

/** Every file under a folder, as text (to look for what must not be there). */
async function everything(dir: string): Promise<string> {
  let out = "";
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    out += (await readFile(join(e.parentPath, e.name))).toString("latin1");
  }
  return out;
}

async function whereIs(dir: string, word: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true }))
    if (
      e.isFile() &&
      (await readFile(join(e.parentPath, e.name))).toString("latin1").includes(word)
    )
      out.push(join(e.parentPath, e.name));
  return out;
}

describe("an archive that encrypts", () => {
  it("keeps messages and what they say encrypted; a key opens them in memory", async () => {
    const root = join(work, "mail");
    let lib = await MailLibrary.open(root);
    // Some plain mail first, then encryption turned on and what is there encrypted.
    await lib.add(
      "anna@example.org",
      "INBOX",
      mail({ id: "p1@x", subject: "Plain pancakes", text: "Secret recipe of grandma" }),
    );
    await lib.settle();
    expect(lib.search("pancakes")).toHaveLength(1);
    await lib.setEncryption(true);
    expect(await lib.encryptExisting()).toBe(1);
    await lib.add(
      "anna@example.org",
      "INBOX",
      mail({
        id: "s1@x",
        subject: "Hidden lighthouse",
        from: "Mara <mara@example.net>",
        text: "Meet at the old lighthouse",
      }),
      { flags: "S" },
    );
    await lib.add(
      "anna@example.org",
      "INBOX",
      mail({
        id: "s2@x",
        subject: "Re: Hidden lighthouse",
        inReplyTo: "s1@x",
        text: "Yes, at nine",
      }),
    );
    // The same message again: not stored twice, though encrypted.
    expect(
      (
        await lib.add(
          "anna@example.org",
          "INBOX",
          mail({
            id: "s2@x",
            subject: "Re: Hidden lighthouse",
            inReplyTo: "s1@x",
            text: "Yes, at nine",
          }),
        )
      ).status,
    ).toBe("duplicate");
    await lib.settle();

    // Locked: when, folder and flags only.
    const locked = lib.messages({ folder: "INBOX" });
    expect(locked).toHaveLength(3);
    expect(locked.every((m) => m.encrypted && m.locked && m.subject === "")).toBe(true);
    expect(lib.search("lighthouse")).toEqual([]);
    expect(lib.search("pancakes")).toEqual([]);
    await expect(lib.message(locked[0]?.uid as string)).rejects.toBeInstanceOf(MailLocked);
    expect((await lib.folders()).find((f) => f.path === "INBOX")).toMatchObject({
      total: 3,
      unread: 2,
    });

    // Nothing of what they say is on disk: not in the files, not in the index.
    lib.close();
    const disk = await everything(root);
    for (const word of ["lighthouse", "pancakes", "grandma", "mara@example.net", "Mara"])
      expect(disk.includes(word), `${word} in ${await whereIs(root, word)}`).toBe(false);
    const files = await readdir(join(root, "anna@example.org", "INBOX", "cur"));
    for (const f of files)
      expect(isSealedBytes(await readFile(join(root, "anna@example.org", "INBOX", "cur", f)))).toBe(
        true,
      );

    // Opened with the key: everything, threads too.
    lib = await MailLibrary.open(root);
    expect(await lib.unlock(other)).toBeUndefined();
    const view = await lib.unlock(identity);
    expect(view).toBeDefined();
    const open = lib.messages({ folder: "INBOX" }, view);
    expect(open.map((m) => m.subject).sort()).toEqual([
      "Hidden lighthouse",
      "Plain pancakes",
      "Re: Hidden lighthouse",
    ]);
    expect(open.every((m) => m.encrypted && !m.locked)).toBe(true);
    expect(lib.search("lighthouse", {}, view)).toHaveLength(2);
    expect(lib.search("from:mara", {}, view).map((m) => m.subject)).toEqual(["Hidden lighthouse"]);
    const reply = open.find((m) => m.subject.startsWith("Re:"));
    expect(lib.thread(reply?.uid as string, view)).toHaveLength(2);
    const detail = await lib.message(reply?.uid as string, view);
    expect(detail?.text).toContain("Yes, at nine");
    // Another key, or none, sees the outline only.
    expect(lib.search("lighthouse", {}, { identity: other })).toEqual([]);
    expect(lib.search("lighthouse")).toEqual([]);
    // Changes while open reach both.
    await lib.setFlags(reply?.uid as string, { flagged: true });
    expect(lib.messages({ flagged: true }, view).map((m) => m.subject)).toEqual([
      "Re: Hidden lighthouse",
    ]);
    expect(lib.messages({ flagged: true })).toHaveLength(1);
    await lib.delete([reply?.uid as string]);
    expect(lib.search("nine", {}, view)).toEqual([]);
    // New mail while open shows at once.
    await lib.add("anna@example.org", "INBOX", mail({ id: "s3@x", subject: "Lighthouse photos" }));
    expect(lib.search("lighthouse", {}, view)).toHaveLength(2);
    lib.lock();
    expect(lib.search("lighthouse", {}, view)).toEqual([]);
    lib.close();

    // The cache gone: the outline comes back from the files, what they say with the key.
    await rm(join(root, ".allod"), { recursive: true });
    lib = await MailLibrary.open(root);
    expect(lib.messages()).toHaveLength(3);
    // Its fingerprint is known without the key: the same mail isn't stored twice.
    const lighthouse = mail({ id: "s3@x", subject: "Lighthouse photos" });
    expect((await lib.add("anna@example.org", "INBOX", lighthouse)).status).toBe("duplicate");
    const again = await lib.unlock(identity);
    expect(lib.search("lighthouse", {}, again)).toHaveLength(2);
    expect(lib.search("pancakes", {}, again)).toHaveLength(1);
    lib.close();
  });
});
