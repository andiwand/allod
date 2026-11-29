import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { generateHybridIdentity, identityToRecipient } from "age-encryption";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decryptBytes, newEntryKey, newId, openName, sealName } from "../src/index.ts";
import {
  ArrivalSealer,
  addRecipient,
  appendName,
  compactNames,
  EntryKeys,
  encryptedNameOf,
  encryptionRule,
  listEncrypted,
  moveName,
  readEntryKey,
  readNames,
  readRecipients,
  removeName,
  writeEntryKey,
  writeRecipients,
} from "../src/node.ts";

let identity: string;
let recipient: string;
let place: string;

beforeAll(async () => {
  identity = await generateHybridIdentity();
  recipient = await identityToRecipient(identity);
});
beforeEach(async () => {
  place = await mkdtemp(join(tmpdir(), "allod-seal-"));
});
afterEach(async () => {
  await rm(place, { recursive: true, force: true });
});

const details = (name: string) => ({
  name,
  type: "text/plain",
  size: 3,
  modified: "2026-05-01T12:00:00.000Z",
});

describe("recipients", () => {
  it("are written with a comment naming whose they are, in the format age -R reads", async () => {
    expect(await readRecipients(place)).toEqual([]);
    await addRecipient(place, { recipient, comment: "andreas" });
    await addRecipient(place, { recipient, comment: "again" });
    const text = await readFile(join(place, ".allod-keys", "recipients.txt"), "utf8");
    expect(text).toBe(`# andreas\n${recipient}\n`);
    const other = await identityToRecipient(await generateHybridIdentity());
    await addRecipient(place, { recipient: other, comment: "maria\nevil" });
    expect(await readRecipients(place)).toEqual([
      { recipient, comment: "andreas" },
      { recipient: other, comment: "maria evil" },
    ]);
    await writeRecipients(place, [{ recipient: other, comment: "" }]);
    expect(await readRecipients(place)).toEqual([{ recipient: other, comment: "someone" }]);
  });
});

describe("entry keys", () => {
  it("are stored as age files in .allod-keys", async () => {
    const entry = await newEntryKey([recipient]);
    await writeEntryKey(place, entry);
    expect(await readdir(join(place, ".allod-keys"))).toEqual([`${entry.k}.age`]);
    expect(await readEntryKey(place, entry.k)).toEqual(entry.file);
    expect(await new EntryKeys(place, identity).get(entry.k)).toEqual(entry.key);
    await expect(readEntryKey(place, newId())).rejects.toThrow(/missing/);
    await expect(readEntryKey(place, "../../etc/passwd")).rejects.toThrow();
  });
});

describe("names files", () => {
  it("append, rename, move, remove and compact", async () => {
    const entry = await newEntryKey([recipient]);
    const a = newId();
    const b = newId();
    await writeFile(join(place, `${a}.age`), "x");
    await mkdir(join(place, b));
    await appendName(place, sealName(entry, a, details("a.txt")));
    await appendName(place, sealName(entry, b, { ...details("Folder"), type: "" }, true));
    await appendName(place, sealName(entry, a, details("renamed.txt")));
    const listed = await listEncrypted(place);
    expect(listed.map((e) => [e.id, e.dir]).sort()).toEqual(
      [
        [a, false],
        [b, true],
      ].sort(),
    );
    const la = listed.find((e) => e.id === a);
    expect(openName(entry.key, la?.line as never).name).toBe("renamed.txt");

    // Rewritten: the earlier line of a goes.
    await compactNames(place);
    expect(
      (await readFile(join(place, ".allod-names.jsonl"), "utf8")).trim().split("\n"),
    ).toHaveLength(2);

    // Move a into folder b: the line moves as it is.
    await rename(join(place, `${a}.age`), join(place, b, `${a}.age`));
    const moved = await moveName(place, join(place, b), a);
    expect((await readNames(join(place, b))).get(a)).toEqual(moved);
    expect((await readNames(place)).has(a)).toBe(false);
    expect((await listEncrypted(join(place, b))).map((e) => e.id)).toEqual([a]);

    // A line without its file isn't listed, and goes on compacting.
    await rm(join(place, b, `${a}.age`));
    expect(await listEncrypted(join(place, b))).toEqual([]);
    await compactNames(join(place, b));
    expect(await readdir(join(place, b))).toEqual([]);

    await removeName(place, b);
    expect(await readNames(place)).toEqual(new Map());
  });

  it("start a new line after a cut-off one", async () => {
    const entry = await newEntryKey([recipient]);
    const a = newId();
    await writeFile(join(place, ".allod-names.jsonl"), '{"id":"cut');
    await appendName(place, sealName(entry, a, details("a")));
    expect([...(await readNames(place)).keys()]).toEqual([a]);
  });

  it("keep every line when many are appended at once", async () => {
    const entry = await newEntryKey([recipient]);
    const ids = Array.from({ length: 50 }, newId);
    await Promise.all(ids.map((id) => appendName(place, sealName(entry, id, details(id)))));
    expect((await readNames(place)).size).toBe(50);
  });

  it("tell encrypted names by their form", () => {
    const id = newId();
    expect(encryptedNameOf(`${id}.age`)).toEqual({ id, dir: false });
    expect(encryptedNameOf(id)).toEqual({ id, dir: true });
    expect(encryptedNameOf("photo.jpg")).toBeUndefined();
  });
});

