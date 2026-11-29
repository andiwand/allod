import { Decrypter, Encrypter, generateHybridIdentity, identityToRecipient } from "age-encryption";
import { beforeAll, describe, expect, it } from "vitest";
import {
  CHUNK,
  cipherRangeOf,
  decryptBytes,
  decryptRange,
  decryptStream,
  encryptBytes,
  encryptStream,
  fileKeyOf,
  payloadKeyOf,
  payloadSizeOf,
  plainSizeOf,
  readHead,
  SealedReader,
  SealingFile,
} from "../src/index.ts";

let identity: string;
let recipient: string;

beforeAll(async () => {
  identity = await generateHybridIdentity();
  recipient = await identityToRecipient(identity);
});

/** Bytes that differ everywhere, so a wrong offset shows. */
function pattern(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + (i >> 8) * 7) & 255;
  return out;
}

async function ageEncrypt(plain: Uint8Array, recipients = [recipient]): Promise<Uint8Array> {
  const e = new Encrypter();
  for (const r of recipients) e.addRecipient(r);
  return e.encrypt(plain);
}

const streamOf = (bytes: Uint8Array, piece = 10_000) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += piece) c.enqueue(bytes.slice(i, i + piece));
      c.close();
    },
  });

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const p of stream as unknown as AsyncIterable<Uint8Array>) parts.push(p);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

