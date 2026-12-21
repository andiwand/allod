import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type IncomingMessage, MessageLibrary } from "../src/index.ts";

let work: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-messages-"));
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

async function archive(name: string): Promise<MessageLibrary> {
  const root = join(work, name);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "allod.toml"), '[layout]\ndefault_timezone = "UTC"\n');
  return MessageLibrary.open(root);
}

const stage = (library: MessageLibrary, content: string) =>
  library.stage(Readable.from([Buffer.from(content)]));

const text = (id: string, time: string, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
  id,
  time,
  sender: "Anna",
  text: id,
  ...extra,
});

const tmpFiles = (library: MessageLibrary) => readdir(join(library.root, ".allod", "tmp"));

describe("the archive", () => {
  it("resolves chat folders only", async () => {
    const library = await archive("resolve");
    expect(library.resolve("whatsapp/Anna")).toBe(join(library.root, "whatsapp", "Anna"));
    for (const bad of ["whatsapp", "", "../x/y", "whatsapp/..", ".allod/tmp", "a/b/c", "a/b\\c"]) {
      expect(() => library.resolve(bad)).toThrow();
    }
    // Not a way to delete a whole service or the settings.
    await expect(library.deleteChat("whatsapp")).rejects.toThrow();
  });

  it("stores media shared by messages once, and discards what it doesn't keep", async () => {
    const library = await archive("shared");
    const chat = { service: "test", title: "Anna" };
    const photo = await stage(library, "photo");
    const r1 = await library.importChat(
      chat,
      [
        text("a", "2024-05-01T10:00:00Z", {
          attachments: [{ name: "p.jpg", file: photo, kind: "image" }],
        }),
      ],
      "test",
    );
    expect(r1).toMatchObject({ added: 1, media: 1 });
    await library.deleteMessages("test/Anna", ["a"]);

    // The same staged file in a deleted message and in a new one: the new one gets it.
    const again = await stage(library, "photo2");
    const r2 = await library.importChat(
      chat,
      [
        text("a", "2024-05-01T10:00:00Z", {
          attachments: [{ name: "p.jpg", file: again, kind: "image" }],
        }),
        text("b", "2024-05-01T10:01:00Z", {
          attachments: [{ name: "q.jpg", file: again, kind: "image" }],
        }),
        text("c", "2024-05-01T10:02:00Z", {
          attachments: [{ name: "r.jpg", file: again, kind: "image" }],
        }),
      ],
      "test",
    );
    expect(r2).toMatchObject({ added: 2, deleted: 1, media: 1, total: 2 });
    const messages = await library.chatMessages("test/Anna");
    expect(messages.map((m) => m.attachments?.[0]?.file)).toEqual(["media/q.jpg", "media/q.jpg"]);
    expect(await tmpFiles(library)).toEqual([]);
  });

  it("adds media to a message whose earlier export lacked it", async () => {
    const library = await archive("omitted");
    const chat = { service: "test", title: "Ben", id: "ben" };
    await library.importChat(chat, [text("a", "2024-05-01T10:00:00Z", { omitted: true })], "test");
    const photo = await stage(library, "photo");
    const r = await library.importChat(
      chat,
      [
        text("a", "2024-05-01T10:00:00Z", {
          attachments: [{ name: "p.jpg", file: photo, kind: "image" }],
        }),
      ],
      "test",
    );
    expect(r).toMatchObject({ added: 0, existing: 1, media: 1 });
    const [m] = await library.chatMessages("test/Ben");
    expect(m?.omitted).toBeUndefined();
    expect(m?.attachments?.[0]?.file).toBe("media/p.jpg");
  });

  it("lets a source reconcile incoming messages with what the chat has", async () => {
    const library = await archive("reconcile");
    const chat = { service: "test", title: "Anna" };
    await library.importChat(chat, [text("old", "2024-05-01T10:00:00Z")], "export");
    const photo = await stage(library, "photo");
    let seen: string[] = [];
    const r = await library.importChat(
      chat,
      [
        text("dup", "2024-05-01T10:00:00Z", {
          attachments: [{ name: "p.jpg", file: photo, kind: "image" }],
        }),
        text("new", "2024-05-01T11:00:00Z"),
      ],
      "backup",
      {
        reconcile: (existing, incoming) => {
          seen = existing.map((m) => m.id);
          return incoming.filter((m) => m.id !== "dup");
        },
      },
    );
    expect(seen).toEqual(["old"]);
    expect(r).toMatchObject({ added: 1, total: 2, media: 0 });
    // The dropped message's staged photo is discarded.
    expect(await tmpFiles(library)).toEqual([]);
  });

  it("lets a known message gain the reply it lacked", async () => {
    const library = await archive("reply");
    const chat = { service: "test", title: "Dana" };
    await library.importChat(
      chat,
      [text("a", "2024-05-01T10:00:00Z"), text("b", "2024-05-01T10:01:00Z")],
      "export",
    );
    const r = await library.importChat(
      chat,
      [text("b", "2024-05-01T10:01:00Z", { replyTo: "a", text: "changed" })],
      "backup",
    );
    expect(r).toMatchObject({ added: 0, existing: 1 });
    const [, b] = await library.chatMessages("test/Dana");
    expect(b).toMatchObject({ id: "b", text: "b", replyTo: "a" });
  });

  it("finds its folder again after an import that failed half way", async () => {
    const library = await archive("failed");
    const chat = { service: "test", title: "Emil" };
    const photo = await stage(library, "photo");
    await rm(photo.path);
    await expect(
      library.importChat(
        chat,
        [
          text("a", "2024-05-01T10:00:00Z", {
            attachments: [{ name: "p.jpg", file: photo, kind: "image" }],
          }),
        ],
        "test",
      ),
    ).rejects.toThrow();
    await library.importChat(chat, [text("a", "2024-05-01T10:00:00Z")], "test");
    expect(await readdir(join(library.root, "test"))).toEqual(["Emil"]);
  });

  it("tells which messages a new import can't change", async () => {
    const library = await archive("complete");
    const chat = { service: "test", title: "Finn", id: "finn" };
    await library.importChat(
      chat,
      [
        text("a", "2024-05-01T10:00:00Z"),
        text("b", "2024-05-01T10:01:00Z", { omitted: true }),
        text("c", "2024-05-01T10:02:00Z"),
      ],
      "test",
    );
    await library.deleteMessages("test/Finn", ["c"]);
    const complete = await library.complete(chat);
    expect(["a", "b", "c", "d"].map(complete)).toEqual([true, false, true, false]);
  });

  it("keeps media another message still shows when deleting", async () => {
    const library = await archive("delete");
    const chat = { service: "test", title: "Cleo" };
    const one = await stage(library, "same");
    const two = await stage(library, "same");
    await library.importChat(
      chat,
      [
        text("a", "2024-05-01T10:00:00Z", {
          attachments: [{ name: "p.jpg", file: one, kind: "image" }],
        }),
        text("b", "2024-05-01T10:01:00Z", {
          attachments: [{ name: "p.jpg", file: two, kind: "image" }],
        }),
      ],
      "test",
    );
    expect(await library.deleteMessages("test/Cleo", ["a", "unknown"])).toBe(1);
    expect(await readdir(join(library.root, "test", "Cleo", "media"))).toEqual(["p.jpg"]);
    // Its hash isn't a fingerprint: a new message with it keeps it.
    const three = await stage(library, "same");
    await library.importChat(
      chat,
      [
        text("c", "2024-05-01T10:02:00Z", {
          attachments: [{ name: "p.jpg", file: three, kind: "image" }],
        }),
      ],
      "test",
    );
    const messages = await library.chatMessages("test/Cleo");
    expect(messages.map((m) => [m.id, m.attachments?.length])).toEqual([
      ["b", 1],
      ["c", 1],
    ]);
  });

  it("doesn't bring a deleted chat back as an empty folder", async () => {
    const library = await archive("delete-chat");
    const chat = { service: "test", title: "Dora" };
    await library.importChat(chat, [text("a", "2024-05-01T10:00:00Z")], "test");
    expect(await library.deleteChat("test/Dora")).toBe(1);
    const r = await library.importChat(chat, [text("a", "2024-05-01T10:00:00Z")], "test");
    expect(r).toMatchObject({ added: 0, deleted: 1, total: 0 });
    await expect(stat(join(library.root, "test", "Dora"))).rejects.toThrow();
    const deleted = await readFile(join(library.root, "deleted.jsonl"), "utf8");
    expect(deleted).toContain('"message":"a"');
  });

  it("finds a chat by its id after a rename, and keeps two chats of one title apart", async () => {
    const library = await archive("folders");
    const a = await library.importChat(
      { service: "t", title: "Eva", id: "1" },
      [text("a", "2024-05-01T10:00:00Z")],
      "test",
    );
    const b = await library.importChat(
      { service: "t", title: "Eva", id: "2" },
      [text("b", "2024-05-01T10:00:00Z")],
      "test",
    );
    const renamed = await library.importChat(
      { service: "t", title: "Eva M.", id: "1" },
      [text("c", "2024-05-02T10:00:00Z")],
      "test",
    );
    expect([a.folder, b.folder, renamed.folder]).toEqual([
      join(library.root, "t", "Eva"),
      join(library.root, "t", "Eva_2"),
      join(library.root, "t", "Eva"),
    ]);
    expect(renamed.total).toBe(2);
  });
});

