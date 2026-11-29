// Recovery words: 24 words of the BIP-39 English list (256 bits and an 8-bit checksum). The
// identity is derived from their entropy (see keys.ts), so the words alone bring the key back.

import { entropyToMnemonic, mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { SealError } from "./errors.ts";

export const WORD_COUNT = 24;

/** The 2048 words the recovery words come from. */
export const WORDS: readonly string[] = wordlist;

/** 24 new random recovery words. */
export function newRecoveryWords(): string[] {
  return entropyToMnemonic(crypto.getRandomValues(new Uint8Array(32)), wordlist).split(" ");
}

/** The words as typed: any spacing, case, numbering ("1. apple"), commas. */
export function splitWords(input: string | readonly string[]): string[] {
  const text = typeof input === "string" ? input : input.join(" ");
  return text
    .toLowerCase()
    .replace(/[0-9]+[.):]?/g, " ")
    .split(/[\s,;]+/)
    .filter(Boolean);
}

/**
 * Each word of the list is known by its first four letters; a typed word is taken if it is a
 * whole word, or the first four (or more) letters of exactly one.
 */
function complete(word: string): string | undefined {
  if (wordlist.includes(word)) return word;
  if (word.length < 4) return undefined;
  const found = wordlist.filter((w) => w.startsWith(word));
  return found.length === 1 ? found[0] : undefined;
}

/**
 * Checks recovery words and returns their 32 bytes of entropy; throws a SealError that says
 * what is wrong (how many words, which one isn't on the list, or that they don't fit together).
 */
export function wordsToEntropy(input: string | readonly string[]): Uint8Array {
  const words = splitWords(input);
  if (words.length !== WORD_COUNT) {
    throw new SealError(
      "words",
      words.length === 0
        ? "Enter your 24 recovery words."
        : `There should be 24 words; these are ${words.length}.`,
    );
  }
  const full: string[] = [];
  for (const [i, word] of words.entries()) {
    const known = complete(word);
    if (!known) {
      throw new SealError(
        "words",
        `Word ${i + 1}, “${word}”, isn't one of the recovery words. Check its spelling.`,
      );
    }
    full.push(known);
  }
  try {
    return mnemonicToEntropy(full.join(" "), wordlist);
  } catch {
    throw new SealError(
      "words",
      "These words don't fit together: one is probably wrong, or two are swapped.",
    );
  }
}

/** Whether the words are a valid set of recovery words (no exception). */
export function checkWords(input: string | readonly string[]): string | undefined {
  try {
    wordsToEntropy(input);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}
