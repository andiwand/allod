// Parses WhatsApp's chat export ("Export chat"): the text file from iPhone or Android, in any
// language. Line shapes:
//
//   iPhone:  [01.05.24, 14:30:12] Anna: Hello            (system lines start with U+200E)
//            [01.05.24, 14:30:15] Anna: ‎<attached: 00000012-PHOTO-2024-05-01-14-30-15.jpg>
//   Android: 01/05/2024, 14:30 - Anna: Hello
//            1/5/24, 2:30 PM - Anna: IMG-20240501-WA0003.jpg (file attached)
//            01.05.24, 14:30 - Anna: <Medien ausgeschlossen>
//            01.05.24, 14:30 - Anna added Ben                 (system: no "name: ")
//
// Day and month order depends on the phone's locale; it is read from the dates themselves.

import { createHash } from "node:crypto";

export type DateOrder = "dmy" | "mdy" | "ymd";

export interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export interface ParsedMessage {
  /** Stable id (see spec/messages.md). */
  id: string;
  time: WallTime;
  sender?: string;
  system: boolean;
  text: string;
  /** File names of attached media (the export may lack some: then they are missing). */
  attachments: string[];
  /** The export left media out ("<Media omitted>", "image omitted"). */
  omitted: boolean;
}

export interface ParseResult {
  messages: ParsedMessage[];
  dateOrder: DateOrder;
  /** True when the dates fit day/month and month/day alike, so the order was assumed. */
  dateOrderGuessed: boolean;
  senders: string[];
}

const DATE = String.raw`(\d{1,4})[./-](\d{1,2})[./-](\d{1,4})`;
const TIME = String.raw`(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?(?:\s*([AaPp])\.?\s?[Mm]\.?)?`;
const IOS_LINE = new RegExp(String.raw`^\[${DATE},?\s+${TIME}\]\s?(.*)$`);
const ANDROID_LINE = new RegExp(String.raw`^${DATE},?\s+${TIME}\s+[-–]\s(.*)$`);
const SENDER = /^([^:\n]{1,80}?):\s([\s\S]*)$/;

const LRM = "‎";
// Direction marks and isolates WhatsApp puts around names, numbers and system lines.
const MARKS = /[‎‏‪-‮⁦-⁩﻿]/g;

/** "image omitted", "Bild weggelassen", "<Media omitted>", "<Medien ausgeschlossen>", … */
const OMITTED = [
  /^<[^<>]+>$/,
  /^(image|video|audio|sticker|gif|document|contact card|photo)\s+omitted$/i,
  /^(bild|video|audio|sticker|gif|dokument|kontaktkarte)\s+weggelassen$/i,
  /^(image|vidéo|audio|autocollant|gif|document)\s+absente?$/i,
  /^(imagen|video|audio|sticker|gif|documento)\s+omitid[oa]$/i,
];

interface RawLine {
  date: [string, string, string];
  hour: number;
  minute: number;
  second: number;
  ampm?: string;
  rest: string;
  /** The text after "name: " started with U+200E: iPhone marks system lines and media so. */
  marked: boolean;
  lines: string[];
}

function normalize(text: string): string[] {
  return text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").replace(/[  ]/g, " ").split("\n");
}

/** Reads the lines of an export into raw entries, joining the lines of multi-line messages. */
function splitEntries(text: string): RawLine[] {
  const entries: RawLine[] = [];
  for (const original of normalize(text)) {
    const line = original.replace(/^[‎‏]+/, "");
    const m = IOS_LINE.exec(line) ?? ANDROID_LINE.exec(line);
    if (!m) {
      const last = entries.at(-1);
      if (last) last.lines.push(original.replace(MARKS, ""));
      continue;
    }
    const [, d1, d2, d3, h, min, s, ampm, rest = ""] = m;
    const sender = SENDER.exec(rest);
    const entry: RawLine = {
      date: [d1 ?? "", d2 ?? "", d3 ?? ""],
      hour: Number(h),
      minute: Number(min),
      second: s ? Number(s) : 0,
      rest,
      marked: sender?.[2]?.startsWith(LRM) ?? rest.startsWith(LRM),
      lines: [],
    };
    if (ampm) entry.ampm = ampm.toLowerCase();
    entries.push(entry);
  }
  return entries;
}

/** Works out day/month order from all dates of a chat. */
export function detectDateOrder(dates: [string, string, string][]): {
  order: DateOrder;
  guessed: boolean;
} {
  if (dates.some(([a]) => a.length === 4)) return { order: "ymd", guessed: false };
  let firstOver12 = false;
  let secondOver12 = false;
  for (const [a, b] of dates) {
    if (Number(a) > 12) firstOver12 = true;
    if (Number(b) > 12) secondOver12 = true;
  }
  if (firstOver12 && !secondOver12) return { order: "dmy", guessed: false };
  if (secondOver12 && !firstOver12) return { order: "mdy", guessed: false };
  return { order: "dmy", guessed: true };
}

