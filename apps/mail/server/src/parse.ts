// Reading a message: its headers quickly (for dedupe), and in full with postal-mime (for the
// index and the reader). Bad mail must never stop an import: what can't be read is reported.

import { createHash } from "node:crypto";
import PostalMime, { type Address, type Email } from "postal-mime";

export interface Person {
  name: string;
  address: string;
}

export interface AttachmentInfo {
  /** Its place among the message's attachments, as postal-mime finds them. */
  part: number;
  name: string;
  type: string;
  size: number;
  /** Shown in the text (an image the HTML refers to by cid:), not a file of its own. */
  inline: boolean;
  contentId?: string;
}

export interface Parsed {
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  from?: Person;
  to: Person[];
  cc: Person[];
  subject: string;
  /** The Date header, as milliseconds; undefined if it has none or it can't be read. */
  dateMs?: number;
  text: string;
  html?: string;
  attachments: AttachmentInfo[];
  /** The text of attached text files (notes, CSV), for search; at most 100 KB each. */
  attachmentText: string;
}

const MAX_PARTS = 500;

/** The raw header section: up to the first empty line (or 256 KB). */
function headerBlock(bytes: Uint8Array): string {
  const limit = Math.min(bytes.length, 256 * 1024);
  for (let i = 0; i < limit - 1; i++) {
    if (bytes[i] === 10 && (bytes[i + 1] === 10 || (bytes[i + 1] === 13 && bytes[i + 2] === 10)))
      return Buffer.from(bytes.subarray(0, i)).toString("latin1");
  }
  return Buffer.from(bytes.subarray(0, limit)).toString("latin1");
}

/** Headers by lower-case name (first occurrence), unfolded; without decoding. */
export function rawHeaders(bytes: Uint8Array): Map<string, string> {
  const map = new Map<string, string>();
  const unfolded = headerBlock(bytes).replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    if (!/^[\x21-\x39\x3b-\x7e]+$/.test(key)) continue;
    if (!map.has(key)) map.set(key, line.slice(colon + 1).trim());
  }
  return map;
}

/** True if the bytes start like a mail: a header line. */
export function looksLikeMail(bytes: Uint8Array): boolean {
  const start = Buffer.from(bytes.subarray(0, 1000)).toString("latin1");
  return /^[\x21-\x39\x3b-\x7e]+:/.test(start) && rawHeaders(bytes).size >= 2;
}

/** "<abc@x>" → "abc@x". */
export function cleanId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const m = /<([^<>\s]+)>/.exec(value);
  const id = (m ? m[1] : value.trim().split(/\s+/)[0]) ?? "";
  return id ? id : undefined;
}

export function idList(value: string | undefined): string[] {
  if (!value) return [];
  const ids = [...value.matchAll(/<([^<>\s]+)>/g)].map((m) => m[1] as string);
  return ids.length > 0 ? ids : value.split(/\s+/).filter((s) => s.includes("@"));
}

/**
 * What makes a message the same message wherever it comes from (an IMAP server, a Takeout
 * mbox, another copy in another folder): its Message-ID with its Date, else its Date, From and
 * Subject with the bytes of its body. Headers servers add on the way (Gmail's labels) don't
 * change it.
 */
export function fingerprint(bytes: Uint8Array): string {
  const h = rawHeaders(bytes);
  const hash = createHash("sha256");
  const id = cleanId(h.get("message-id"));
  const date = (h.get("date") ?? "").replace(/\s+/g, " ");
  if (id) hash.update(`mid\0${id}\0${date}`);
  else {
    hash.update(`raw\0${date}\0${h.get("from") ?? ""}\0${h.get("subject") ?? ""}\0`);
    hash.update(bodyOf(bytes));
  }
  return hash.digest("hex").slice(0, 32);
}

function bodyOf(bytes: Uint8Array): Uint8Array {
  for (let i = 0; i < bytes.length - 1; i++) {
    if (bytes[i] !== 10) continue;
    if (bytes[i + 1] === 10) return bytes.subarray(i + 2);
    if (bytes[i + 1] === 13 && bytes[i + 2] === 10) return bytes.subarray(i + 3);
  }
  return new Uint8Array(0);
}

function people(list: Address[] | Address | undefined): Person[] {
  if (!list) return [];
  const out: Person[] = [];
  for (const a of Array.isArray(list) ? list : [list]) {
    if (a.group) for (const m of a.group) out.push({ name: m.name ?? "", address: m.address });
    else if (a.address !== undefined) out.push({ name: a.name ?? "", address: a.address });
  }
  return out;
}

