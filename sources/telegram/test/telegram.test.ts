import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Message, MessageLibrary } from "@allod/messages-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { flatten, importTelegramExport } from "../src/index.ts";

let work: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-telegram-"));
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

const unix = (iso: string) => String(Date.parse(iso) / 1000);

const fullExport = {
  personal_information: { user_id: 42, first_name: "Jonas", last_name: "Berg" },
  chats: {
    about: "",
    list: [
      {
        name: "Mara",
        type: "personal_chat",
        id: 1001,
        messages: [
          {
            id: 1,
            type: "message",
            date: "2024-08-16T18:02:11",
            date_unixtime: unix("2024-08-16T16:02:11Z"),
            from: "Mara",
            from_id: "user7",
            text: "At the lake?",
          },
          {
            id: 2,
            type: "message",
            date_unixtime: unix("2024-08-16T16:05:40Z"),
            from: "Jonas Berg",
            from_id: "user42",
            text: ["Just ", { type: "bold", text: "arrived" }, "!"],
            reply_to_message_id: 1,
            edited: "2024-08-16T18:06:00",
          },
          {
            id: 3,
            type: "message",
            date_unixtime: unix("2024-08-16T16:06:02Z"),
            from: "Jonas Berg",
            from_id: "user42",
            photo: "chats/chat_001/photos/photo_1@16-08-2024_18-06-02.jpg",
            width: 1280,
            height: 960,
            text: "",
          },
          {
            id: 4,
            type: "message",
            date_unixtime: unix("2024-08-16T16:07:00Z"),
            from: "Mara",
            from_id: "user7",
            file: "chats/chat_001/voice_messages/audio_1@16-08-2024_18-07-00.ogg",
            media_type: "voice_message",
            text: "",
          },
          {
            id: 5,
            type: "message",
            date_unixtime: unix("2024-08-16T16:08:00Z"),
            from: "Mara",
            from_id: "user7",
            file: "(File not included. Change data exporting settings to download.)",
            media_type: "video_file",
            text: "",
          },
        ],
      },
      {
        name: "Climbing crew",
        type: "private_group",
        id: 2002,
        messages: [
          {
            id: 1,
            type: "service",
            date_unixtime: unix("2024-07-01T08:00:00Z"),
            actor: "Lea",
            action: "create_group",
            title: "Climbing crew",
            members: ["Tom", "Jonas Berg"],
          },
          {
            id: 2,
            type: "message",
            date_unixtime: unix("2024-07-02T05:10:00Z"),
            from: "Lea",
            from_id: "user9",
            text: "Who's in for Saturday?",
          },
          {
            id: 3,
            type: "message",
            date_unixtime: unix("2024-07-02T05:12:00Z"),
            from: "Tom",
            from_id: "user10",
            poll: {
              question: "Time?",
              answers: [
                { text: "8:00", voters: 2 },
                { text: "10:00", voters: 1 },
              ],
            },
          },
        ],
      },
    ],
  },
};

async function archive(name: string) {
  const root = join(work, name);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "allod.toml"), '[layout]\ndefault_timezone = "Europe/Vienna"\n');
  return MessageLibrary.open(root);
}

