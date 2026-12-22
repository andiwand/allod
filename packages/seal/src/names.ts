// Names and details of encrypted entries: a random id on disk, the real name in the folder's
// `.allod-names.jsonl`, sealed with an entry key (XChaCha20-Poly1305). Entry keys are 32 random
// bytes, each in a small age file for the place's recipients. See "Encrypted files" in
// spec/encryption.md.

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { base64 } from "@scure/base";
import { SealError } from "./errors.ts";
import { decryptBytes, encryptBytes } from "./files.ts";

export const NAMES_FILE = ".allod-names.jsonl";
export const KEYS_DIR = ".allod-keys";
export const RECIPIENTS_FILE = "recipients.txt";
export const RULE_FILE = ".allod-encrypt";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const utf8 = new TextEncoder();

/** A new random id: 26 lowercase base32 characters (130 bits). */
export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(26));
  let out = "";
  for (const b of bytes) out += BASE32[b & 31];
  return out;
}

/** Whether a text is an id as `newId` makes them. */
export function isId(text: string): boolean {
  return /^[a-z2-7]{26}$/.test(text);
}

export interface EntryKey {
  /** The key's id (`k` in names lines; its file is `.allod-keys/<k>.age`). */
  k: string;
  /** The 32 secret bytes. */
  key: Uint8Array;
  /** The key as an age file for the recipients: what is written to `<k>.age`. */
  file: Uint8Array;
}

/** A new entry key, encrypted for the recipients. */
export async function newEntryKey(recipients: readonly string[]): Promise<EntryKey> {
  const key = crypto.getRandomValues(new Uint8Array(32));
  return { k: newId(), key, file: await encryptBytes(recipients, key) };
}

/** The 32 bytes of an entry key file (`<k>.age`), with the identity. */
export async function openEntryKey(identity: string, file: Uint8Array): Promise<Uint8Array> {
  const key = await decryptBytes(identity, file);
  if (key.length !== 32) throw new SealError("damaged", "An entry key is damaged.");
  return key;
}

/** What a names line holds, sealed. */
export interface NameDetails {
  name: string;
  /** A media type, like "image/jpeg"; "" for a folder. */
  type: string;
  /** The plain size in bytes (0 for a folder). */
  size: number;
  /** ISO time of the last change. */
  modified: string;
  /** Labels the user gave it (Files), if any. */
  labels?: string[];
}

/** One line of `.allod-names.jsonl`. */
export interface NameLine {
  id: string;
  /** The entry key's id. */
  k: string;
  /** base64(nonce ‖ ciphertext) of the details. */
  n: string;
  dir: boolean;
}

const aad = (id: string) => utf8.encode(`allod name v1 ${id}`);

/** Seals an entry's details with an entry key: a names line ready to append. */
export function sealName(
  entry: { k: string; key: Uint8Array },
  id: string,
  details: NameDetails,
  dir = false,
): NameLine {
  if (!isId(id)) throw new SealError("id", "not an id");
  const nonce = crypto.getRandomValues(new Uint8Array(24));
  const plain = utf8.encode(
    JSON.stringify({
      name: details.name,
      type: details.type,
      size: details.size,
      modified: details.modified,
      ...(details.labels?.length ? { labels: details.labels } : {}),
    }),
  );
  const sealed = xchacha20poly1305(entry.key, nonce, aad(id)).encrypt(plain);
  const both = new Uint8Array(nonce.length + sealed.length);
  both.set(nonce);
  both.set(sealed, nonce.length);
  return { id, k: entry.k, n: base64.encode(both), dir };
}

/** Opens a names line with its entry key; throws SealError("damaged") if it doesn't open. */
export function openName(key: Uint8Array, line: Pick<NameLine, "id" | "n">): NameDetails {
  try {
    const both = base64.decode(line.n);
    const plain = xchacha20poly1305(key, both.subarray(0, 24), aad(line.id)).decrypt(
      both.subarray(24),
    );
    const d = JSON.parse(new TextDecoder().decode(plain)) as Partial<NameDetails>;
    const labels = Array.isArray(d.labels) ? d.labels.filter((l) => typeof l === "string") : [];
    return {
      name: String(d.name ?? ""),
      type: String(d.type ?? ""),
      size: Number(d.size ?? 0),
      modified: String(d.modified ?? ""),
      ...(labels.length ? { labels } : {}),
    };
  } catch {
    throw new SealError("damaged", "An encrypted name doesn't open: it is damaged.");
  }
}

/** One names line as JSON text (without the newline). */
export function formatNameLine(line: NameLine): string {
  return JSON.stringify({ id: line.id, k: line.k, n: line.n, dir: line.dir });
}

/**
 * The lines of a `.allod-names.jsonl`, by id; a later line for an id replaces an earlier one.
 * Broken lines (a cut-off last line after a crash) are skipped.
 */
export function parseNames(text: string): Map<string, NameLine> {
  const out = new Map<string, NameLine>();
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let v: Partial<NameLine>;
    try {
      v = JSON.parse(raw) as Partial<NameLine>;
    } catch {
      continue;
    }
    if (typeof v.id !== "string" || !isId(v.id) || typeof v.k !== "string" || !isId(v.k)) continue;
    if (typeof v.n !== "string") continue;
    out.set(v.id, { id: v.id, k: v.k, n: v.n, dir: v.dir === true });
  }
  return out;
}