describe("rules", () => {
  it("find .allod-encrypt in the folder or above, up to the place", async () => {
    await mkdir(join(place, "a", "b", "c"), { recursive: true });
    expect(await encryptionRule(place, join(place, "a", "b", "c"))).toBeUndefined();
    await writeFile(join(place, "a", ".allod-encrypt"), "");
    expect(await encryptionRule(place, join(place, "a", "b", "c"))).toBe(join(place, "a"));
    expect(await encryptionRule(place, place)).toBeUndefined();
    await writeFile(join(place, ".allod-encrypt"), "");
    expect(await encryptionRule(place, place)).toBe(place);
    expect(await encryptionRule(join(place, "a"), join(place, "..", "elsewhere"))).toBeUndefined();
  });
});

describe("encrypting on arrival", () => {
  it("writes only the encrypted file and a sealed names line", async () => {
    await addRecipient(place, { recipient, comment: "me" });
    const sealer = new ArrivalSealer(place);
    const secret = "the plain content, which must not be on disk";
    const parts = [
      new TextEncoder().encode(secret.slice(0, 10)),
      new TextEncoder().encode(secret.slice(10)),
    ];
    const sealed = await sealer.seal("Backup/2026", {
      name: "IMG_0001.txt",
      type: "text/plain",
      modified: new Date("2026-03-04T05:06:07Z"),
      content: Readable.from(parts),
    });
    expect(sealed.size).toBe(secret.length);
    const dir = join(place, "Backup", "2026");
    expect((await readdir(dir)).sort()).toEqual([".allod-names.jsonl", `${sealed.id}.age`].sort());
    for (const file of [join(dir, `${sealed.id}.age`), join(dir, ".allod-names.jsonl")]) {
      const raw = await readFile(file, "utf8");
      expect(raw).not.toContain("plain content");
      expect(raw).not.toContain("IMG_0001");
    }
    const bytes = new Uint8Array(await readFile(sealed.path));
    expect(new TextDecoder().decode(await decryptBytes(identity, bytes))).toBe(secret);
    const keys = new EntryKeys(place, identity);
    const [entry] = await listEncrypted(dir);
    expect(entry?.id).toBe(sealed.id);
    const key = await keys.get(entry?.line.k as string);
    expect(openName(key, entry?.line as never)).toEqual({
      name: "IMG_0001.txt",
      type: "text/plain",
      size: secret.length,
      modified: "2026-03-04T05:06:07.000Z",
    });

    // Bytes and web streams work too; one entry key for both.
    const two = await sealer.seal(dir, { name: "b.bin", content: new Uint8Array(70_000).fill(7) });
    expect(two.line.k).toBe(sealed.line.k);
    expect(two.size).toBe(70_000);
    const folder = await sealer.sealFolder(dir, "Holiday");
    expect(folder.line.dir).toBe(true);
    expect((await listEncrypted(dir)).length).toBe(3);
  });

  it("makes a new entry key after an hour, and keeps none in memory after forget", async () => {
    let now = 0;
    const sealer = new ArrivalSealer(place, { recipients: [recipient], now: () => now });
    const a = await sealer.seal(place, { name: "a", content: new Uint8Array([1]) });
    now += 59 * 60_000;
    const b = await sealer.seal(place, { name: "b", content: new Uint8Array([2]) });
    expect(b.line.k).toBe(a.line.k);
    now += 2 * 60_000;
    const c = await sealer.seal(place, { name: "c", content: new Uint8Array([3]) });
    expect(c.line.k).not.toBe(a.line.k);
    sealer.forget();
    const d = await sealer.seal(place, { name: "d", content: new Uint8Array([4]) });
    expect(d.line.k).not.toBe(c.line.k);
    expect((await readdir(join(place, ".allod-keys"))).length).toBe(3);
  });

  it("refuses without recipients, or outside its place, and leaves nothing behind", async () => {
    const sealer = new ArrivalSealer(place);
    await expect(sealer.seal(place, { name: "x", content: new Uint8Array(1) })).rejects.toThrow(
      /isn't set up/,
    );
    const withKey = new ArrivalSealer(place, { recipients: [recipient] });
    await expect(
      withKey.seal(join(place, ".."), { name: "x", content: new Uint8Array(1) }),
    ).rejects.toThrow(/isn't in this place/);
    // A stream that fails halfway: no part file stays.
    const failing = new ReadableStream<Uint8Array>({
      pull(c) {
        c.error(new Error("connection lost"));
      },
    });
    await expect(withKey.seal(place, { name: "y", content: failing })).rejects.toThrow();
    const left = (await readdir(place)).filter((n) => n !== ".allod-keys");
    expect(left).toEqual([]);
  });
});

describe("sharing a place", () => {
  it("encrypts what Allod encrypted again for a new list, and leaves other age files alone", async () => {
    const { resealPlace, readRecipients } = await import("../src/node.ts");
    const { decryptBytes, encryptBytes, keyPairFromWords, newRecoveryWords } = await import(
      "../src/index.ts"
    );
    const { mkdtemp, mkdir, readFile, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const anna = await keyPairFromWords(newRecoveryWords());
    const ben = await keyPairFromWords(newRecoveryWords());
    const place = await mkdtemp(join(tmpdir(), "allod-reseal-"));
    try {
      await mkdir(join(place, ".allod-keys"));
      const id = "abcdefghijklmnopqrstuvwxyz";
      await writeFile(join(place, `${id}.age`), await encryptBytes([anna.recipient], "trip"));
      await writeFile(
        join(place, ".allod-keys", "k.age"),
        await encryptBytes([anna.recipient], "key"),
      );
      await writeFile(join(place, "mine.age"), await encryptBytes([anna.recipient], "own"));
      const r = await resealPlace(place, anna.identity, [
        { recipient: anna.recipient, comment: "anna" },
        { recipient: ben.recipient, comment: "ben" },
      ]);
      expect(r).toEqual({ resealed: 2, skipped: 0 });
      const text = async (p: string, who: string) =>
        new TextDecoder().decode(await decryptBytes(who, new Uint8Array(await readFile(p))));
      expect(await text(join(place, `${id}.age`), ben.identity)).toBe("trip");
      expect(await text(join(place, ".allod-keys", "k.age"), ben.identity)).toBe("key");
      await expect(text(join(place, "mine.age"), ben.identity)).rejects.toThrow();
      expect((await readRecipients(place)).map((x) => x.comment)).toEqual(["anna", "ben"]);
      // Taken out again: only anna.
      await resealPlace(place, anna.identity, [{ recipient: anna.recipient, comment: "anna" }]);
      await expect(text(join(place, `${id}.age`), ben.identity)).rejects.toThrow();
      expect(await text(join(place, `${id}.age`), anna.identity)).toBe("trip");
    } finally {
      await rm(place, { recursive: true, force: true });
    }
  });
});