/** The whole message, read with postal-mime; never throws for bad mail. */
export async function parseMessage(bytes: Uint8Array): Promise<Email> {
  try {
    return await PostalMime.parse(bytes, { maxPartCount: MAX_PARTS });
  } catch {
    // Too many parts, or too deep: the headers alone still tell who and when.
    const h = rawHeaders(bytes);
    return {
      headers: [],
      headerLines: [],
      attachments: [],
      ...(h.has("subject") ? { subject: h.get("subject") as string } : {}),
      ...(h.has("message-id") ? { messageId: h.get("message-id") as string } : {}),
      ...(h.has("date") ? { date: h.get("date") as string } : {}),
      text: "",
    };
  }
}

export function attachmentsOf(email: Email): AttachmentInfo[] {
  const html = email.html ?? "";
  return email.attachments.map((a, part) => {
    const size =
      typeof a.content === "string"
        ? Buffer.byteLength(a.content, a.encoding === "base64" ? "base64" : "utf8")
        : a.content.byteLength;
    const cid = a.contentId ? cleanId(a.contentId) : undefined;
    const inline = !!cid && html.includes(`cid:${cid}`);
    const info: AttachmentInfo = {
      part,
      name: a.filename || defaultName(a.mimeType, part),
      type: a.mimeType || "application/octet-stream",
      size,
      inline,
    };
    if (cid) info.contentId = cid;
    return info;
  });
}

function defaultName(type: string, part: number): string {
  if (type === "message/rfc822") return `message-${part + 1}.eml`;
  if (type === "text/calendar") return `invite-${part + 1}.ics`;
  const ext = /\/([a-z0-9]+)$/i.exec(type)?.[1] ?? "bin";
  return `attachment-${part + 1}.${ext}`;
}

/** The bytes of one attachment. */
export function attachmentBytes(email: Email, part: number): Uint8Array | undefined {
  const a = email.attachments[part];
  if (!a) return undefined;
  if (typeof a.content === "string")
    return Buffer.from(a.content, a.encoding === "base64" ? "base64" : "utf8");
  return a.content instanceof Uint8Array ? a.content : new Uint8Array(a.content);
}

export async function parse(bytes: Uint8Array): Promise<Parsed> {
  return fromEmail(await parseMessage(bytes));
}

/** What the index and the reader need of a parsed message. */
export function fromEmail(email: Email): Parsed {
  const parsed: Parsed = {
    references: idList(email.references),
    to: people(email.to),
    cc: people(email.cc),
    subject: (email.subject ?? "").trim(),
    text: (email.text?.trim() ? email.text : htmlToText(email.html ?? "")).slice(0, 200_000),
    attachments: attachmentsOf(email),
    attachmentText: email.attachments
      .map((a, part) => {
        if (!/^text\/(plain|csv|markdown|calendar|x-vcard|vcard)$/i.test(a.mimeType)) return "";
        const bytes = attachmentBytes(email, part);
        return bytes ? Buffer.from(bytes.subarray(0, 100_000)).toString("utf8") : "";
      })
      .filter(Boolean)
      .join("\n"),
  };
  const id = cleanId(email.messageId);
  if (id) parsed.messageId = id;
  const reply = cleanId(email.inReplyTo);
  if (reply) parsed.inReplyTo = reply;
  const from = people(email.from)[0];
  if (from) parsed.from = from;
  const date = email.date ? Date.parse(email.date) : Number.NaN;
  if (Number.isFinite(date)) parsed.dateMs = date;
  if (email.html) parsed.html = email.html;
  return parsed;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  shy: "",
  zwnj: "",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  laquo: "«",
  raquo: "»",
  copy: "©",
  reg: "®",
  euro: "€",
  auml: "ä",
  ouml: "ö",
  uuml: "ü",
  Auml: "Ä",
  Ouml: "Ö",
  Uuml: "Ü",
  szlig: "ß",
  eacute: "é",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code: string) => {
    if (code[0] === "#") {
      const n =
        code[1] === "x" || code[1] === "X"
          ? Number.parseInt(code.slice(2), 16)
          : Number(code.slice(1));
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
    }
    return ENTITIES[code] ?? all;
  });
}

/** The text of an HTML mail, for search and snippets: tags out, blocks as lines. */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(head|style|script|title)[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|tr|li|h[1-6]|blockquote|table)\s*>/gi, "\n")
      .replace(/<\/?(td|th|img|hr)\b[^>]*>/gi, " ")
      // Inline tags (<b>, <a>, <span>) join their text without a space.
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A line or two to show in a list: the text without quotes and signatures. */
export function snippetOf(text: string): string {
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const l = line.trim();
    if (l === "-- " || l === "--") break;
    if (l.startsWith(">")) continue;
    if (/^(on .+ wrote:|am .+ schrieb .+:)$/i.test(l)) break;
    if (l) lines.push(l);
    if (lines.join(" ").length > 240) break;
  }
  return lines.join(" ").slice(0, 240);
}
