import { hkdfSync } from "node:crypto";
import { generateHybridIdentity, identityToRecipient } from "age-encryption";
import { describe, expect, it } from "vitest";
import {
  checkWords,
  decryptBytes,
  encryptBytes,
  hashKeyOf,
  identityOfSeed,
  isRecipient,
  keyedHash,
  keyPairFromWords,
  lockIdentity,
  looksLikeLockedIdentity,
  newRecoveryWords,
  passphraseStrength,
  recipientOf,
  SealError,
  seedOfIdentity,
  unlockIdentity,
  WORDS,
  wordsToEntropy,
} from "../src/index.ts";

// The BIP-39 test vector for 32 bytes of 0x7f.
const VECTOR =
  "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title";

describe("recovery words", () => {
  it("makes 24 words from the list, different each time", () => {
    const a = newRecoveryWords();
    const b = newRecoveryWords();
    expect(a).toHaveLength(24);
    for (const w of a) expect(WORDS).toContain(w);
    expect(a.join(" ")).not.toBe(b.join(" "));
    expect(checkWords(a)).toBeUndefined();
  });

  it("reads the words however they are typed", () => {
    expect(wordsToEntropy(VECTOR)).toEqual(new Uint8Array(32).fill(0x7f));
    const numbered = VECTOR.split(" ")
      .map((w, i) => `${i + 1}. ${w.toUpperCase()}`)
      .join("\n");
    expect(wordsToEntropy(numbered)).toEqual(new Uint8Array(32).fill(0x7f));
    // The first four letters are enough.
    const short = VECTOR.split(" ").map((w) => w.slice(0, 4));
    expect(wordsToEntropy(short)).toEqual(new Uint8Array(32).fill(0x7f));
  });

  it("says plainly what is wrong", () => {
    expect(checkWords("")).toBe("Enter your 24 recovery words.");
    expect(checkWords(VECTOR.split(" ").slice(0, 23))).toBe(
      "There should be 24 words; these are 23.",
    );
    const typo = VECTOR.split(" ");
    typo[4] = "wavx";
    expect(checkWords(typo)).toBe(
      "Word 5, “wavx”, isn't one of the recovery words. Check its spelling.",
    );
    const swapped = VECTOR.split(" ");
    [swapped[0], swapped[2]] = [swapped[2] as string, swapped[0] as string];
    expect(checkWords(swapped)).toMatch(/don't fit together/);
    expect(() => wordsToEntropy(swapped)).toThrow(SealError);
  });
});

describe("keys", () => {
  it("derives the same key pair from the same words, a different one from others", async () => {
    const a = await keyPairFromWords(VECTOR);
    const b = await keyPairFromWords(VECTOR.toUpperCase());
    expect(a).toEqual(b);
    expect(a.identity).toMatch(/^AGE-SECRET-KEY-PQ-1[0-9A-Z]+$/);
    expect(a.recipient).toMatch(/^age1pq1/);
    expect(a.recipient).toBe(await identityToRecipient(a.identity));
    const c = await keyPairFromWords(newRecoveryWords());
    expect(c.identity).not.toBe(a.identity);
  });

  it("keeps the derivation stable", async () => {
    const a = await keyPairFromWords(VECTOR);
    const seed = seedOfIdentity(a.identity);
    expect(identityOfSeed(seed)).toBe(a.identity);
    // HKDF-SHA-256(entropy, "allod", "allod identity v1"), as the spec says (checked with Node's).
    const expected = hkdfSync(
      "sha256",
      new Uint8Array(32).fill(0x7f),
      "allod",
      "allod identity v1",
      32,
    );
    expect(seed).toEqual(new Uint8Array(expected));
  });

  it("works with identities made by age itself", async () => {
    const identity = await generateHybridIdentity();
    const seed = seedOfIdentity(identity);
    expect(identityOfSeed(seed)).toBe(identity);
    expect(await recipientOf(identity)).toBe(await identityToRecipient(identity));
    const recipient = await recipientOf(identity);
    expect(isRecipient(recipient)).toBe(true);
    expect(isRecipient("age1pq1nope")).toBe(false);
    expect(isRecipient(identity)).toBe(false);
  });

  it("encrypts for the derived recipient and decrypts with the derived identity", async () => {
    const { identity, recipient } = await keyPairFromWords(VECTOR);
    const sealed = await encryptBytes([recipient], "hello");
    expect(new TextDecoder().decode(await decryptBytes(identity, sealed))).toBe("hello");
  });

  it("rejects what isn't an identity", () => {
    expect(() => seedOfIdentity("AGE-SECRET-KEY-1QQQ")).toThrow(/isn't an Allod key/);
    expect(() => seedOfIdentity("hello")).toThrow(SealError);
  });

  it("locks and unlocks the identity with a passphrase", async () => {
    const { identity } = await keyPairFromWords(VECTOR);
    const file = await lockIdentity(identity, "correct horse battery", { workFactor: 10 });
    expect(looksLikeLockedIdentity(file)).toBe(true);
    expect(new TextDecoder().decode(file)).not.toContain(identity);
    expect(await unlockIdentity(file, "correct horse battery")).toBe(identity);
    await expect(unlockIdentity(file, "wrong horse battery")).rejects.toThrow(
      "That passphrase is wrong.",
    );
    await expect(unlockIdentity(new Uint8Array([1, 2, 3]), "x")).rejects.toThrow(/damaged/);
    const cut = file.slice(0, file.length - 5);
    await expect(unlockIdentity(cut, "correct horse battery")).rejects.toThrow(/damaged/);
  });

  it("uses scrypt 2^18 by default", async () => {
    const { identity } = await keyPairFromWords(VECTOR);
    const file = await lockIdentity(identity, "a passphrase of mine");
    expect(new TextDecoder().decode(file.subarray(0, 80))).toMatch(/-> scrypt \S+ 18\n/);
  });

  it("derives a hash key and keyed hashes", async () => {
    const { identity } = await keyPairFromWords(VECTOR);
    const key = hashKeyOf(identity);
    expect(key).toHaveLength(32);
    expect(key).not.toEqual(seedOfIdentity(identity));
    const a = keyedHash(key, new TextEncoder().encode("photo"));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(keyedHash(key, new TextEncoder().encode("photo"))).toBe(a);
    const other = hashKeyOf((await keyPairFromWords(newRecoveryWords())).identity);
    expect(keyedHash(other, new TextEncoder().encode("photo"))).not.toBe(a);
  });
});

describe("passphrase strength", () => {
  it("rates passphrases", () => {
    expect(passphraseStrength("short").score).toBe(0);
    expect(passphraseStrength("short").hint).toBe("At least 10 characters (5 more).");
    expect(passphraseStrength("password123").score).toBe(1);
    expect(passphraseStrength("aaaaaaaaaaaa").score).toBe(1);
    expect(passphraseStrength("Tr0ub4dor&3x").score).toBeGreaterThanOrEqual(3);
    expect(passphraseStrength("velvet lantern orbit gravel spoon").score).toBeGreaterThanOrEqual(3);
  });
});