describe("conversations and timelines", () => {
  it("groups chats of one name across services, but not emoji names with each other", async () => {
    const library = await archive("conversations");
    const at = "2024-05-01T10:00:00Z";
    await library.importChat({ service: "whatsapp", title: "Ben" }, [text("1", at)], "t");
    await library.importChat({ service: "signal", title: "ben" }, [text("2", at)], "t");
    await library.importChat({ service: "whatsapp", title: "🌸" }, [text("3", at)], "t");
    await library.importChat({ service: "signal", title: "🔥" }, [text("4", at)], "t");
    const chats = (c: { chats: string[] }[]) => c.map((x) => x.chats.sort().join(" + ")).sort();
    expect(chats(await library.conversations())).toEqual([
      "signal/ben + whatsapp/Ben",
      "signal/🔥",
      "whatsapp/🌸",
    ]);
    await library.separateChat("signal/ben");
    await library.linkChats(["whatsapp/🌸", "signal/🔥"], "Flowers");
    const after = await library.conversations();
    expect(chats(after)).toEqual(["signal/ben", "signal/🔥 + whatsapp/🌸", "whatsapp/Ben"]);
    expect(after.find((c) => c.linked)?.title).toBe("Flowers");
  });

  it("pages through a blended timeline without gaps or repeats", async () => {
    const library = await archive("blend");
    // Same times in both chats; folder names whose order depends on case.
    const messages = (prefix: string) =>
      Array.from({ length: 25 }, (_, i) =>
        text(
          `${prefix}${String(i).padStart(2, "0")}`,
          `2024-05-01T10:${String(Math.floor(i / 2)).padStart(2, "0")}:00+02:00`,
        ),
      );
    await library.importChat({ service: "x", title: "anna" }, messages("a"), "t");
    await library.importChat({ service: "x", title: "Ben" }, messages("b"), "t");
    const folders = ["x/anna", "x/Ben"];

    const seen: string[] = [];
    let page = await library.blend(folders, { limit: 7 });
    seen.unshift(...page.messages.map((m) => m.id));
    while (page.older) {
      const first = page.messages[0];
      if (!first) break;
      page = await library.blend(folders, { limit: 7, before: MessageLibrary.cursor(first) });
      seen.unshift(...page.messages.map((m) => m.id));
    }
    expect(seen).toHaveLength(50);
    expect(new Set(seen).size).toBe(50);

    // Forward from the start.
    const forward: string[] = [];
    let next = await library.blend(folders, { limit: 7, around: "2024-05-01T07:00:00Z" });
    expect(next.older).toBe(false);
    forward.push(...next.messages.map((m) => m.id));
    while (next.newer) {
      const last = next.messages.at(-1);
      if (!last) break;
      next = await library.blend(folders, { limit: 7, after: MessageLibrary.cursor(last) });
      forward.push(...next.messages.map((m) => m.id));
    }
    expect(forward).toEqual(seen);
  });

  it("finds messages and sorts chats by their real time", async () => {
    const library = await archive("search");
    await library.importChat(
      { service: "x", title: "Early" },
      [text("e", "2024-05-01T12:00:00+09:00", { text: "Lunch at noon" })],
      "t",
    );
    await library.importChat(
      { service: "x", title: "Late" },
      [text("l", "2024-05-01T05:00:00+00:00", { text: "lunch later" })],
      "t",
    );
    expect((await library.chats()).map((c) => c.title)).toEqual(["Late", "Early"]);
    expect((await library.search("LUNCH")).map((h) => h.message.id)).toEqual(["l", "e"]);
    expect(await library.search("lunch noon anna")).toHaveLength(1);
  });
});

