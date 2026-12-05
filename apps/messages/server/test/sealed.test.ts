import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { decryptBytes, keyPairFromWords, newRecoveryWords } from "@allod/seal";
import { writeRecipients } from "@allod/seal/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type IncomingMessage, MessageLibrary, MessagesLocked } from "../src/index.ts";

let work: string;
let identity: string;
let other: string;
const lookupKey = new Uint8Array(32).fill(7);
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-messages-sealed-"));
  const me = await keyPairFromWords(newRecoveryWords());
  identity = me.identity;
  other = (await keyPairFromWords(newRecoveryWords())).identity;
  await writeRecipients(join(work, "m"), [{ recipient: me.recipient, comment: "anna" }]);
  await writeFile(join(work, "m", "allod.toml"), '[layout]\ndefault_timezone = "UTC"\n');
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

const text = (id: string, time: string, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
  id,
  time,
  sender: "Marabel",
  text: `secret ${id}`,
  ...extra,
});

async function everything(dir: string): Promise<string> {
  let out = "";
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true }))
    if (e.isFile())
      out += `${e.name}\n${(await readFile(join(e.parentPath, e.name))).toString("latin1")}`;
  return out;
}

describe("an archive that encrypts", () => {
  it("keeps chats encrypted, merges imports without a key, opens them with one", async () => {
    const root = join(work, "m");
    let lib = await MessageLibrary.open(root, { lookupKey });
    // A plain chat first, then encryption on and the chat encrypted.
    const photo = await lib.stage(Readable.from([Buffer.from("PHOTO-BYTES-lighthouse")]));
    await lib.importChat(
      {
        service: "whatsapp",
        title: "Mara Lighthouse",
        kind: "direct",
        participants: ["Marabel", "Me"],
      },
      [
        text("a", "2024-05-01T10:00:00Z", {
          attachments: [{ name: "IMG-1.jpg", file: photo, kind: "image" }],
        }),
      ],
      "test",
    );
    await lib.linkChats(
      ["whatsapp/Mara Lighthouse", "whatsapp/Mara Lighthouse"],
      "Mara the keeper",
    );
    await lib.setEncryption(true);
    expect(await lib.encryptExisting()).toBe(1);
    // A later export: only what is new is added, without a key.
    await lib.importChat(
      { service: "whatsapp", title: "Mara Lighthouse", kind: "direct" },
      [text("a", "2024-05-01T10:00:00Z"), text("b", "2024-05-02T10:00:00Z")],
      "test",
    );
    // A new chat comes in encrypted.
    await lib.importChat(
      { service: "telegram", title: "Benedikt Night", kind: "direct" },
      [text("c", "2024-05-03T10:00:00Z", { sender: "Benedikt" })],
      "test",
    );
    expect(await lib.sealedCount()).toEqual({ encrypted: 2, plain: 0 });

    // Nothing readable on disk: not names, texts, media or the conversation's title. The words
    // are long: encrypted files hold base64, where a short one ("Ben") turns up by chance.
    const disk = await everything(root);
    for (const word of [
      "Marabel",
      "Lighthouse",
      "secret",
      "PHOTO-BYTES",
      "IMG-1",
      "Benedikt",
      "keeper",
    ])
      expect(disk.includes(word), word).toBe(false);

    // Locked: there, and how many, nothing else.
    const locked = await lib.chats();
    expect(locked.map((c) => [c.locked, c.title, c.count]).sort()).toEqual([
      [true, "", 1],
      [true, "", 2],
    ]);
    const mara = locked.find((c) => c.count === 2)?.folder as string;
    await expect(lib.chatMessages(mara)).rejects.toBeInstanceOf(MessagesLocked);
    await expect(lib.chatMessages(mara, other)).rejects.toBeInstanceOf(MessagesLocked);
    expect(await lib.search("secret")).toEqual([]);

    // Opened.
    const open = await lib.chats(identity);
    const m = open.find((c) => c.folder === mara);
    expect(m).toMatchObject({
      title: "Mara Lighthouse",
      kind: "direct",
      count: 2,
      encrypted: true,
      participants: ["Marabel", "Me"],
    });
    const msgs = await lib.chatMessages(mara, identity);
    expect(msgs.map((x) => x.text)).toEqual(["secret a", "secret b"]);
    const a = msgs[0]?.attachments?.[0];
    expect(a?.name).toBe("IMG-1.jpg");
    const media = await decryptBytes(identity, await readFile(join(root, mara, a?.file as string)));
    expect(Buffer.from(media).toString()).toBe("PHOTO-BYTES-lighthouse");
    expect((await lib.search("secret", 10, identity)).map((h) => h.message.id)).toEqual([
      "c",
      "b",
      "a",
    ]);
    expect((await lib.blend([mara], {}, identity)).messages).toHaveLength(2);
    // The conversation still holds the chat, under its new folder.
    expect((await lib.conversations(open)).some((c) => c.chats.includes(mara))).toBe(true);

    // Who I am: a batch of its own, no key needed.
    await lib.setMe(mara, "Me");
    expect((await lib.chats(identity)).find((c) => c.folder === mara)?.me).toBe("Me");

    // Deleting needs the key; it stays deleted through a later import.
    await expect(lib.deleteMessages(mara, ["a"])).rejects.toBeInstanceOf(MessagesLocked);
    expect(await lib.deleteMessages(mara, ["a"], identity)).toBe(1);
    expect(await readdir(join(root, mara, "media"))).toEqual([]);
    await lib.importChat(
      { service: "whatsapp", title: "Mara Lighthouse" },
      [text("a", "2024-05-01T10:00:00Z")],
      "test",
    );
    expect((await lib.chatMessages(mara, identity)).map((x) => x.id)).toEqual(["b"]);

    // Opened again from the files by a new library (another start).
    lib.lock();
    lib = await MessageLibrary.open(root, { lookupKey });
    expect((await lib.chatMessages(mara, identity)).map((x) => x.id)).toEqual(["b"]);
    expect(await lib.deleteChat(mara)).toBe(1);
    expect((await lib.chats()).map((c) => c.count)).toEqual([1]);
  });
});
