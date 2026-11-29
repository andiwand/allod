// A user's key pair: an age post-quantum hybrid identity (ML-KEM-768 + X25519) derived from the
// recovery words, kept on the server encrypted with a passphrase (age, scrypt). See "Keys" in
// spec/encryption.md.

import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bech32 } from "@scure/base";
import { Decrypter, Encrypter, identityToRecipient } from "age-encryption";
import { SealError } from "./errors.ts";
import { wordsToEntropy } from "./words.ts";

const utf8 = new TextEncoder();
const IDENTITY_PREFIX = "AGE-SECRET-KEY-PQ-";

export interface KeyPair {
  /** `AGE-SECRET-KEY-PQ-1…`: the secret. */
  identity: string;
  /** `age1pq1…`: the public key, anyone may encrypt for it. */
  recipient: string;
}

/** HKDF-SHA-256 with the salt "allod". */
function derive(ikm: Uint8Array, info: string, length = 32): Uint8Array {
  return hkdf(sha256, ikm, utf8.encode("allod"), utf8.encode(info), length);
}

/** The identity of a 32-byte seed. */
export function identityOfSeed(seed: Uint8Array): string {
  if (seed.length !== 32) throw new SealError("identity", "a seed is 32 bytes");
  return bech32.encode(IDENTITY_PREFIX, bech32.toWords(seed), 2000).toUpperCase();
}

/** The 32-byte seed of a hybrid identity; throws if it isn't one. */
export function seedOfIdentity(identity: string): Uint8Array {
  const text = identity.trim();
  try {
    if (!text.startsWith(`${IDENTITY_PREFIX}1`)) throw new Error();
    const { prefix, words } = bech32.decode(text as `${string}1${string}`, 2000);
    const seed = bech32.fromWords(words);
    if (prefix.toUpperCase() !== IDENTITY_PREFIX || seed.length !== 32) throw new Error();
    return seed;
  } catch {
    throw new SealError("identity", "This isn't an Allod key (AGE-SECRET-KEY-PQ-1…).");
  }
}

/** The key pair the recovery words stand for. Throws a SealError if the words are wrong. */
export async function keyPairFromWords(words: string | readonly string[]): Promise<KeyPair> {
  const identity = identityOfSeed(derive(wordsToEntropy(words), "allod identity v1"));
  return { identity, recipient: await identityToRecipient(identity) };
}

/** The recipient (public key) of an identity. */
export async function recipientOf(identity: string): Promise<string> {
  seedOfIdentity(identity);
  return identityToRecipient(identity.trim());
}

/** Whether a text is a hybrid recipient (`age1pq1…`) that age can encrypt for. */
export function isRecipient(text: string): boolean {
  if (!/^age1pq1[02-9ac-hj-np-z]+$/.test(text)) return false;
  try {
    new Encrypter().addRecipient(text);
    return true;
  } catch {
    return false;
  }
}

export const SCRYPT_WORK_FACTOR = 18;

/**
 * The identity as an age file encrypted with the passphrase (scrypt, 2^18 by default; tests use
 * less). This is `identity.age`.
 */
export async function lockIdentity(
  identity: string,
  passphrase: string,
  options: { workFactor?: number } = {},
): Promise<Uint8Array> {
  seedOfIdentity(identity);
  if (!passphrase) throw new SealError("passphrase", "Choose a passphrase.");
  const e = new Encrypter();
  e.setPassphrase(passphrase);
  e.setScryptWorkFactor(options.workFactor ?? SCRYPT_WORK_FACTOR);
  return e.encrypt(`${identity.trim()}\n`);
}

/** The identity in `identity.age`; throws a SealError("passphrase") if the passphrase is wrong. */
export async function unlockIdentity(file: Uint8Array, passphrase: string): Promise<string> {
  if (!looksLikeLockedIdentity(file)) {
    throw new SealError("damaged", "The stored key is damaged or isn't one.");
  }
  const d = new Decrypter();
  d.addPassphrase(passphrase);
  let text: string;
  try {
    text = await d.decrypt(file, "text");
  } catch (error) {
    const message = (error as Error).message;
    if (/no identity matched/.test(message))
      throw new SealError("passphrase", "That passphrase is wrong.");
    throw new SealError("damaged", "The stored key is damaged or isn't one.");
  }
  const identity = text.trim();
  seedOfIdentity(identity);
  return identity;
}

/** Whether bytes look like an age file with a passphrase (one scrypt stanza), without opening it. */
export function looksLikeLockedIdentity(file: Uint8Array): boolean {
  const start = new TextDecoder().decode(file.subarray(0, 64));
  return start.startsWith("age-encryption.org/v1\n-> scrypt ");
}

/** The key for keyed hashes (finding copies of encrypted photos): from the identity's seed. */
export function hashKeyOf(identity: string): Uint8Array {
  return derive(seedOfIdentity(identity), "allod hash v1");
}

/** HMAC-SHA-256 of bytes with the hash key, as lowercase hex. */
export function keyedHash(hashKey: Uint8Array, bytes: Uint8Array): string {
  return toHex(hmac(sha256, hashKey, bytes));
}

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export interface Strength {
  /** 0 (too weak) to 4 (strong). */
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  /** What would make it better, or why it's fine. */
  hint: string;
}

const COMMON =
  /^(password|passwort|passphrase|qwerty|qwertz|letmein|welcome|iloveyou|admin|allod|123456|abc123|monkey|dragon|sunshine|princess|football)/i;

/**
 * A rough guess at how hard a passphrase is to guess. Someone with `identity.age` can try
 * passphrases offline, so it counts; at least 10 characters are required.
 */
export function passphraseStrength(passphrase: string): Strength {
  const p = passphrase;
  if (p.length < 10) {
    return {
      score: 0,
      label: "Too short",
      hint: `At least 10 characters${p.length ? ` (${10 - p.length} more)` : ""}.`,
    };
  }
  let pool = 0;
  if (/[a-z]/.test(p)) pool += 26;
  if (/[A-Z]/.test(p)) pool += 26;
  if (/[0-9]/.test(p)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(p)) pool += 20;
  const distinct = new Set(p).size;
  // Repeats and runs count little; words separated by spaces count as words.
  const words = p
    .trim()
    .split(/[\s\-_.]+/)
    .filter((w) => w.length >= 3);
  let bits = Math.min(p.length, distinct * 2) * Math.log2(Math.max(pool, 10));
  if (words.length >= 4) bits = Math.max(bits, words.length * 11);
  if (COMMON.test(p.replace(/\s/g, ""))) bits = Math.min(bits, 30);
  if (/^(.)\1+$/.test(p) || /^(0123456789|1234567890|abcdefghij)/i.test(p)) bits = 10;
  if (bits < 40)
    return { score: 1, label: "Weak", hint: "Easy to guess. Longer is better: try a few words." };
  if (bits < 60)
    return {
      score: 2,
      label: "Fair",
      hint: "Could be longer: four or five unrelated words are good.",
    };
  if (bits < 80) return { score: 3, label: "Good", hint: "Hard to guess." };
  return { score: 4, label: "Strong", hint: "Very hard to guess." };
}