function toWallTime(entry: RawLine, order: DateOrder): WallTime {
  const [a, b, c] = entry.date.map(Number) as [number, number, number];
  let [year, month, day] = order === "ymd" ? [a, b, c] : order === "dmy" ? [c, b, a] : [c, a, b];
  if (year < 100) year += 2000;
  let hour = entry.hour;
  if (entry.ampm === "p" && hour < 12) hour += 12;
  if (entry.ampm === "a" && hour === 12) hour = 0;
  return { year, month, day, hour, minute: entry.minute, second: entry.second };
}

function wallKey(t: WallTime): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(t.year, 4)}-${p(t.month)}-${p(t.day)}T${p(t.hour)}:${p(t.minute)}:${p(t.second)}`;
}

/**
 * Finds media in a message: a line that names a file the export contains, as iPhone
 * ("<attached: NAME>") and Android ("NAME (file attached)") write it in any language.
 */
function extractAttachments(
  text: string,
  mediaNames: Set<string>,
): { text: string; attachments: string[]; omitted: boolean } {
  const attachments: string[] = [];
  let omitted = false;
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    const name = findMediaName(trimmed, mediaNames);
    if (name) {
      attachments.push(name);
      continue;
    }
    if (OMITTED.some((p) => p.test(trimmed))) {
      omitted = true;
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join("\n").trim(), attachments, omitted };
}

/** Names WhatsApp gives media: IMG-20240501-WA0003.jpg (Android), 00000012-PHOTO-….jpg (iPhone). */
const WHATSAPP_MEDIA_NAME =
  /^(?:(?:IMG|VID|AUD|PTT|STK|DOC)-\d{8}-WA\d+(?:\.\w{1,5})?|\d{8}-(?:PHOTO|VIDEO|AUDIO|STICKER|GIF|DOCUMENT|CONTACT)-[\d-]+\.\w{1,5})$/i;

function findMediaName(line: string, mediaNames: Set<string>): string | undefined {
  if (mediaNames.has(line)) return line;
  const known = (name: string | undefined) =>
    name && (mediaNames.has(name) || WHATSAPP_MEDIA_NAME.test(name)) ? name : undefined;
  // <attached: NAME>, <Anhang: NAME>, <pièce jointe : NAME>
  const angle = /^<[^<>:]*:\s*([^<>]+)>$/.exec(line);
  const fromAngle = known(angle?.[1]?.trim());
  if (fromAngle) return fromAngle;
  // NAME (file attached), NAME (Datei angehängt), NAME (archivo adjunto)
  const paren = /^(\S(?:.*\S)?)\s+\([^()]+\)$/.exec(line);
  return known(paren?.[1]);
}

export interface ParseOptions {
  /** Names of the media files in the export, to recognise attachments. */
  mediaNames?: Iterable<string>;
  dateOrder?: DateOrder;
}

export function parseChat(text: string, options: ParseOptions = {}): ParseResult {
  const entries = splitEntries(text);
  const detected = options.dateOrder
    ? { order: options.dateOrder, guessed: false }
    : detectDateOrder(entries.map((e) => e.date));
  const mediaNames = new Set(options.mediaNames ?? []);

  const messages: ParsedMessage[] = [];
  const seen = new Map<string, number>();
  const senders = new Set<string>();

  for (const entry of entries) {
    const time = toWallTime(entry, detected.order);
    const match = SENDER.exec(entry.rest);
    let sender = match?.[1]?.replace(MARKS, "").trim();
    let body = (match ? (match[2] ?? "") : entry.rest).replace(MARKS, "");
    if (entry.lines.length > 0) body = `${body}\n${entry.lines.join("\n")}`;

    const { text: rest, attachments, omitted } = extractAttachments(body, mediaNames);
    // iPhone marks system lines with U+200E; Android writes them without "name: ".
    // A "sender" of many words is a system line that happens to contain ": ".
    let system = !match || (entry.marked && attachments.length === 0 && !omitted);
    if (sender && sender.split(/\s+/).length > 5) system = true;
    if (system && match && !entry.marked) {
      body = entry.rest.replace(MARKS, "");
    }
    if (system) sender = undefined;
    const finalText = system ? (match && entry.marked ? rest : body.trim()) : rest;
    if (sender) senders.add(sender);

    const key = [wallKey(time), sender ?? "", finalText, attachments.join("|"), omitted].join(
      "\u0000",
    );
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    const id = createHash("sha256").update(`${key}\u0000${occurrence}`).digest("hex").slice(0, 16);

    const message: ParsedMessage = { id, time, system, text: finalText, attachments, omitted };
    if (sender) message.sender = sender;
    messages.push(message);
  }
  return {
    messages,
    dateOrder: detected.order,
    dateOrderGuessed: detected.guessed,
    senders: [...senders],
  };
}

/** The chat's name from the export's file name, in the languages WhatsApp uses. */
export function chatTitleFromName(fileName: string): string | undefined {
  const base = fileName.replace(/\.(zip|txt)$/i, "").trim();
  if (base === "_chat" || base === "") return undefined;
  const m =
    /^(?:WhatsApp[- ]?Chat|Chat de WhatsApp|Discussion WhatsApp|Conversa do WhatsApp|WhatsApp-chat|Chat WhatsApp)\s*(?:-|with|mit|avec|con|com|met|z|med|ile)?\s+(.+)$/i.exec(
      base,
    );
  return (m?.[1] ?? base).trim() || undefined;
}
