// Names for phone numbers, from the contacts: chats from a backup know people only by their
// number ("+436641234567"); the contacts know who that is. A contact's number may be written
// any way ("0664 123 45 67", "+43 (664) 1234567", "0043…"): one with its country code
// matches exactly, one without (a leading 0, as dialled at home) matches the end of a number
// whose country code (1 to 3 digits) is left over. A number two contacts of different names
// have is left alone.

import type { Contact } from "./contacts.ts";

/** A number as it is written in chats: "+" and 6 to 15 digits. */
export const PHONE = /\+\d{6,15}/g;

interface Entry {
  /** "+4366412…" when the country code is known, else undefined. */
  full?: string;
  /** The number without its trunk 0, when written as dialled at home: "66412…". */
  national?: string;
  name: string;
}

function entryOf(value: string, name: string): Entry | undefined {
  let d = value.replace(/[^\d+]/g, "");
  if (d.startsWith("00")) d = `+${d.slice(2)}`;
  if (d.startsWith("+")) return /^\+\d{6,15}$/.test(d) ? { full: d, name } : undefined;
  if (/^0[1-9]\d{4,13}$/.test(d)) return { national: d.slice(1), name };
  // Digits only, long enough to carry a country code ("436641234567").
  if (/^[1-9]\d{9,14}$/.test(d)) return { full: `+${d}`, name };
  return undefined;
}

/** Looks numbers up in these contacts. */
export class PhoneBook {
  private full = new Map<string, Set<string>>();
  private national: Entry[] = [];
  private cache = new Map<string, string | undefined>();

  constructor(contacts: Contact[]) {
    for (const c of contacts) {
      const name = c.fullName.trim();
      if (!name) continue;
      for (const p of c.phones) {
        const e = entryOf(p.value, name);
        if (e?.full) {
          const names = this.full.get(e.full) ?? new Set();
          names.add(name);
          this.full.set(e.full, names);
        } else if (e) this.national.push(e);
      }
    }
  }

  get size(): number {
    return this.full.size + this.national.length;
  }

  /** The name for a number ("+436641234567"), if exactly one is known. */
  name(number: string): string | undefined {
    if (this.cache.has(number)) return this.cache.get(number);
    const names = new Set(this.full.get(number));
    for (const e of this.national) {
      const rest = number.length - 1 - (e.national?.length ?? 0);
      if (rest >= 1 && rest <= 3 && number.endsWith(e.national as string)) names.add(e.name);
    }
    const found = names.size === 1 ? [...names][0] : undefined;
    this.cache.set(number, found);
    return found;
  }

  /** Names for the numbers in these texts: { "+436641234567": "Anna Berg" }. */
  names(texts: Iterable<string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const text of texts) {
      for (const [n] of text.matchAll(PHONE)) {
        if (n in out) continue;
        const name = this.name(n);
        if (name) out[n] = name;
      }
    }
    return out;
  }
}
