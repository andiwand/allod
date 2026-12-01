// Signal's on-device backup: keys as libsignal derives them (its own test vectors), then a whole
// backup with chats, a group, replies, edits, media, long text, calls, a sticker, and what is
// left out or can't be trusted.

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Message, MessageLibrary } from "@allod/messages-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  backupIdFor,
  backupKey,
  importSignalBackup,
  messageBackupKeys,
  recoveryKey,
} from "../src/index.ts";
import {
  account,
  chat,
  contact,
  group,
  item,
  msg,
  pointer,
  RECOVERY_KEY,
  reaction,
  self,
  standard,
  writeBackup,
} from "./backup-fixtures.ts";

let work: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-signal-backup-"));
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

describe("signal backup keys", () => {
  it("derives them as libsignal does (its test vectors)", () => {
    const key = backupKey(recoveryKey(RECOVERY_KEY));
    expect(key.toString("hex")).toBe(
      "ea26a2ddb5dba5ef9e34e1b8dea1f5ae7f255306a6d2d883e542306eaa9fe985",
    );
    const id = backupIdFor(key, Buffer.from("659aa5f4a28dfcc11ea1b997537a3d95", "hex"));
    expect(id.toString("hex")).toBe("8a624fbc45379043f39f1391cddc5fe8");
    const keys = messageBackupKeys(key, id);
    expect(keys.hmac.toString("hex")).toBe(
      "f425e22a607c529717e1e1b29f9fe139f9d1c7e7d01e371c7753c544a3026649",
    );
    expect(keys.aes.toString("hex")).toBe(
      "e143f4ad5668d8bfed2f88562f0693f53bda2c0e55c9d71730f30e24695fd6df",
    );
  });

  it("takes the key as typed, and refuses what isn't one", () => {
    const plain = RECOVERY_KEY.replace(/ /g, "");
    expect(recoveryKey(RECOVERY_KEY.toUpperCase())).toEqual(Buffer.from(plain));
    expect(recoveryKey(plain.replace(/(.{4})/g, "$1-"))).toEqual(Buffer.from(plain));
    // As Signal shows it: O as "#", 0 as "=" (so they can't be mixed up), in groups.
    const shown = plain
      .toUpperCase()
      .replace(/O/g, "#")
      .replace(/0/g, "=")
      .replace(/(.{4})/g, "$1  ");
    expect(shown).toContain("#");
    expect(shown).toContain("=");
    expect(recoveryKey(shown)).toEqual(Buffer.from(plain));
    expect(() => recoveryKey("123456789012345678901234567890")).toThrow(/this was 30/);
    expect(() => recoveryKey(`${plain.slice(0, 63)}!`)).toThrow(/isn't a letter/);
  });
});

describe("signal backup", () => {
  const MARA = Buffer.from("0f1e2d3c4b5a69788796a5b4c3d2e1f0", "hex");
  const LEA = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const t = (minute: number) => Date.UTC(2024, 7, 16, 18, minute);

  async function backup(dir: string, options: { magic?: boolean } = {}) {
    const files = join(dir, "files");
    await mkdir(files, { recursive: true });
    const photo = await pointer(files, {
      plain: Buffer.from("a photo from signal"),
      contentType: "image/jpeg",
    });
    const voice = await pointer(files, {
      plain: Buffer.from("ogg voice"),
      contentType: "audio/aac",
    });
    const missing = await pointer(files, {
      plain: Buffer.from("never downloaded"),
      contentType: "image/jpeg",
      missing: true,
    });
    const forged = await pointer(files, {
      plain: Buffer.from("not what was sent"),
      contentType: "application/pdf",
      fileName: "plan.pdf",
      badHash: true,
    });
    const long = "A long story. ".repeat(300);
    const longText = await pointer(files, {
      plain: Buffer.from(long),
      contentType: "text/x-signal-plain",
    });
    const sticker = await pointer(files, { plain: Buffer.from("webp"), contentType: "image/webp" });
    const frames = [
      account("Jonas", "Berg"),
      self(1),
      contact(2, MARA, [
        [11, "Mara"],
        [12, "Kurz"],
        [18, "Mara (Vienna)"],
      ]),
      contact(3, LEA, [
        [11, "Lea"],
        [12, "Stein"],
      ]),
      group(4, "Climbing crew"),
      msg([2, msg([1, 5], [6, Buffer.alloc(0)])]), // release notes: no chat of ours
      chat(10, 2),
      chat(11, 4),
      chat(12, 1),
      chat(13, 5),
      item(standard(10, 2, t(10), false, { text: "Switching to Signal" })),
      // An edited reply: revisions before it.
      item([
        ...standard(10, 1, t(11), true, {
          text: "Sure. Pier at 8?",
          quote: [t(10), 2],
          // In Signal's order (sortOrder), not as listed.
          reactions: [
            ["🙏", 1, t(13), 2],
            ["👍", 2, t(12), 1],
          ],
        }),
        [6, msg([1, 10], [2, 1], [3, t(11)], [11, msg([2, msg([1, "Sure."])])])],
      ]),
      item(standard(10, 2, t(12), false, { attachments: [photo] })),
      item(standard(10, 2, t(13), false, { attachments: [voice], voice: true })),
      item([
        [1, 10],
        [2, 2],
        [3, t(14)],
        [10, Buffer.alloc(0)],
        [15, msg([7, msg([1, 1])])],
      ]),
      item(standard(10, 2, t(15), false, { attachments: [missing] })),
      item(standard(10, 2, t(16), false, { text: "the plan", attachments: [forged] })),
      item(standard(10, 1, t(17), true, { text: long.slice(0, 2000), longText })),
      // Deleted for everyone: left out.
      item([
        [1, 10],
        [2, 2],
        [3, t(18)],
        [8, Buffer.alloc(0)],
        [14, Buffer.alloc(0)],
      ]),
      item([
        [1, 10],
        [2, 2],
        [3, t(19)],
        [8, Buffer.alloc(0)],
        [13, msg([1, msg([4, "👍"], [5, sticker])], [2, reaction(["😂", 1, t(20), 1])])],
      ]),
      item(standard(11, 3, t(20), false, { text: "Saturday?" })),
      // Sent in the same moment by two people: the reply answers the one it names.
      item(standard(11, 1, t(20), true, { text: "Sunday?" })),
      item(standard(11, 1, t(21), true, { text: "In!", quote: [t(20), 3] })),
      item([
        [1, 11],
        [2, 3],
        [3, t(22)],
        [8, Buffer.alloc(0)],
        [20, msg([1, "Where?"], [3, [msg([1, "Hall"]), msg([1, "Rock"])]])],
      ]),
      item(standard(12, 1, t(23), true, { text: "remember the milk" })),
      item(standard(13, 5, t(24), false, { text: "What's new in Signal" })),
    ];
    await writeBackup(dir, frames, options);
    return long;
  }

  async function archive(name: string) {
    const root = join(work, name);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "allod.toml"), '[layout]\ndefault_timezone = "Europe/Vienna"\n');
    const library = await MessageLibrary.open(root);
    const read = async (folder: string) =>
      (await readFile(join(root, "signal", folder, "messages.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Message);
    return { root, library, read };
  }

  it("imports chats, a group and notes to self, with replies, edits, media and long texts", async () => {
    const dir = join(work, "SignalBackups");
    const long = await backup(dir);
    const { root, library, read } = await archive("archive");
    const r = await importSignalBackup(library, work, { key: RECOVERY_KEY });
    expect(r.chats.map((c) => [c.title, c.added, c.omitted])).toEqual([
      ["Mara (Vienna)", 9, 2],
      ["Climbing crew", 4, 0],
      ["Note to Self", 1, 0],
    ]);

    const mara = await read("Mara (Vienna)");
    expect(
      mara.map(
        (m) => m.text?.slice(0, 20) ?? m.attachments?.[0]?.kind ?? (m.omitted ? "omitted" : ""),
      ),
    ).toEqual([
      "Switching to Signal",
      "Sure. Pier at 8?",
      "image",
      "voice",
      "📞 Call",
      "omitted",
      "the plan",
      "A long story. A long",
      "sticker",
    ]);
    expect(mara[1]).toMatchObject({
      fromMe: true,
      sender: "Jonas Berg",
      edited: true,
      replyTo: mara[0]?.id,
    });
    expect(mara[0]).toMatchObject({ sender: "Mara (Vienna)", time: "2024-08-16T20:10:00+02:00" });
    expect(mara[1]?.reactions).toEqual([
      { emoji: "👍", sender: "Mara (Vienna)", time: "2024-08-16T20:12:00+02:00" },
      { emoji: "🙏", sender: "Jonas Berg", fromMe: true, time: "2024-08-16T20:13:00+02:00" },
    ]);
    expect(mara[8]?.reactions).toMatchObject([{ emoji: "😂", fromMe: true }]);
    // A file whose content isn't what the backup says was sent is left out.
    expect(mara[6]).toMatchObject({ text: "the plan", omitted: true });
    expect(mara[6]?.attachments ?? []).toEqual([]);
    // The long text in full, from its file.
    expect(mara[7]?.text).toBe(long);
    const media = await readdir(join(root, "signal", "Mara (Vienna)", "media"));
    expect(media).toHaveLength(3);
    const photo = mara[2]?.attachments?.[0]?.file as string;
    // Decrypted, and the padding cut off.
    expect(await readFile(join(root, "signal", "Mara (Vienna)", photo), "utf8")).toBe(
      "a photo from signal",
    );

    const crew = await read("Climbing crew");
    // Sent in the same moment: in the order of their ids; the reply finds the one it names.
    const said = (text: string) => crew.find((m) => m.text === text);
    expect(crew.map((m) => [m.sender, m.text]).sort()).toEqual(
      [
        ["Lea Stein", "Saturday?"],
        ["Jonas Berg", "Sunday?"],
        ["Jonas Berg", "In!"],
        ["Lea Stein", "📊 Where?\n• Hall\n• Rock"],
      ].sort(),
    );
    expect(said("In!")?.replyTo).toBe(said("Saturday?")?.id);
    expect((await read("Note to Self")).map((m) => m.text)).toEqual(["remember the milk"]);

    // Again: nothing doubled.
    const again = await importSignalBackup(library, work, { key: RECOVERY_KEY });
    expect(again.added).toBe(0);
    expect(await read("Mara (Vienna)")).toHaveLength(9);
  });

  it("refuses a wrong key, and reads a backup with a forward-secrecy prefix", async () => {
    const dir = join(work, "other", "SignalBackups");
    await backup(dir, { magic: true });
    const { library } = await archive("archive-2");
    await expect(importSignalBackup(library, dir, { key: "a".repeat(64) })).rejects.toThrow(
      /recovery key doesn't open/,
    );
    const r = await importSignalBackup(library, dir, { key: RECOVERY_KEY, only: "crew" });
    expect(r.chats.map((c) => c.title)).toEqual(["Climbing crew"]);
    await expect(
      importSignalBackup(library, join(work, "nothing-here"), { key: RECOVERY_KEY }),
    ).rejects.toThrow(/no Signal backup here/);
    const newer = join(work, "newer", "SignalBackups");
    await writeBackup(newer, [], { version: 2 });
    await expect(importSignalBackup(library, newer, { key: RECOVERY_KEY })).rejects.toThrow(
      /newer kind \(version 2\)/,
    );
  });
});
