import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IncomingMessage, type Message, MessageLibrary } from "@allod/messages-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  backupMessageId,
  decodeProto,
  foldIntoExisting,
  importWhatsAppBackup,
  importWhatsAppExport,
  mediaRelative,
  parseHeader,
  quotedStanzaId,
  sameSender,
} from "../src/index.ts";
import {
  ANNA,
  crypt14KeyFile,
  encryptBackup,
  field,
  GROUP,
  IOS_PHOTO,
  makeAndroidFolder,
  makeIosFolder,
  makeItunesBackup,
  makeWaDb,
  msgstoreBytes,
  PHOTO,
  ROOT_KEY,
} from "./backup-fixtures.ts";

let work: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-whatsapp-backup-"));
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

async function archive(name: string): Promise<MessageLibrary> {
  const root = join(work, name);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "allod.toml"), '[layout]\ndefault_timezone = "Europe/Vienna"\n');
  return MessageLibrary.open(root);
}

async function messagesOf(folder: string): Promise<Message[]> {
  return (await readFile(join(folder, "messages.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Message);
}

const ROOT = Buffer.from(ROOT_KEY, "hex");

describe("the backup container", () => {
  it("decodes protobuf headers", () => {
    const iv = Buffer.alloc(16, 7);
    const header = Buffer.concat([field(1, 1), field(3, field(1, iv)), field(4, field(1, "2.24"))]);
    const fields = decodeProto(header);
    expect(fields.get(1)).toEqual([1]);
    const size = Buffer.from([header.length]);
    expect(parseHeader(Buffer.concat([size, header, Buffer.alloc(40)]))).toEqual({
      format: "crypt15",
      iv,
      offset: header.length + 1,
    });
    // A header of 128 bytes or more has a two-byte size (what once looked like a flag byte).
    const long = Buffer.concat([header, field(9, Buffer.alloc(120))]);
    expect(long.length).toBeGreaterThan(127);
    const r = parseHeader(
      Buffer.concat([Buffer.from([(long.length & 0x7f) | 0x80, long.length >> 7]), long]),
    );
    expect(r.offset).toBe(long.length + 2);
    expect(() => parseHeader(Buffer.from("SQLite format 3\u0000"))).toThrow(/crypt|header/);
  });

  it("finds the media path in old absolute and new relative paths", () => {
    expect(mediaRelative("Media/WhatsApp Images/IMG-1.jpg")).toBe(
      "Media/WhatsApp Images/IMG-1.jpg",
    );
    expect(mediaRelative("/storage/emulated/0/WhatsApp/Media/WhatsApp Video/VID-1.mp4")).toBe(
      "Media/WhatsApp Video/VID-1.mp4",
    );
    expect(mediaRelative("Media/../../etc/passwd")).toBeUndefined();
  });

  it("reads the quoted stanza id from iPhone metadata", () => {
    expect(quotedStanzaId(Buffer.concat([field(1, 3), field(5, "3EB0ABC")]))).toBe("3EB0ABC");
    expect(quotedStanzaId(Buffer.from([0xff]))).toBeUndefined();
  });
});

describe("Android backups", () => {
  it("decrypts a crypt15 backup and imports chats, media, replies and group events", async () => {
    const library = await archive("android");
    const dir = join(work, "phone", "WhatsApp");
    const plain = await msgstoreBytes(join(work, "plain"));
    await makeAndroidFolder(dir, {
      name: "msgstore.db.crypt15",
      content: encryptBackup(plain, ROOT),
    });

    const r = await importWhatsAppBackup(library, join(work, "phone"), {
      key: ROOT_KEY.replace(/(.{4})/g, "$1 "),
    });
    expect(r.platform).toBe("android");
    expect(r.chats.map((c) => [c.title, c.added, c.omitted])).toEqual([
      ["+436641111111", 5, 1],
      ["Family", 5, 0],
    ]);
    // The decrypted copy is gone.
    expect(await readdir(join(library.root, ".allod", "tmp"))).toEqual([]);

    const folder = join(library.root, "whatsapp", "+436641111111");
    const anna = await messagesOf(folder);
    expect(anna.map((m) => [m.sender, m.text, m.attachments?.[0]?.kind, m.omitted])).toEqual([
      ["+436641111111", "Hi there", undefined, undefined],
      ["Me", "Hello Anna", undefined, undefined],
      ["+436641111111", "Look!", "image", undefined],
      ["Me", "Nice", undefined, undefined],
      ["Me", undefined, undefined, true],
    ]);
    expect(anna[0]).toMatchObject({
      id: backupMessageId(ANNA, "3EB0A1"),
      time: "2024-05-01T14:30:12+02:00",
    });
    expect(anna[1]?.fromMe).toBe(true);
    expect(anna[2]?.attachments?.[0]).toMatchObject({
      file: "media/IMG-20240501-WA0003.jpg",
      size: PHOTO.length,
    });
    expect(anna[3]?.replyTo).toBe(anna[2]?.id);
    // Reactions, by whom and when; one taken back is gone.
    expect(anna[1]?.reactions).toEqual([
      { emoji: "❤️", sender: "+436641111111", time: "2024-05-01T14:31:30+02:00" },
    ]);
    expect(anna[2]?.reactions).toEqual([
      { emoji: "😮", sender: "Me", fromMe: true, time: "2024-05-01T14:32:40+02:00" },
    ]);
    expect(anna[0]?.reactions).toBeUndefined();
    const chat = await readFile(join(folder, "chat.toml"), "utf8");
    expect(chat).toContain(`id = "${ANNA}"`);
    expect(chat).toContain("[sources.whatsapp-backup]");

    const family = await messagesOf(join(library.root, "whatsapp", "Family"));
    expect(family.map((m) => [m.kind, m.sender, m.text])).toEqual([
      ["system", undefined, 'You created the group "Family"'],
      ["system", undefined, "You added +436642222222, +436643333333"],
      [undefined, "+436642222222", "Hello all"],
      // Carla wrote under her LID; the backup maps it to her number.
      [undefined, "+436643333333", "Hi"],
      [undefined, "+436642222222", "📍 https://www.openstreetmap.org/?mlat=48.2&mlon=16.37"],
    ]);
    expect(await readFile(join(library.root, "whatsapp", "Family", "chat.toml"), "utf8")).toContain(
      `id = "${GROUP}"`,
    );
    expect(family[2]?.reactions).toMatchObject([{ emoji: "👍", sender: "+436643333333" }]);

    // The same backup again adds nothing.
    const again = await importWhatsAppBackup(library, join(work, "phone"), { key: ROOT_KEY });
    expect(again.added).toBe(0);

    // Imported before Allod kept reactions: the backup again gives the messages theirs.
    const file = join(folder, "messages.jsonl");
    await writeFile(
      file,
      (await readFile(file, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const { reactions: _gone, ...m } = JSON.parse(l) as Message;
          return `${JSON.stringify(m)}\n`;
        })
        .join(""),
    );
    expect((await messagesOf(folder)).some((m) => m.reactions)).toBe(false);
    const filled = await importWhatsAppBackup(library, join(work, "phone"), { key: ROOT_KEY });
    expect(filled.added).toBe(0);
    expect((await messagesOf(folder)).map((m) => m.reactions?.[0]?.emoji)).toEqual([
      undefined,
      "❤️",
      "😮",
      undefined,
      undefined,
    ]);
  });

  it("says clearly when the key is wrong, and when the file is damaged", async () => {
    const library = await archive("wrong-key");
    const plain = await msgstoreBytes(join(work, "plain"));
    const dir = join(work, "wrong");
    await makeAndroidFolder(dir, {
      name: "msgstore.db.crypt15",
      content: encryptBackup(plain, ROOT),
    });
    await expect(importWhatsAppBackup(library, dir, { key: "ab".repeat(32) })).rejects.toThrow(
      /key doesn't fit/,
    );
    await expect(importWhatsAppBackup(library, dir)).rejects.toThrow(/64-digit key/);
    await expect(importWhatsAppBackup(library, dir, { key: "12345" })).rejects.toThrow(
      /neither 64 hex digits nor a key file/,
    );

    const damaged = encryptBackup(plain, ROOT, "crypt15", true);
    damaged[damaged.length - 100] ^= 0xff;
    const dir2 = join(work, "damaged");
    await makeAndroidFolder(dir2, { name: "msgstore.db.crypt15", content: damaged });
    await expect(importWhatsAppBackup(library, dir2, { key: ROOT_KEY })).rejects.toThrow(
      /damaged|key/,
    );
    expect(await readdir(join(library.root, ".allod", "tmp"))).toEqual([]);
  });

  it("reads multifile backups (no checksum) and crypt14 with the key file", async () => {
    const plain = await msgstoreBytes(join(work, "plain"));
    const multi = join(work, "multi");
    await makeAndroidFolder(multi, {
      name: "msgstore.db.crypt15",
      content: encryptBackup(plain, ROOT, "crypt15", true),
    });
    const r1 = await importWhatsAppBackup(await archive("multi"), multi, { key: ROOT_KEY });
    expect(r1.added).toBe(10);

    const aesKey = Buffer.alloc(32, 9);
    const c14 = join(work, "c14");
    await makeAndroidFolder(
      c14,
      { name: "msgstore.db.crypt14", content: encryptBackup(plain, aesKey, "crypt14") },
      { key: crypt14KeyFile(aesKey) },
    );
    const r2 = await importWhatsAppBackup(await archive("c14"), c14);
    expect(r2.added).toBe(10);
  });

  it("imports a plain msgstore.db, named from wa.db", async () => {
    const library = await archive("plain-db");
    const dir = join(work, "plain-folder");
    await makeAndroidFolder(dir, {
      name: "msgstore.db",
      content: await msgstoreBytes(join(work, "plain")),
    });
    makeWaDb(join(dir, "Databases", "wa.db"));
    const r = await importWhatsAppBackup(library, join(dir, "Databases", "msgstore.db"), {
      me: "Andreas",
    });
    expect(r.chats.map((c) => c.title)).toEqual(["Anna", "Family"]);
    const anna = await messagesOf(join(library.root, "whatsapp", "Anna"));
    expect(anna[0]?.sender).toBe("Anna");
    expect(anna[1]).toMatchObject({ sender: "Andreas", fromMe: true });
    const family = await messagesOf(join(library.root, "whatsapp", "Family"));
    expect(family[2]?.sender).toBe("Ben");
    expect(family[3]?.sender).toBe("+436643333333");
  });

  it("refuses the old schema with a clear message", async () => {
    const { default: Database } = await import("better-sqlite3-multiple-ciphers");
    const path = join(work, "old", "msgstore.db");
    await mkdir(join(work, "old"), { recursive: true });
    const db = new Database(path);
    db.exec("CREATE TABLE messages (_id INTEGER PRIMARY KEY, key_remote_jid TEXT)");
    db.close();
    await expect(importWhatsAppBackup(await archive("old"), path)).rejects.toThrow(
      /old database layout/,
    );
  });
});

describe("iPhone backups", () => {
  it("imports ChatStorage.sqlite from a folder and from an iTunes backup, with Android's ids", async () => {
    const container = join(work, "ios-container");
    await makeIosFolder(container);
    const library = await archive("iphone");
    const r = await importWhatsAppBackup(library, container);
    expect(r.platform).toBe("iphone");
    expect(r.chats.map((c) => [c.title, c.added])).toEqual([
      ["Anna", 4],
      ["Family", 2],
    ]);
    const anna = await messagesOf(join(library.root, "whatsapp", "Anna"));
    expect(anna.map((m) => [m.sender, m.text, m.attachments?.[0]?.kind])).toEqual([
      ["Anna", "Hi there", undefined],
      ["Me", "Hello Anna", undefined],
      ["Anna", "Look!", "image"],
      ["Me", "Nice", undefined],
    ]);
    expect(anna.map((m) => m.id)).toEqual(
      ["3EB0A1", "3EB0A2", "3EB0A3", "3EB0A4"].map((k) => backupMessageId(ANNA, k)),
    );
    expect(anna[3]?.replyTo).toBe(anna[2]?.id);
    expect(anna[2]?.attachments?.[0]?.size).toBe(PHOTO.length);
    const family = await messagesOf(join(library.root, "whatsapp", "Family"));
    expect(family.map((m) => [m.kind, m.sender, m.text])).toEqual([
      ["system", undefined, 'The group name changed to "Family"'],
      [undefined, "Benny", "Hello all"],
    ]);

    // An iTunes/Finder backup of the same phone: the same messages, nothing new.
    const backup = join(work, "itunes");
    await makeItunesBackup(backup, container);
    const r2 = await importWhatsAppBackup(library, backup);
    expect(r2.chats.map((c) => [c.title, c.added, c.media])).toEqual([
      ["Anna", 0, 0],
      ["Family", 0, 0],
    ]);
    // And from a fresh archive, with its media.
    const r3 = await importWhatsAppBackup(await archive("itunes"), backup);
    expect(r3.chats[0]).toMatchObject({ added: 4, media: 1, omitted: 0 });
  });

  it("refuses encrypted iTunes backups", async () => {
    const backup = join(work, "itunes-encrypted");
    await mkdir(backup, { recursive: true });
    await writeFile(join(backup, "Manifest.db"), Buffer.alloc(4096, 0x5a));
    await expect(importWhatsAppBackup(await archive("enc"), backup)).rejects.toThrow(
      /encrypted, which is not supported/,
    );
  });

  it("gives the same message from Android and iPhone one id", async () => {
    const library = await archive("both");
    const android = join(work, "both-android");
    await makeAndroidFolder(android, {
      name: "msgstore.db",
      content: await msgstoreBytes(join(work, "plain")),
    });
    makeWaDb(join(android, "Databases", "wa.db"));
    await importWhatsAppBackup(library, android);
    const container = join(work, "both-ios");
    await makeIosFolder(container);
    const r = await importWhatsAppBackup(library, container);
    // Anna's four messages and Family's two are known already (found by the chat's jid).
    expect(r.chats.map((c) => [c.title, c.added, c.existing])).toEqual([
      ["Anna", 0, 4],
      ["Family", 0, 2],
    ]);
    const anna = await messagesOf(join(library.root, "whatsapp", "Anna"));
    expect(anna).toHaveLength(5);
  });
});

describe("merging with chat exports", () => {
  const EXPORT = [
    "01/05/2024, 14:30 - Anna: Hi there",
    "01/05/2024, 14:31 - Andreas: Hello Anna",
    "01/05/2024, 14:32 - Anna: <Media omitted>",
    "01/05/2024, 14:34 - Anna: This message was deleted",
  ].join("\n");

  it("adds only what the export lacks, and fills in its left-out media", async () => {
    const library = await archive("merge");
    const txt = join(work, "export", "WhatsApp Chat with Anna.txt");
    await mkdir(join(work, "export"), { recursive: true });
    await writeFile(txt, EXPORT);
    await importWhatsAppExport(library, txt, { me: "Andreas" });
    const folder = join(library.root, "whatsapp", "Anna");
    const before = await messagesOf(folder);
    expect(before).toHaveLength(4);

    const container = join(work, "merge-ios");
    await makeIosFolder(container);
    const r = await importWhatsAppBackup(library, container);
    expect(r.chats[0]).toMatchObject({ title: "Anna", matched: 3, added: 1, media: 1 });

    const after = await messagesOf(folder);
    expect(after.map((m) => [m.sender, m.text, m.attachments?.[0]?.kind, m.omitted])).toEqual([
      ["Anna", "Hi there", undefined, undefined],
      ["Andreas", "Hello Anna", undefined, undefined],
      ["Anna", undefined, "image", undefined],
      // Without --me the backup takes the user's name from the export.
      ["Andreas", "Nice", undefined, undefined],
      ["Anna", "This message was deleted", undefined, undefined],
    ]);
    // The export's ids stay; the reply points to the export's photo message.
    expect(after.slice(0, 3).map((m) => m.id)).toEqual(before.slice(0, 3).map((m) => m.id));
    expect(after[3]?.replyTo).toBe(before[2]?.id);
    const chat = await readFile(join(folder, "chat.toml"), "utf8");
    expect(chat).toContain(`id = "${ANNA}"`);

    // Again: nothing new, nothing doubled.
    const r2 = await importWhatsAppBackup(library, container);
    expect(r2.chats[0]).toMatchObject({ matched: 3, added: 0 });
    expect(await messagesOf(folder)).toHaveLength(5);
  });

  it("keeps a message deleted from an exported chat out of a later backup", async () => {
    const library = await archive("deleted-then-backup");
    const txt = join(work, "export-deleted", "WhatsApp Chat with Anna.txt");
    await mkdir(join(work, "export-deleted"), { recursive: true });
    await writeFile(txt, EXPORT);
    await importWhatsAppExport(library, txt, { me: "Andreas" });
    const folder = join(library.root, "whatsapp", "Anna");
    const before = await messagesOf(folder);
    const hello = before.find((m) => m.text === "Hello Anna");
    expect(await library.deleteMessages("whatsapp/Anna", [hello?.id as string])).toBe(1);
    // Nothing of what it said is kept.
    expect(await readFile(join(library.root, "deleted.jsonl"), "utf8")).not.toContain("Hello Anna");

    const container = join(work, "deleted-ios");
    await makeIosFolder(container);
    await importWhatsAppBackup(library, container);
    const after = await messagesOf(folder);
    expect(after.map((m) => m.text)).not.toContain("Hello Anna");
    expect(after.map((m) => m.text)).toContain("Hi there");
  });

  it("doesn't double a backup's messages when an export comes after it", async () => {
    const library = await archive("export-after");
    const container = join(work, "export-after-ios");
    await makeIosFolder(container);
    await importWhatsAppBackup(library, container);
    const txt = join(work, "export-after", "WhatsApp Chat with Anna.txt");
    await mkdir(join(work, "export-after"), { recursive: true });
    await writeFile(txt, EXPORT);
    // Without --me: the user's "Hello Anna" is matched by its text alone.
    const r = await importWhatsAppExport(library, txt);
    expect(r).toMatchObject({ matched: 3, added: 1 });
    const after = await messagesOf(join(library.root, "whatsapp", "Anna"));
    expect(after.map((m) => [m.sender, m.text])).toEqual([
      ["Anna", "Hi there"],
      ["Me", "Hello Anna"],
      ["Anna", "Look!"],
      ["Me", "Nice"],
      ["Anna", "This message was deleted"],
    ]);
    expect(after[2]?.attachments?.[0]?.kind).toBe("image");
  });

  it("fills in media a first export left out from a second one", async () => {
    const library = await archive("export-twice");
    const dir = join(work, "export-twice");
    await mkdir(dir, { recursive: true });
    const txt = join(dir, "WhatsApp Chat with Anna.txt");
    await writeFile(txt, EXPORT);
    await importWhatsAppExport(library, txt);
    await writeFile(join(dir, "IMG-20240501-WA0003.jpg"), PHOTO);
    await writeFile(
      txt,
      EXPORT.replace("<Media omitted>", "IMG-20240501-WA0003.jpg (file attached)"),
    );
    const r = await importWhatsAppExport(library, txt);
    expect(r).toMatchObject({ added: 0, media: 1 });
    const after = await messagesOf(join(library.root, "whatsapp", "Anna"));
    expect(after).toHaveLength(4);
    expect(after[2]).toMatchObject({ sender: "Anna", attachments: [{ kind: "image" }] });
    expect(after[2]?.omitted).toBeUndefined();
  });

  it("doesn't read the media of messages it has again", async () => {
    const library = await archive("again");
    const container = join(work, "again-ios");
    await makeIosFolder(container);
    await importWhatsAppBackup(library, container);
    // The phone has since lost the photo: the archive keeps it, and nothing counts as left out.
    await rm(join(container, "Message", IOS_PHOTO));
    const r = await importWhatsAppBackup(library, container);
    expect(r.chats[0]).toMatchObject({ added: 0, omitted: 0 });
    const anna = await messagesOf(join(library.root, "whatsapp", "Anna"));
    expect(anna[2]?.attachments?.[0]?.kind).toBe("image");
  });

  it("matches by minute, side and text, the same sender first", () => {
    const old = (id: string, time: string, sender: string, text: string, fromMe = false) =>
      ({ id, time, sender, text, ...(fromMe ? { fromMe } : {}) }) as Message;
    const existing = [
      old("e1", "2024-05-01T14:30:00+02:00", "Ben", "ok"),
      old("e2", "2024-05-01T14:30:00+02:00", "Carla", "ok"),
      old("e3", "2024-05-01T14:31:00+02:00", "Me Myself", "on my way", true),
    ];
    const incoming: IncomingMessage[] = [
      { id: "b1", time: "2024-05-01T14:30:40+02:00", sender: "+43 664 3", text: "ok" },
      { id: "b2", time: "2024-05-01T14:30:41+02:00", sender: "Carla", text: "ok" },
      { id: "b3", time: "2024-05-01T14:30:42+02:00", sender: "Dora", text: "ok" },
      {
        id: "b4",
        time: "2024-05-01T14:31:10+02:00",
        sender: "Me",
        fromMe: true,
        text: "on  my way",
      },
      { id: "b5", time: "2024-05-01T14:31:10+02:00", sender: "Ben", text: "on my way" },
      { id: "b6", time: "2024-05-01T14:32:00+02:00", sender: "Ben", text: "re", replyTo: "b4" },
    ];
    const r = foldIntoExisting(existing, incoming);
    // b2 takes Carla's, b1 the remaining "ok"; Dora's third "ok" is new. Ben's "on my way" is
    // not the user's.
    expect(r.matched).toBe(3);
    expect(r.messages.map((m) => m.id)).toEqual(["b3", "b5", "b6"]);
    expect(r.messages[2]?.replyTo).toBe("e3");
    // Nothing to fold into: unchanged.
    expect(foldIntoExisting([], incoming).messages).toBe(incoming);
  });

  it("gives a matched message the reply the export couldn't show", () => {
    const existing = [
      { id: "e1", time: "2024-05-01T14:30:00+02:00", sender: "Anna", text: "where?" },
      { id: "e2", time: "2024-05-01T14:31:00+02:00", sender: "Ben", text: "here" },
    ] as Message[];
    const incoming: IncomingMessage[] = [
      { id: "b1", time: "2024-05-01T14:30:05+02:00", sender: "Anna", text: "where?" },
      { id: "b2", time: "2024-05-01T14:31:05+02:00", sender: "Ben", text: "here", replyTo: "b1" },
    ];
    const r = foldIntoExisting(existing, incoming);
    expect(r.matched).toBe(2);
    expect(r.messages).toEqual([{ id: "e2", time: existing[1]?.time, replyTo: "e1" }]);
  });

  it("gives a matched message the reactions the export couldn't show", () => {
    const existing = [
      { id: "e1", time: "2024-05-01T14:30:00+02:00", sender: "Anna", text: "where?" },
      {
        id: "e2",
        time: "2024-05-01T14:31:00+02:00",
        sender: "Andreas",
        text: "here",
        fromMe: true,
      },
    ] as Message[];
    const incoming: IncomingMessage[] = [
      {
        id: "b1",
        time: "2024-05-01T14:30:05+02:00",
        sender: "Anna",
        text: "where?",
        reactions: [{ emoji: "👍", sender: "Me", fromMe: true }],
      },
      { id: "b2", time: "2024-05-01T14:31:05+02:00", sender: "Me", fromMe: true, text: "here" },
    ];
    const r = foldIntoExisting(existing, incoming);
    expect(r.matched).toBe(2);
    // The user's own reaction under the export's name for them.
    expect(r.messages).toEqual([
      {
        id: "e1",
        time: existing[0]?.time,
        reactions: [{ emoji: "👍", sender: "Andreas", fromMe: true }],
      },
    ]);
  });

  it("knows phone numbers however they are written", () => {
    expect(sameSender("+43 664 1111111", "+436641111111")).toBe(true);
    expect(sameSender("Anna", "anna")).toBe(true);
    expect(sameSender("Anna 1", "Ben 1")).toBe(false);
    expect(sameSender(undefined, "Ben")).toBe(false);
  });
});
