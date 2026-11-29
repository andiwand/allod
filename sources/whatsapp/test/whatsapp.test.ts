import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { type Message, MessageLibrary } from "@allod/messages-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import yazl from "yazl";
import {
  chatTitleFromName,
  detectDateOrder,
  importWhatsAppExport,
  parseChat,
} from "../src/index.ts";

const LRM = "‎";
const NNBSP = " ";

const IOS_CHAT = [
  `[01.05.24, 14:30:12] Anna: ${LRM}Messages and calls are end-to-end encrypted. No one outside of this chat, not even WhatsApp, can read or listen to them.`,
  "[01.05.24, 14:30:15] Anna: Look at this!",
  `${LRM}[01.05.24, 14:30:16] Anna: ${LRM}<attached: 00000012-PHOTO-2024-05-01-14-30-16.jpg>`,
  "[01.05.24, 14:31:00] Ben: Wow",
  "That's great",
  `${LRM}[13.05.24, 09:00:00] Ben: ${LRM}image omitted`,
  "[13.05.24, 09:00:05] Ben: ok",
  "[13.05.24, 09:00:05] Ben: ok",
].join("\r\n");

const ANDROID_DE_CHAT = [
  "01.05.24, 14:30 - Nachrichten und Anrufe sind Ende-zu-Ende-verschlüsselt. Niemand außerhalb dieses Chats kann sie lesen.",
  "01.05.24, 14:30 - Anna hat dich hinzugefügt",
  "01.05.24, 14:31 - Anna: IMG-20240501-WA0003.jpg (Datei angehängt)",
  "Schau mal",
  "01.05.24, 14:32 - Ben: <Medien ausgeschlossen>",
  "01.05.24, 14:33 - Carla: PTT-20240501-WA0004.opus (Datei angehängt)",
  "21.05.24, 08:00 - Carla: Guten Morgen: alle wach?",
].join("\n");

const ANDROID_US_CHAT = [
  `1/13/24, 2:30${NNBSP}PM - Anna: Hi`,
  `1/13/24, 12:05${NNBSP}AM - Ben: Late`,
].join("\n");

let work: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-whatsapp-"));
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

async function zip(path: string, files: Record<string, string | Buffer>): Promise<string> {
  const z = new yazl.ZipFile();
  for (const [name, content] of Object.entries(files)) z.addBuffer(Buffer.from(content), name);
  z.end();
  await pipeline(z.outputStream, createWriteStream(path));
  return path;
}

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