const messagesOf = async (folder: string) =>
  (await readFile(join(folder, "messages.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Message);

describe("telegram exports", () => {
  it("flattens formatted text", () => {
    expect(flatten(["a ", { type: "link", text: "https://x" }, " b"])).toBe("a https://x b");
    expect(flatten("plain")).toBe("plain");
  });

  it("imports a full export with media, replies and service messages", async () => {
    const dir = join(work, "DataExport_2024-08-20");
    await mkdir(join(dir, "chats/chat_001/photos"), { recursive: true });
    await mkdir(join(dir, "chats/chat_001/voice_messages"), { recursive: true });
    await writeFile(join(dir, "result.json"), JSON.stringify(fullExport));
    await writeFile(
      join(dir, "chats/chat_001/photos/photo_1@16-08-2024_18-06-02.jpg"),
      "jpeg bytes",
    );
    await writeFile(
      join(dir, "chats/chat_001/voice_messages/audio_1@16-08-2024_18-07-00.ogg"),
      "ogg bytes",
    );

    const library = await archive("full");
    const r = await importTelegramExport(library, dir);
    expect(r.added).toBe(8);
    expect(r.chats.map((c) => [c.title, c.added, c.omitted])).toEqual([
      ["Mara", 5, 1],
      ["Climbing crew", 3, 0],
    ]);

    const mara = await messagesOf(join(library.root, "telegram", "Mara"));
    expect(mara[0]).toMatchObject({
      sender: "Mara",
      text: "At the lake?",
      time: "2024-08-16T18:02:11+02:00",
    });
    expect(mara[1]).toMatchObject({
      fromMe: true,
      text: "Just arrived!",
      edited: true,
      replyTo: mara[0]?.id,
    });
    expect(mara[2]?.attachments?.[0]).toMatchObject({
      kind: "image",
      file: "media/photo_1@16-08-2024_18-06-02.jpg",
    });
    expect(mara[3]?.attachments?.[0]).toMatchObject({ kind: "voice" });
    expect(mara[4]).toMatchObject({ omitted: true });
    expect(await readdir(join(library.root, "telegram", "Mara", "media"))).toHaveLength(2);
    const chat = await readFile(join(library.root, "telegram", "Mara", "chat.toml"), "utf8");
    expect(chat).toContain('id = "1001"');
    expect(chat).toContain('me = "Jonas Berg"');

    const crew = await messagesOf(join(library.root, "telegram", "Climbing crew"));
    expect(crew[0]).toMatchObject({
      kind: "system",
      text: "Lea created the group “Climbing crew” Tom, Jonas Berg",
    });
    expect(crew[2]?.text).toBe("📊 Time?\n• 8:00 (2)\n• 10:00 (1)");
    expect(
      await readFile(join(library.root, "telegram", "Climbing crew", "chat.toml"), "utf8"),
    ).toContain('kind = "group"');

    // Again: nothing new.
    expect((await importTelegramExport(library, dir)).added).toBe(0);
  });

  it("imports a single-chat export, and finds a renamed chat by its id", async () => {
    const library = await archive("single");
    const dir = join(work, "ChatExport_2024-08-20");
    await mkdir(dir, { recursive: true });
    const chat = fullExport.chats.list[0] as { messages: unknown[] };
    await writeFile(
      join(dir, "result.json"),
      JSON.stringify({
        name: "Mara",
        type: "personal_chat",
        id: 1001,
        messages: chat.messages.slice(0, 2),
      }),
    );
    expect((await importTelegramExport(library, dir)).added).toBe(2);

    // Mara renamed herself; the chat is still the same folder.
    await writeFile(
      join(dir, "result.json"),
      JSON.stringify({
        name: "Mara K.",
        type: "personal_chat",
        id: 1001,
        messages: chat.messages.slice(0, 3),
      }),
    );
    const r = await importTelegramExport(library, dir);
    expect(r.chats[0]).toMatchObject({
      added: 1,
      total: 3,
      folder: join(library.root, "telegram", "Mara"),
    });
    expect(await readFile(join(library.root, "telegram", "Mara", "chat.toml"), "utf8")).toContain(
      'title = "Mara K."',
    );
  });

  it("gives a file used by several messages and chats to each, and stays inside the export", async () => {
    const dir = join(work, "Shared");
    await mkdir(join(dir, "files"), { recursive: true });
    await writeFile(join(dir, "files", "plan.pdf"), "pdf bytes");
    await writeFile(join(work, "outside.txt"), "not part of the export");
    const message = (id: number, file: string) => ({
      id,
      type: "message",
      date_unixtime: unix(`2024-08-16T16:0${id}:00Z`),
      from: "Mara",
      from_id: "user7",
      file,
      media_type: "file",
      text: "",
    });
    await writeFile(
      join(dir, "result.json"),
      JSON.stringify({
        chats: {
          list: [
            {
              name: "One",
              type: "personal_chat",
              id: 1,
              messages: [message(1, "files/plan.pdf"), message(2, "files/plan.pdf")],
            },
            {
              name: "Two",
              type: "personal_chat",
              id: 2,
              messages: [message(3, "./files/../files/plan.pdf"), message(4, "../outside.txt")],
            },
          ],
        },
      }),
    );
    const library = await archive("shared");
    const r = await importTelegramExport(library, dir);
    expect(r.chats.map((c) => [c.title, c.added, c.media, c.omitted])).toEqual([
      ["One", 2, 1, 0],
      ["Two", 2, 1, 1],
    ]);
    for (const chat of ["One", "Two"]) {
      expect(await readdir(join(library.root, "telegram", chat, "media"))).toEqual(["plan.pdf"]);
    }
    expect(await readdir(join(library.root, ".allod", "tmp"))).toEqual([]);
  });
});
