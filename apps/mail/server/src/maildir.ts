// Maildir, as mutt, Dovecot, mbsync and others read it: one file per message, in cur/ (or new/,
// where a mail program delivers), written to tmp/ first. A file's name carries its flags after
// ":2,". See spec/mail.md.

import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, rename, stat, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";

export const MAILDIR_PARTS = ["cur", "new", "tmp"] as const;

/** Maildir's flag letters, in the order they are written (ASCII). */
export type Flag = "D" | "F" | "P" | "R" | "S" | "T";
const FLAG_ORDER: Flag[] = ["D", "F", "P", "R", "S", "T"];

/** IMAP's system flags and their Maildir letters. */
export const IMAP_FLAGS: Record<string, Flag> = {
  "\\Draft": "D",
  "\\Flagged": "F",
  "\\Answered": "R",
  "\\Seen": "S",
  "\\Deleted": "T",
};

export function flagsFromImap(flags: Iterable<string>): string {
  const letters = new Set<Flag>();
  for (const f of flags) {
    const letter = IMAP_FLAGS[f];
    if (letter) letters.add(letter);
  }
  return sortFlags([...letters].join(""));
}

/** Only known letters, once each, in order. */
export function sortFlags(flags: string): string {
  return FLAG_ORDER.filter((f) => flags.includes(f)).join("");
}

/** The parts of a message file's name: its unique part, and its flags. */
export function parseName(name: string): { unique: string; flags: string } {
  // ":2," is the standard; "!2," and ";2," are used where ":" can't be in names (Windows).
  const m = /^(.*?)[:!;]2,([A-Za-z]*)$/.exec(name);
  if (!m) return { unique: name, flags: "" };
  return { unique: m[1] as string, flags: sortFlags(m[2] as string) };
}

export function fileName(unique: string, flags: string): string {
  return `${unique}:2,${sortFlags(flags)}`;
}

let counter = 0;

/**
 * A unique part as Maildir asks for: the time in seconds, then what makes it unique on this host
 * (microseconds, a counter, random bits), then a host name. We write "allod", not the machine's
 * name: it says who wrote the file and tells nothing about the computer.
 */
export function uniqueName(at = Date.now()): string {
  // A date that can't be read, or is before 1970 (a broken Date header), would make "NaN." or
  // "-1." names: the time now is used instead.
  if (!Number.isFinite(at) || at < 0) at = Date.now();
  const seconds = Math.floor(at / 1000);
  const micro = (at % 1000) * 1000 + Math.floor(Math.random() * 1000);
  counter = (counter + 1) % 1_000_000;
  return `${seconds}.M${micro}Q${counter}R${randomBytes(4).toString("hex")}.allod`;
}

const RESERVED = new Set(["cur", "new", "tmp"]);
// Characters not allowed in file names on Windows, macOS or Linux, and control characters.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what we remove
const UNSAFE = /[<>:"/\\|?*\u0000-\u001f]/g;

/**
 * One level of a mail folder's name made safe for a folder on disk, but still readable:
 * "Archive", "Sent Items", "Work: 2019" → "Work_ 2019". "cur", "new" and "tmp" are Maildir's
 * own and a leading dot hides a folder, so those get a "_" in front.
 */
export function safeFolderName(name: string): string {
  let s = name
    .normalize("NFC")
    .replace(UNSAFE, "_")
    .replace(/[. ]+$/, "")
    .trim();
  if (s === "" || s === "." || s === "..") s = "_";
  if (RESERVED.has(s.toLowerCase()) || s.startsWith(".") || s.startsWith("_")) s = `_${s}`;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = `_${s}`;
  return s.slice(0, 120);
}

/** The name shown for a folder on disk: what safeFolderName put a "_" in front of loses it. */
export function folderLabel(dirName: string): string {
  return dirName.startsWith("_") && dirName.length > 1 ? dirName.slice(1) : dirName;
}

/** A mail folder's path ("Archive/2019") as folders on disk below the account. */
export function folderPath(segments: string[]): string {
  return segments.map(safeFolderName).join("/");
}

export async function ensureMaildir(dir: string): Promise<void> {
  for (const part of MAILDIR_PARTS) await mkdir(join(dir, part), { recursive: true });
}

export async function isMaildir(dir: string): Promise<boolean> {
  const info = await stat(join(dir, "cur")).catch(() => undefined);
  return info?.isDirectory() === true;
}

/**
 * Writes a message into a Maildir: into tmp/, to disk, then moved to cur/ with its flags, so a
 * reader never sees half a message. The file's time is when the message arrived.
 */
export async function deliver(
  dir: string,
  bytes: Uint8Array,
  options: { flags?: string; received?: Date; unique?: string } = {},
): Promise<{ unique: string; name: string }> {
  await ensureMaildir(dir);
  const received =
    options.received && Number.isFinite(options.received.getTime()) ? options.received : undefined;
  const unique = options.unique ?? uniqueName(received?.getTime());
  const tmp = join(dir, "tmp", unique);
  const handle = await open(tmp, "wx");
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (received) await utimes(tmp, received, received);
  const name = fileName(unique, options.flags ?? "");
  await rename(tmp, join(dir, "cur", name));
  return { unique, name };
}

/** The message files of a Maildir: in cur/ and new/ (where other programs deliver). */
export async function listMessages(
  dir: string,
): Promise<{ part: "cur" | "new"; name: string; unique: string; flags: string }[]> {
  const out: { part: "cur" | "new"; name: string; unique: string; flags: string }[] = [];
  for (const part of ["cur", "new"] as const) {
    const names = await readdir(join(dir, part)).catch(() => [] as string[]);
    for (const name of names) {
      if (name.startsWith(".")) continue;
      out.push({ part, name, ...parseName(name) });
    }
  }
  return out;
}

/**
 * Sets a message's flags by renaming its file (in new/, it moves to cur/, as Maildir says).
 * What other programs keep in the name stays: Dovecot's keywords (lower-case letters) and the
 * separator ("!2," where ":" can't be in names).
 */
export async function setFlags(dir: string, file: string, flags: string): Promise<string> {
  const [part, name] = file.split("/") as [string, string];
  const { unique } = parseName(name);
  const info = /([:!;])2,([A-Za-z]*)$/.exec(name);
  const keywords = [...new Set((info?.[2] ?? "").replace(/[^a-z]/g, ""))].sort().join("");
  const next = `${unique}${info?.[1] ?? ":"}2,${sortFlags(flags)}${keywords}`;
  if (part === "cur" && next === name) return file;
  await rename(join(dir, part, name), join(dir, "cur", next));
  return `cur/${next}`;
}

export async function removeMessage(dir: string, file: string): Promise<void> {
  await unlink(join(dir, file)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}
