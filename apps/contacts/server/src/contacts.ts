// Address books on disk: a folder per address book (its name in addressbook.toml), a vCard file
// per contact, as CardDAV servers keep them. Read and written with ical.js; what a phone wrote
// that the web doesn't show (photos, custom fields, groups) stays. See spec/contacts.md.

import { createHash, randomUUID } from "node:crypto";
import { CollectionError, type CollectionInfo, Collections, itemName } from "@allod/collections";
import ICAL from "ical.js";

export const ADDRESSBOOK_META = "addressbook.toml";

export interface Labelled {
  value: string;
  /** "home", "work", "cell"… as the vCard says, lower case. */
  type?: string;
}

export interface Contact {
  book: string;
  name: string;
  uid: string;
  fullName: string;
  given?: string;
  family?: string;
  org?: string;
  title?: string;
  emails: Labelled[];
  phones: Labelled[];
  addresses: Labelled[];
  birthday?: string;
  note?: string;
  /** A picture: a data: URL or an address, as the card has it. */
  photo?: string;
  etag: string;
}

export type ContactInput = Omit<Contact, "book" | "name" | "uid" | "etag" | "photo">;

const typeOf = (p: ICAL.Property): string | undefined => {
  const t = p.getParameter("type");
  const first = Array.isArray(t) ? t[0] : t;
  return typeof first === "string" ? first.toLowerCase() : undefined;
};

function labelled(card: ICAL.Component, prop: string): Labelled[] {
  return card.getAllProperties(prop).map((p) => {
    let value = p.getFirstValue();
    if (Array.isArray(value)) value = value.flat().filter(Boolean).join(", ");
    const type = typeOf(p);
    return { value: String(value ?? ""), ...(type ? { type } : {}) };
  });
}

/**
 * A contact's picture as a data: URL, if the card carries one (vCard 4 data: URIs, vCard 3
 * base64). A picture at a web address isn't shown: loading it would tell its host when the
 * card is looked at.
 */
function photoOf(card: ICAL.Component): string | undefined {
  const p = card.getFirstProperty("photo");
  if (!p) return undefined;
  const value = String(p.getFirstValue() ?? "");
  if (/^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(value)) return value;
  const encoding = String(p.getParameter("encoding") ?? "").toLowerCase();
  const type = String(p.getParameter("type") ?? "jpeg").toLowerCase();
  if ((encoding === "b" || encoding === "base64") && /^[A-Za-z0-9+/=\s]+$/.test(value)) {
    const mime = /png|gif|webp/.exec(type)?.[0] ?? "jpeg";
    return `data:image/${mime};base64,${value.replace(/\s+/g, "")}`;
  }
  return undefined;
}

function view(book: string, name: string, etag: string, card: ICAL.Component): Contact {
  const n = card.getFirstPropertyValue("n") as unknown;
  const parts = Array.isArray(n) ? (n as string[]) : [];
  const family = parts[0] || undefined;
  const given = parts[1] || undefined;
  const fn =
    String(card.getFirstPropertyValue("fn") ?? "") || [given, family].filter(Boolean).join(" ");
  const org = card.getFirstPropertyValue("org");
  const bday = card.getFirstPropertyValue("bday");
  const photo = photoOf(card);
  return {
    book,
    name,
    uid: String(card.getFirstPropertyValue("uid") ?? name),
    fullName: fn || labelled(card, "email")[0]?.value || "(no name)",
    ...(given ? { given } : {}),
    ...(family ? { family } : {}),
    ...(org ? { org: Array.isArray(org) ? org.filter(Boolean).join(", ") : String(org) } : {}),
    ...(card.getFirstPropertyValue("title")
      ? { title: String(card.getFirstPropertyValue("title")) }
      : {}),
    emails: labelled(card, "email"),
    phones: labelled(card, "tel"),
    addresses: labelled(card, "adr"),
    ...(bday ? { birthday: String(bday).slice(0, 10) } : {}),
    ...(card.getFirstPropertyValue("note")
      ? { note: String(card.getFirstPropertyValue("note")) }
      : {}),
    ...(photo ? { photo } : {}),
    etag,
  };
}

/** The vCards in a file (one or many), as components. */
function cardsOf(text: string): ICAL.Component[] {
  const parsed = ICAL.parse(text) as unknown;
  const list =
    Array.isArray(parsed) && typeof parsed[0] === "string" ? [parsed] : (parsed as unknown[]);
  return list.map((j) => new ICAL.Component(j as never));
}

/**
 * Where a library keeps its contacts as read, outside it (the server's config disk): each by
 * book and file, with the etag (size and time) of the file then.
 */
export interface CardStore {
  load(): Record<string, { etag: string; contact: Contact }>;
  save(all: Record<string, { etag: string; contact: Contact }>): void;
}

export class ContactsLibrary {
  readonly store: Collections;
  /** Contacts as read, by "book/file": a file as it was isn't read and parsed again. */
  private readonly cards = new Map<string, { etag: string; contact: Contact }>();
  private readonly cardStore: CardStore | undefined;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(root: string, options: { cards?: CardStore } = {}) {
    this.store = new Collections(root, {
      ext: ".vcf",
      meta: ADDRESSBOOK_META,
      defaultName: "Contacts",
    });
    this.cardStore = options.cards;
    try {
      for (const [key, known] of Object.entries(options.cards?.load() ?? {}))
        if (typeof known?.etag === "string" && known.contact) this.cards.set(key, known);
    } catch {}
  }

  get root(): string {
    return this.store.root;
  }

  books(): Promise<CollectionInfo[]> {
    return this.store.list();
  }

