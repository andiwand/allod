import { createCipheriv, pbkdf2Sync } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Message, MessageLibrary } from "@allod/messages-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decryptSafeStorage, importSignalDesktop, signalKey } from "../src/index.ts";
import { KEY, makeProfile } from "./fixtures.ts";

let work: string;

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-signal-"));
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

describe("signal desktop", () => {
  it("decrypts Electron safeStorage keys", () => {
    const encrypt = (text: string, password: string, iterations: number) => {
      const key = pbkdf2Sync(password, "saltysalt", iterations, 16, "sha1");
      const c = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
      return Buffer.concat([Buffer.from("v10"), c.update(text), c.final()]);
    };
    expect(decryptSafeStorage(encrypt(KEY, "peanuts", 1), "peanuts", 1)).toBe(KEY);
    expect(decryptSafeStorage(encrypt(KEY, "keychain secret", 1003), "keychain secret", 1003)).toBe(
      KEY,
    );
    expect(() => decryptSafeStorage(Buffer.from("xx1abc"), "p", 1)).toThrow(/unknown key format/);
  });

  it("imports conversations, decrypts attachments, keeps replies and edits", async () => {
    const profile = join(work, "Signal");
    await makeProfile(profile);
    expect(await signalKey(profile)).toBe(KEY);

    const root = join(work, "archive");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "allod.toml"), '[layout]\ndefault_timezone = "Europe/Vienna"\n');
    const library = await MessageLibrary.open(root);
    const r = await importSignalDesktop(library, profile);
    expect(r.chats.map((c) => [c.title, c.added, c.omitted])).toEqual([
      ["Mara", 6, 1],
      ["Climbing crew", 2, 0],
    ]);

    const read = async (folder: string) =>
      (await readFile(join(root, "signal", folder, "messages.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Message);
    const mara = await read("Mara");
    expect(
      mara.map((m) => m.text ?? m.attachments?.[0]?.kind ?? (m.omitted ? "omitted" : "")),
    ).toEqual(["Switching to Signal", "Sure. Pier at 8?", "image", "voice", "📞 Call", "omitted"]);
    expect(mara[1]).toMatchObject({
      fromMe: true,
      sender: "Jonas Berg",
      edited: true,
      replyTo: mara[0]?.id,
    });
    expect(mara[0]?.time).toBe("2024-08-16T20:10:00+02:00");
    const media = await readdir(join(root, "signal", "Mara", "media"));
    expect(media).toHaveLength(2);
    const photoName = media.find((n) => n.endsWith(".jpg")) as string;
    // Decrypted, and the padding cut off.
    expect(await readFile(join(root, "signal", "Mara", "media", photoName), "utf8")).toBe(
      "a photo from signal",
    );

    const crew = await read("Climbing crew");
    expect(crew.map((m) => [m.sender, m.text])).toEqual([
      ["Lea Stein", "Saturday?"],
      ["Jonas Berg", "In!"],
    ]);
    expect(await readFile(join(root, "signal", "Climbing crew", "chat.toml"), "utf8")).toContain(
      'id = "g1"',
    );

    expect((await importSignalDesktop(library, profile)).added).toBe(0);
  });

  it("says so when the key is wrong", async () => {
    const root = join(work, "archive-2");
    await mkdir(root, { recursive: true });
    const library = await MessageLibrary.open(root);
    await expect(
      importSignalDesktop(library, join(work, "Signal"), { key: "00".repeat(32) }),
    ).rejects.toThrow(/key doesn't fit/);
  });
});
