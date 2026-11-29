import { generateHybridIdentity, identityToRecipient } from "age-encryption";
import { describe, expect, it } from "vitest";
import {
  formatNameLine,
  isId,
  newEntryKey,
  newId,
  openEntryKey,
  openName,
  parseNames,
  sealName,
} from "../src/index.ts";

describe("ids", () => {
  it("are 26 random lowercase base32 characters", () => {
    const ids = new Set(Array.from({ length: 1000 }, newId));
    expect(ids.size).toBe(1000);
    for (const id of ids) expect(isId(id)).toBe(true);
    expect(isId("ABCDEFGHIJKLMNOPQRSTUVWXYZ")).toBe(false);
    expect(isId("abc")).toBe(false);
    expect(isId("abcdefghijklmnopqrstuvwxy1")).toBe(false);
  });
});

describe("entry keys and names", () => {
  it("seal names that only the entry key opens", async () => {
    const identity = await generateHybridIdentity();
    const recipient = await identityToRecipient(identity);
    const entry = await newEntryKey([recipient]);
    expect(isId(entry.k)).toBe(true);
    expect(await openEntryKey(identity, entry.file)).toEqual(entry.key);

    const id = newId();
    const details = {
      name: "Holiday – Été 2026.mp4",
      type: "video/mp4",
      size: 123456789,
      modified: "2026-07-01T10:00:00.000Z",
    };
    const line = sealName(entry, id, details);
    expect(line).toMatchObject({ id, k: entry.k, dir: false });
    expect(formatNameLine(line)).not.toContain("Holiday");
    expect(openName(entry.key, line)).toEqual(details);
    // Bound to its id: copied onto another entry it doesn't open.
    expect(() => openName(entry.key, { ...line, id: newId() })).toThrow(/damaged/);
    const other = await newEntryKey([recipient]);
    expect(() => openName(other.key, line)).toThrow(/damaged/);
    // Each seal is different (random nonce).
    expect(sealName(entry, id, details).n).not.toBe(line.n);
    expect(sealName(entry, newId(), { ...details, type: "", size: 0 }, true).dir).toBe(true);
  });

  it("read names files: later lines replace earlier ones, broken lines are skipped", async () => {
    const identity = await generateHybridIdentity();
    const entry = await newEntryKey([await identityToRecipient(identity)]);
    const a = newId();
    const b = newId();
    const d = { type: "text/plain", size: 1, modified: "2026-01-01T00:00:00.000Z" };
    const text = [
      formatNameLine(sealName(entry, a, { ...d, name: "first" })),
      formatNameLine(sealName(entry, b, { ...d, name: "other" })),
      "not json",
      JSON.stringify({ id: "bad", k: entry.k, n: "x" }),
      formatNameLine(sealName(entry, a, { ...d, name: "renamed" })),
      '{"id":"cut off',
    ].join("\n");
    const lines = parseNames(text);
    expect([...lines.keys()]).toEqual([a, b]);
    expect(openName(entry.key, lines.get(a) as never).name).toBe("renamed");
    expect(openName(entry.key, lines.get(b) as never).name).toBe("other");
  });
});