describe("parsing exports", () => {
  it("reads an iPhone export", () => {
    const r = parseChat(IOS_CHAT, { mediaNames: ["00000012-PHOTO-2024-05-01-14-30-16.jpg"] });
    expect(r.dateOrder).toBe("dmy");
    expect(r.dateOrderGuessed).toBe(false);
    expect(r.messages.map((m) => [m.sender, m.system, m.text, m.attachments, m.omitted])).toEqual([
      [undefined, true, expect.stringMatching(/^Messages and calls/), [], false],
      ["Anna", false, "Look at this!", [], false],
      ["Anna", false, "", ["00000012-PHOTO-2024-05-01-14-30-16.jpg"], false],
      ["Ben", false, "Wow\nThat's great", [], false],
      ["Ben", false, "", [], true],
      ["Ben", false, "ok", [], false],
      ["Ben", false, "ok", [], false],
    ]);
    expect(r.messages[1]?.time).toEqual({
      year: 2024,
      month: 5,
      day: 1,
      hour: 14,
      minute: 30,
      second: 15,
    });
    // Two identical messages in the same second keep different ids.
    expect(r.messages[5]?.id).not.toBe(r.messages[6]?.id);
  });

  it("reads a German Android export", () => {
    const r = parseChat(ANDROID_DE_CHAT, {
      mediaNames: ["IMG-20240501-WA0003.jpg", "PTT-20240501-WA0004.opus"],
    });
    expect(r.messages.map((m) => [m.sender, m.system, m.text, m.attachments, m.omitted])).toEqual([
      [undefined, true, expect.stringMatching(/^Nachrichten und Anrufe/), [], false],
      [undefined, true, "Anna hat dich hinzugefügt", [], false],
      ["Anna", false, "Schau mal", ["IMG-20240501-WA0003.jpg"], false],
      ["Ben", false, "", [], true],
      ["Carla", false, "", ["PTT-20240501-WA0004.opus"], false],
      ["Carla", false, "Guten Morgen: alle wach?", [], false],
    ]);
    expect(r.senders.sort()).toEqual(["Anna", "Ben", "Carla"]);
  });

  it("reads 12-hour times and month-first dates", () => {
    const r = parseChat(ANDROID_US_CHAT);
    expect(r.dateOrder).toBe("mdy");
    expect(r.messages[0]?.time).toMatchObject({ month: 1, day: 13, hour: 14, minute: 30 });
    expect(r.messages[1]?.time).toMatchObject({ hour: 0, minute: 5 });
  });

  it("keeps ids when an iPhone export numbers its media differently", () => {
    const line = (n: string) =>
      `[01.05.24, 14:30:16] Anna: ${LRM}<attached: ${n}-PHOTO-2024-05-01-14-30-16.jpg>`;
    const a = parseChat(line("00000012")).messages[0];
    const b = parseChat(line("00000003")).messages[0];
    expect(a?.attachments).toEqual(["00000012-PHOTO-2024-05-01-14-30-16.jpg"]);
    expect(a?.id).toBe(b?.id);
  });

  it("keeps all lines of a system line that contains a colon", () => {
    const r = parseChat(
      [
        "01.05.24, 14:30 - Anna changed the group description to: Rules",
        "no spam",
        "01.05.24, 14:31 - Ben: ok",
      ].join("\n"),
    );
    expect(r.messages.map((m) => [m.sender, m.system, m.text])).toEqual([
      [undefined, true, "Anna changed the group description to: Rules\nno spam"],
      ["Ben", false, "ok"],
    ]);
  });

  it("says when day and month could be either", () => {
    expect(detectDateOrder([["01", "02", "24"]])).toEqual({ order: "dmy", guessed: true });
    expect(detectDateOrder([["2024", "02", "01"]])).toEqual({ order: "ymd", guessed: false });
  });

  it("takes the chat's name from the file name", () => {
    expect(chatTitleFromName("WhatsApp Chat with Anna.txt")).toBe("Anna");
    expect(chatTitleFromName("WhatsApp Chat mit Familie.txt")).toBe("Familie");
    expect(chatTitleFromName("WhatsApp-Chat mit Anna Muster.zip")).toBe("Anna Muster");
    expect(chatTitleFromName("WhatsApp Chat - Ben.zip")).toBe("Ben");
    expect(chatTitleFromName("Discussion WhatsApp avec Chloé.txt")).toBe("Chloé");
    expect(chatTitleFromName("_chat.txt")).toBeUndefined();
  });
});

