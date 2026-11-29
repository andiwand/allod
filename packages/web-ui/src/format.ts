// Formatting for people: sizes, dates, counts. Uses the browser's language.

const lang = typeof navigator === "undefined" ? "en" : navigator.language || "en";

export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "–";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function count(n: number): string {
  return n.toLocaleString(lang);
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}

/** The wall-clock date of an ISO time with offset, as the photo's own local time. */
function wall(iso: string): Date {
  // "2024-05-01T14:30:12+02:00" → show 14:30 on 1 May, whatever the viewer's zone.
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(iso);
  if (!m) return new Date(iso);
  const n = (i: number) => Number(m[i] ?? 0);
  return new Date(Date.UTC(n(1), n(2) - 1, n(3), n(4), n(5), n(6)));
}

const fmt = (opts: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(lang, { ...opts, timeZone: "UTC" });
const dayLong = fmt({ weekday: "long", day: "numeric", month: "long", year: "numeric" });
const dayShort = fmt({ day: "numeric", month: "short", year: "numeric" });
const monthYear = fmt({ month: "long", year: "numeric" });
const time = fmt({ hour: "2-digit", minute: "2-digit" });
const dateTime = fmt({
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

export const formatDay = (iso: string) => dayLong.format(wall(iso));
export const formatShortDay = (iso: string) => dayShort.format(wall(iso));
export const formatMonth = (iso: string) => monthYear.format(wall(iso));
export const formatTime = (iso: string) => time.format(wall(iso));
export const formatDateTime = (iso: string) => dateTime.format(wall(iso));

/** "YYYY-MM-DD" of an ISO time in its own zone, for grouping by day. */
export const dayKey = (iso: string) => iso.slice(0, 10);

/** "14:30", "Yesterday", "Monday", "3 May", "3 May 2021": how chat lists show the last message. */
export function formatWhen(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const days = Math.floor((startOfDay(now) - startOfDay(d)) / 86_400_000);
  if (days <= 0)
    return new Intl.DateTimeFormat(lang, { hour: "2-digit", minute: "2-digit" }).format(d);
  if (days === 1) return new Intl.RelativeTimeFormat(lang, { numeric: "auto" }).format(-1, "day");
  if (days < 7) return new Intl.DateTimeFormat(lang, { weekday: "long" }).format(d);
  if (d.getFullYear() === now.getFullYear()) {
    return new Intl.DateTimeFormat(lang, { day: "numeric", month: "short" }).format(d);
  }
  return new Intl.DateTimeFormat(lang, { day: "numeric", month: "short", year: "numeric" }).format(
    d,
  );
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** A stable colour for a name, from the brand's earth palette. */
const PALETTE = [
  "#c4532f",
  "#d3901f",
  "#3f6f9a",
  "#4e8a6e",
  "#7f8a2a",
  "#5a5f9e",
  "#8b4f74",
  "#2f8a8a",
  "#a0663c",
  "#6d7f8f",
];
export function colorFor(text: string): string {
  let h = 0;
  for (const ch of text) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return PALETTE[h % PALETTE.length] as string;
}

export function initials(name: string): string {
  const words = name
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return (words[0] as string).slice(0, 2).toUpperCase();
  return `${(words[0] as string)[0]}${(words.at(-1) as string)[0]}`.toUpperCase();
}