  /** Every contact of a book (or of all), by name. */
  async contacts(only?: string): Promise<Contact[]> {
    const out: Contact[] = [];
    const books = only ? [await this.store.info(only)] : await this.store.list();
    const seen = new Set<string>();
    let changed = false;
    for (const book of books) {
      for (const item of await this.store.items(book.id)) {
        const key = `${book.id}/${item.name}`;
        seen.add(key);
        const known = this.cards.get(key);
        if (known?.etag === item.etag) {
          out.push(known.contact);
          continue;
        }
        try {
          const { text, etag } = await this.store.item(book.id, item.name);
          const [card] = cardsOf(text);
          if (!card) continue;
          const contact = view(book.id, item.name, etag, card);
          this.cards.set(key, { etag, contact });
          changed = true;
          out.push(contact);
        } catch {}
      }
    }
    // Of all books: what is gone is forgotten (of one, the others' stay).
    if (!only)
      for (const key of [...this.cards.keys()])
        if (!seen.has(key)) {
          this.cards.delete(key);
          changed = true;
        }
    if (changed) this.saveCards();
    return out.sort((a, b) => a.fullName.localeCompare(b.fullName));
  }

  /** Writes the contacts as read out, a moment after the last change. */
  private saveCards(): void {
    if (!this.cardStore) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        this.cardStore?.save(Object.fromEntries(this.cards));
      } catch {}
    }, 200);
    this.saveTimer.unref?.();
  }

  async contact(book: string, name: string): Promise<Contact> {
    const item = await this.store.item(book, name);
    const [card] = cardsOf(item.text);
    if (!card) throw new CollectionError("not a contact", 415);
    return view(book, name, item.etag, card);
  }

  /** Makes or changes a contact; what the web doesn't show stays as it was. */
  async save(
    book: string,
    input: ContactInput,
    existing?: { name: string; etag: string },
  ): Promise<{ name: string; etag: string }> {
    let card: ICAL.Component;
    let name: string;
    if (existing) {
      const item = await this.store.item(book, existing.name);
      if (item.etag !== existing.etag)
        throw new CollectionError(
          "this contact was changed elsewhere meanwhile; open it again",
          412,
        );
      const [found] = cardsOf(item.text);
      if (!found) throw new CollectionError("not a contact", 415);
      card = found;
      name = existing.name;
    } else {
      card = new ICAL.Component("vcard");
      card.updatePropertyWithValue("version", "4.0");
      const uid = `urn:uuid:${randomUUID()}`;
      card.updatePropertyWithValue("uid", uid);
      name = itemName(uid.replace(/^urn:uuid:/, ""), ".vcf");
    }
    const one = (prop: string, value: string | undefined) => {
      card.removeAllProperties(prop);
      if (value?.trim()) card.addPropertyWithValue(prop, value.trim());
    };
    const fn =
      input.fullName.trim() || [input.given, input.family].filter(Boolean).join(" ") || "(no name)";
    one("fn", fn);
    card.removeAllProperties("n");
    const n = new ICAL.Property("n", card);
    n.setValue([input.family ?? "", input.given ?? "", "", "", ""] as never);
    card.addProperty(n);
    one("org", input.org);
    one("title", input.title);
    one("note", input.note);
    one("bday", input.birthday);
    const many = (prop: string, list: Labelled[]) => {
      card.removeAllProperties(prop);
      for (const l of list) {
        if (!l.value.trim()) continue;
        const p = new ICAL.Property(prop, card);
        if (prop === "adr") p.setValue(["", "", l.value.trim(), "", "", "", ""] as never);
        else p.setValue(l.value.trim());
        if (l.type) p.setParameter("type", l.type);
        card.addProperty(p);
      }
    };
    many("email", input.emails);
    many("tel", input.phones);
    many("adr", input.addresses);
    card.updatePropertyWithValue(
      "rev",
      `${ICAL.Time.now().toString().replace(/[-:]/g, "").slice(0, 15)}Z`,
    );
    const r = await this.store.put(book, name, card.toString(), {
      ...(existing ? { ifMatch: existing.etag } : { ifNoneMatch: true }),
    });
    return { name, etag: r.etag };
  }

  delete(book: string, name: string, etag?: string): Promise<void> {
    return this.store.delete(book, name, etag ? { ifMatch: etag } : {});
  }

  /**
   * A .vcf with one or many contacts (Google's export) into a book: a file per contact. Google's
   * cards have no UID: one is made from what the card says, so importing the same export again
   * finds them, and a card the same as one already there isn't added again.
   */
  async importVcf(book: string, text: string): Promise<{ added: number; updated: number }> {
    let added = 0;
    let updated = 0;
    let there: Set<string> | undefined;
    for (const card of cardsOf(text)) {
      let uid = String(card.getFirstPropertyValue("uid") ?? "");
      if (!uid) {
        const key = contentKey(card);
        if (!there) {
          there = new Set();
          for (const item of await this.store.items(book)) {
            const [old] = cardsOf((await this.store.item(book, item.name)).text);
            if (old) there.add(contentKey(old));
          }
        }
        if (there.has(key)) {
          updated++;
          continue;
        }
        there.add(key);
        uid = `urn:uuid:${key.slice(0, 8)}-${key.slice(8, 12)}-${key.slice(12, 16)}-${key.slice(16, 20)}-${key.slice(20, 32)}`;
        card.updatePropertyWithValue("uid", uid);
      }
      const r = await this.store.put(
        book,
        itemName(uid.replace(/^urn:uuid:/, ""), ".vcf"),
        card.toString(),
      );
      if (r.created) added++;
      else updated++;
    }
    return { added, updated };
  }
}

/** What a card says, apart from its UID and when it was written: the same for the same card. */
function contentKey(card: ICAL.Component): string {
  const lines = card
    .getAllProperties()
    .filter((p) => !["uid", "rev", "prodid"].includes(p.name))
    .map((p) => p.toICALString())
    .sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}