describe("importing into the archive", () => {
  it("imports an iPhone .zip with its media, and merges a later export", async () => {
    const library = await archive("ios");
    const photo = Buffer.from("fake jpeg bytes");
    const first = await zip(join(work, "WhatsApp Chat - Anna.zip"), {
      "_chat.txt": IOS_CHAT,
      "00000012-PHOTO-2024-05-01-14-30-16.jpg": photo,
    });
    const r1 = await importWhatsAppExport(library, first, { me: "Ben" });
    expect(r1).toMatchObject({ title: "Anna", added: 7, media: 1, omitted: 1, missingMedia: [] });
    expect(r1.folder).toBe(join(library.root, "whatsapp", "Anna"));

    const messages = await messagesOf(r1.folder);
    expect(messages).toHaveLength(7);
    expect(messages[0]).toMatchObject({ kind: "system", time: "2024-05-01T14:30:12+02:00" });
    expect(messages[2]?.attachments?.[0]).toMatchObject({
      file: "media/00000012-PHOTO-2024-05-01-14-30-16.jpg",
      kind: "image",
      size: photo.length,
    });
    expect(messages[3]).toMatchObject({ sender: "Ben", fromMe: true, text: "Wow\nThat's great" });
    expect(await readdir(join(r1.folder, "media"))).toEqual([
      "00000012-PHOTO-2024-05-01-14-30-16.jpg",
    ]);
    const chat = await readFile(join(r1.folder, "chat.toml"), "utf8");
    expect(chat).toContain('title = "Anna"');
    expect(chat).toContain('kind = "direct"');
    expect(chat).toContain('me = "Ben"');

    // The same export again: nothing new.
    const r2 = await importWhatsAppExport(library, first, { me: "Ben" });
    expect(r2).toMatchObject({ added: 0, existing: 7, media: 0, total: 7 });

    // A deleted message and its photo stay deleted when the export comes in again.
    const photoMessage = messages[2]?.id as string;
    expect(await library.deleteMessages("whatsapp/Anna", [photoMessage])).toBe(1);
    expect(await readdir(join(r1.folder, "media"))).toEqual([]);
    const r2b = await importWhatsAppExport(library, first, { me: "Ben" });
    expect(r2b).toMatchObject({ added: 0, deleted: 1, media: 0, total: 6 });

    // A later export with one more message: only that one is added, media stays single.
    const later = await zip(join(work, "WhatsApp Chat - Anna (2).zip"), {
      "_chat.txt": `${IOS_CHAT}\r\n[14.05.24, 10:00:00] Anna: See you!`,
      "00000012-PHOTO-2024-05-01-14-30-16.jpg": photo,
    });
    const r3 = await importWhatsAppExport(library, later, { title: "Anna" });
    expect(r3).toMatchObject({ added: 1, deleted: 1, media: 0, total: 7 });
    expect((await messagesOf(r3.folder)).at(-1)).toMatchObject({ text: "See you!" });
  });

  it("imports an Android .txt with the media beside it", async () => {
    const library = await archive("android");
    const dir = join(work, "android-export");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "WhatsApp Chat mit Familie.txt"), ANDROID_DE_CHAT);
    await writeFile(join(dir, "IMG-20240501-WA0003.jpg"), "jpeg");
    // The voice message is missing from the export folder.
    const r = await importWhatsAppExport(library, join(dir, "WhatsApp Chat mit Familie.txt"));
    expect(r).toMatchObject({
      title: "Familie",
      added: 6,
      media: 1,
      omitted: 2,
      missingMedia: ["PTT-20240501-WA0004.opus"],
    });
    const messages = await messagesOf(r.folder);
    expect(messages[2]).toMatchObject({
      sender: "Anna",
      text: "Schau mal",
      attachments: [{ file: "media/IMG-20240501-WA0003.jpg", kind: "image" }],
    });
    expect(messages[4]).toMatchObject({ sender: "Carla", omitted: true });
    expect(messages[4]?.attachments).toBeUndefined();
    expect(messages[4]?.text).toBeUndefined();
    expect(await readFile(join(r.folder, "chat.toml"), "utf8")).toContain('kind = "group"');
  });

  it("finds a .txt document attached in a .zip, whatever the order", async () => {
    const library = await archive("txt-attachment");
    const path = await zip(join(work, "WhatsApp Chat - Dora.zip"), {
      "notes.txt": "a document",
      "_chat.txt": "[01.05.24, 14:30:16] Dora: \u200e<attached: notes.txt>",
    });
    const r = await importWhatsAppExport(library, path);
    expect(r).toMatchObject({ title: "Dora", added: 1, media: 1, missingMedia: [] });
    const [m] = await messagesOf(r.folder);
    expect(m?.attachments?.[0]).toMatchObject({ file: "media/notes.txt", kind: "document" });
  });
});
