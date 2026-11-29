import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Message, MessageLibrary } from "@allod/messages-server";
import { TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importThreemaBackup, parseCsv, timeOf } from "../src/index.ts";

let work: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-threema-"));
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

const csv = (header: string[], rows: (string | number)[][]) =>
  [header, ...rows]
    .map((r) => r.map((v) => `"${String(v).replaceAll('"', '""')}"`).join(","))
    .join("\n");

const t = (iso: string) => Date.parse(iso);
const COLUMNS = [
  "apiid",
  "uid",
  "isoutbox",
  "isread",
  "posted_at",
  "created_at",
  "type",
  "body",
  "isstatusmessage",
  "caption",
  "quoted_message_apiid",
  "edited_at",
  "deleted_at",
];

async function backup(password: string): Promise<string> {
  const zip = new ZipWriter(new Uint8ArrayWriter(), { password, encryptionStrength: 3 });
  await zip.add(
    "contacts.csv",
    new TextReader(
      csv(
        ["identity", "firstname", "lastname", "nick_name"],
        [
          ["MARA1234", "Mara", "", "~mara"],
          ["LEA00001", "", "", "~Lea"],
        ],
      ),
    ),
  );
  await zip.add(
    "groups.csv",
    new TextReader(
      csv(
        ["id", "creator", "groupname", "members"],
        [["g1", "LEA00001", "Climbing crew", "LEA00001;MARA1234"]],
      ),
    ),
  );
  await zip.add(
    "message_MARA1234.csv",
    new TextReader(
      csv(COLUMNS, [
        [
          "a1",
          "u1",
          0,
          1,
          t("2024-08-16T18:10:00Z"),
          "",
          "TEXT",
          'Hi, "Jonas"\nnew line',
          0,
          "",
          "",
          "",
          "",
        ],
        [
          "a2",
          "u2",
          1,
          1,
          t("2024-08-16T18:11:00Z"),
          "",
          "TEXT",
          "Hello!",
          0,
          "",
          "a1",
          t("2024-08-16T18:12:00Z"),
          "",
        ],
        [
          "a3",
          "u3",
          0,
          1,
          t("2024-08-16T18:13:00Z"),
          "",
          "FILE",
          JSON.stringify({ n: "lake.jpg", m: "image/jpeg", c: "The lake" }),
          0,
          "",
          "",
          "",
          "",
        ],
        ["a4", "u4", 0, 1, t("2024-08-16T18:14:00Z"), "", "VOICEMESSAGE", "{}", 0, "", "", "", ""],
        [
          "a5",
          "u5",
          0,
          1,
          t("2024-08-16T18:15:00Z"),
          "",
          "LOCATION",
          "47.8,13.04",
          0,
          "",
          "",
          "",
          "",
        ],
        ["a6", "u6", 0, 1, t("2024-08-16T18:16:00Z"), "", "VOIP_STATUS", "", 0, "", "", "", ""],
        [
          "a7",
          "u7",
          0,
          1,
          t("2024-08-16T18:17:00Z"),
          "",
          "TEXT",
          "deleted",
          0,
          "",
          "",
          "",
          t("2024-08-16T18:18:00Z"),
        ],
      ]),
    ),
  );
  await zip.add("message_media_u3", new Uint8ArrayReader(new TextEncoder().encode("jpeg bytes")));
  await zip.add(
    "group_message_g1-LEA00001.csv",
    new TextReader(
      csv(
        [...COLUMNS, "identity"],
        [
          [
            "b1",
            "v1",
            0,
            1,
            t("2024-07-02T05:10:00Z"),
            "",
            "TEXT",
            "Saturday?",
            0,
            "",
            "",
            "",
            "",
            "LEA00001",
          ],
          ["b2", "v2", 1, 1, t("2024-07-02T05:11:00Z"), "", "TEXT", "In!", 0, "", "", "", "", ""],
        ],
      ),
    ),
  );
  const bytes = await zip.close();
  const path = join(work, `threema-backup-${password.length}.zip`);
  await writeFile(path, bytes);
  return path;
}

async function archive(name: string) {
  const root = join(work, name);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "allod.toml"), '[layout]\ndefault_timezone = "Europe/Vienna"\n');
  return MessageLibrary.open(root);
}

describe("threema backups", () => {
  it("parses quoted CSV", () => {
    expect(parseCsv('"a","b"\n"1","x ""y""\nz"\r\n2,3\n')).toEqual([
      { a: "1", b: 'x "y"\nz' },
      { a: "2", b: "3" },
    ]);
  });

  it("imports a password-protected backup", async () => {
    const path = await backup("correct horse");
    const library = await archive("ok");
    const r = await importThreemaBackup(library, path, { password: "correct horse", me: "Jonas" });
    expect(r.chats.map((c) => [c.title, c.added, c.omitted])).toEqual([
      ["Climbing crew", 2, 0],
      ["Mara", 6, 1],
    ]);
    const read = async (folder: string) =>
      (await readFile(join(library.root, "threema", folder, "messages.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Message);
    const mara = await read("Mara");
    expect(mara[0]).toMatchObject({
      sender: "Mara",
      text: 'Hi, "Jonas"\nnew line',
      time: "2024-08-16T20:10:00+02:00",
    });
    expect(mara[1]).toMatchObject({
      fromMe: true,
      sender: "Jonas",
      edited: true,
      replyTo: mara[0]?.id,
    });
    expect(mara[2]).toMatchObject({
      text: "The lake",
      attachments: [{ file: "media/lake.jpg", kind: "image" }],
    });
    expect(mara[3]).toMatchObject({ omitted: true });
    expect(mara[4]?.text).toContain("mlat=47.8");
    expect(mara[5]).toMatchObject({ kind: "system", text: "📞 Call" });
    expect(await readdir(join(library.root, "threema", "Mara", "media"))).toEqual(["lake.jpg"]);

    const crew = await read("Climbing crew");
    expect(crew.map((m) => [m.sender, m.text])).toEqual([
      ["Lea", "Saturday?"],
      ["Jonas", "In!"],
    ]);
    expect(
      (await importThreemaBackup(library, path, { password: "correct horse", me: "Jonas" })).added,
    ).toBe(0);
  });

  it("reads text times in the archive's zone", () => {
    const zone = "Europe/Vienna";
    expect(timeOf({ posted_at: "2024-08-16 20:10:00" }, zone)).toBe(Date.UTC(2024, 7, 16, 18, 10));
    expect(timeOf({ posted_at: "2024-08-16T18:10:00Z" }, zone)).toBe(Date.UTC(2024, 7, 16, 18, 10));
    expect(timeOf({ posted_at: "1723831800000" }, zone)).toBe(1723831800000);
    expect(timeOf({ posted_at: "soon" }, zone)).toBe(0);
  });

  it("asks for the password, and says when it is wrong", async () => {
    const path = await backup("secret");
    const library = await archive("pw");
    await expect(importThreemaBackup(library, path)).rejects.toThrow(/backup password/);
    await expect(importThreemaBackup(library, path, { password: "nope" })).rejects.toThrow(
      /password is wrong/,
    );
  });
});