describe("the list of chats", () => {
  it("is made from the summaries kept outside while a chat's files are as they were", async () => {
    let kept: Record<string, { stamp: string; summary: { title: string; count: number } }> = {};
    const summaries = {
      load: () => structuredClone(kept) as never,
      save: (all: never) => {
        kept = structuredClone(all);
      },
    };
    const root = join(work, "kept");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "allod.toml"), '[layout]\ndefault_timezone = "UTC"\n');
    const first = await MessageLibrary.open(root, { summaries });
    await first.importChat(
      { service: "x", title: "Anna" },
      [text("a", "2024-05-01T10:00:00Z")],
      "t",
    );
    await first.importChat(
      { service: "x", title: "Ben" },
      [text("b", "2024-05-02T10:00:00Z")],
      "t",
    );
    expect((await first.chats()).map((c) => c.title)).toEqual(["Ben", "Anna"]);
    await new Promise((r) => setTimeout(r, 300));
    expect(Object.keys(kept).sort()).toEqual(["x/Anna", "x/Ben"]);

    // After a restart: what was kept, not read again (a summary changed here shows as it is).
    (kept["x/Anna"] as { summary: { title: string } }).summary.title = "Anna (kept)";
    const again = await MessageLibrary.open(root, { summaries });
    expect((await again.chats()).map((c) => c.title)).toEqual(["Ben", "Anna (kept)"]);

    // A chat that changed is read again; one gone is forgotten.
    await again.importChat(
      { service: "x", title: "Anna" },
      [text("c", "2024-05-03T10:00:00Z")],
      "t",
    );
    await again.deleteChat("x/Ben");
    const list = await again.chats();
    expect(list.map((c) => [c.title, c.count])).toEqual([["Anna", 2]]);
    await new Promise((r) => setTimeout(r, 300));
    expect(Object.keys(kept)).toEqual(["x/Anna"]);
  });
});