describe("whole files", () => {
  it("round-trips bytes, readable by age", async () => {
    const plain = pattern(100_000);
    const sealed = await encryptBytes([recipient], plain);
    expect(await decryptBytes(identity, sealed)).toEqual(plain);
    const d = new Decrypter();
    d.addIdentity(identity);
    expect(await d.decrypt(sealed)).toEqual(plain);
  });

  it("round-trips streams", async () => {
    const plain = pattern(3 * CHUNK + 123);
    const sealed = await collect(await encryptStream([recipient], streamOf(plain)));
    expect(await decryptBytes(identity, sealed)).toEqual(plain);
    expect(await collect(await decryptStream(identity, streamOf(sealed, 7777)))).toEqual(plain);
  });

  it("encrypts for several recipients", async () => {
    const other = await generateHybridIdentity();
    const sealed = await encryptBytes([recipient, await identityToRecipient(other)], "both");
    expect(new TextDecoder().decode(await decryptBytes(other, sealed))).toBe("both");
    expect(new TextDecoder().decode(await decryptBytes(identity, sealed))).toBe("both");
  });

  it("says plainly when the key is wrong or the file damaged", async () => {
    const sealed = await encryptBytes([recipient], pattern(1000));
    const stranger = await generateHybridIdentity();
    await expect(decryptBytes(stranger, sealed)).rejects.toThrow(
      "This file isn't encrypted for your key.",
    );
    const broken = sealed.slice();
    broken[broken.length - 3] = (broken[broken.length - 3] as number) ^ 1;
    await expect(decryptBytes(identity, broken)).rejects.toThrow(/damaged/);
    await expect(encryptBytes(["nobody"], "x")).rejects.toThrow(/isn't a public key/);
    await expect(encryptBytes([], "x")).rejects.toThrow(/nobody to encrypt for/);
  });
});

describe("parts of files", () => {
  const sizes = [0, 1, 1000, CHUNK - 1, CHUNK, CHUNK + 1, 2 * CHUNK, 3 * CHUNK + 4567];

  for (const size of sizes) {
    it(`decrypts ranges of a ${size}-byte file made by age`, async () => {
      const plain = pattern(size);
      const sealed = await ageEncrypt(plain);
      const head = readHead(sealed);
      expect(head).toBeDefined();
      if (!head) return;
      expect(head.payloadStart).toBeGreaterThan(1000);
      expect(plainSizeOf(sealed.length, head.payloadStart)).toBe(size);
      expect(head.payloadStart + payloadSizeOf(size)).toBe(sealed.length);
      const fileKey = await fileKeyOf(identity, head.header);
      const key = payloadKeyOf(fileKey, head.nonce);
      const ranges: [number, number][] = [
        [0, size],
        [0, 1],
        [Math.max(0, size - 1), size],
        [Math.floor(size / 3), Math.floor((2 * size) / 3)],
        [CHUNK - 10, CHUNK + 10],
        [Math.max(0, size - CHUNK - 5), size + 100],
        [size, size],
        [5, 5],
      ];
      for (const [start, end] of ranges) {
        const r = cipherRangeOf(head.payloadStart, sealed.length, start, end);
        const got = decryptRange(
          key,
          head.payloadStart,
          sealed.length,
          sealed.slice(r.start, r.end),
          start,
          end,
        );
        const s = Math.min(start, size);
        expect(got, `[${start}, ${end})`).toEqual(plain.slice(s, Math.max(s, Math.min(end, size))));
      }
    });
  }

  it("fetches only the chunks it needs", async () => {
    const plain = pattern(10 * CHUNK + 99);
    const sealed = await ageEncrypt(plain);
    const reads: [number, number][] = [];
    const reader = await SealedReader.open(
      { identity },
      async (start, end) => {
        reads.push([start, end]);
        return sealed.slice(start, end);
      },
      sealed.length,
    );
    expect(reader.size).toBe(plain.length);
    reads.length = 0;
    expect(await reader.read(5 * CHUNK + 10, 5 * CHUNK + 20)).toEqual(
      plain.slice(5 * CHUNK + 10, 5 * CHUNK + 20),
    );
    expect(reads).toHaveLength(1);
    const [s, e] = reads[0] as [number, number];
    expect(e - s).toBe(CHUNK + 16);
    // The last chunk, shorter, with the last-chunk flag.
    expect(await reader.read(10 * CHUNK, Infinity)).toEqual(plain.slice(10 * CHUNK));
    // Again with the file key alone.
    const again = await SealedReader.open(
      { fileKey: reader.fileKey },
      async (start, end) => sealed.slice(start, end),
      sealed.length,
    );
    expect(await again.read(0, plain.length)).toEqual(plain);
  });

  it("finds a header longer than the first read", async () => {
    const recipients = [recipient];
    for (let i = 0; i < 8; i++)
      recipients.push(await identityToRecipient(await generateHybridIdentity()));
    const sealed = await ageEncrypt(pattern(500), recipients);
    expect(readHead(sealed.slice(0, 8192))).toBeUndefined();
    const reader = await SealedReader.open(
      { identity },
      async (start, end) => sealed.slice(start, end),
      sealed.length,
    );
    expect(await reader.read(0, 500)).toEqual(pattern(500));
  });

  it("notices changed chunks and a dropped last chunk", async () => {
    const plain = pattern(3 * CHUNK);
    const sealed = await ageEncrypt(plain);
    const head = readHead(sealed);
    if (!head) throw new Error("no head");
    const key = payloadKeyOf(await fileKeyOf(identity, head.header), head.nonce);
    const broken = sealed.slice();
    const at = head.payloadStart + CHUNK + 16 + 5;
    broken[at] = (broken[at] as number) ^ 1;
    const r = cipherRangeOf(head.payloadStart, sealed.length, CHUNK, CHUNK + 10);
    expect(() =>
      decryptRange(
        key,
        head.payloadStart,
        sealed.length,
        broken.slice(r.start, r.end),
        CHUNK,
        CHUNK + 10,
      ),
    ).toThrow(/damaged/);
    // Cut after two whole chunks: the second isn't sealed as the last one.
    const cut = sealed.length - (CHUNK + 16);
    const r2 = cipherRangeOf(head.payloadStart, cut, CHUNK, CHUNK + 10);
    expect(() =>
      decryptRange(key, head.payloadStart, cut, sealed.slice(r2.start, r2.end), CHUNK, CHUNK + 10),
    ).toThrow(/damaged/);
    expect(() => plainSizeOf(head.payloadStart + 10, head.payloadStart)).toThrow(/cut off/);
    expect(() => readHead(new TextEncoder().encode("hello world, not age at all"))).toThrow(
      /isn't an encrypted file/,
    );
  });
});

describe("encrypting in pieces", () => {
  for (const n of [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK + 17])
    it(`makes a standard age file of ${n} bytes, piece by piece in any order`, async () => {
      const plain = pattern(n);
      const reads: [number, number][] = [];
      const file = await SealingFile.start([recipient], n, async (a, b) => {
        reads.push([a, b]);
        return plain.slice(a, b);
      });
      // Odd pieces, out of order, one asked twice (a retry): the same bytes come out.
      const cuts = [0, 7, 1000, 70_000, 70_001, 200_000].filter((c) => c < file.size);
      cuts.push(file.size);
      const pieces = cuts.slice(0, -1).map((c, i) => [c, cuts[i + 1] as number] as const);
      const out = new Uint8Array(file.size);
      for (const [a, b] of [...pieces].reverse()) out.set(await file.slice(a, b), a);
      const again = pieces[0] ? await file.slice(pieces[0][0], pieces[0][1]) : new Uint8Array(0);
      expect(again).toEqual(out.subarray(0, again.length));
      expect(await decryptBytes(identity, out)).toEqual(plain);
      const d = new Decrypter();
      d.addIdentity(identity);
      expect(await d.decrypt(out)).toEqual(plain);
      // Only what a piece covers is read.
      for (const [a, b] of reads) expect(b - a).toBeLessThanOrEqual(Math.max(n, 4 * CHUNK));
    });
});
