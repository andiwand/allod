// The mbox source: .mbox files as Google Takeout's Mail gives them (one big "All mail Including
// Spam and Trash.mbox", labels in X-Gmail-Labels), and as Thunderbird and Apple Mail export
// them. Read as a stream, one message at a time, so a file of many gigabytes takes no more
// memory than its largest message. Also inside a Takeout .zip or .tgz, or a folder of them.

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import type { Readable } from "node:stream";
import { inTakeoutDrive, openPart } from "@allod/archive";
import {
  type AddResult,
  accountFolder,
  folderPath,
  gmailPlacement,
  type MailLibrary,
  rawHeaders,
  sortFlags,
  splitLabels,
} from "@allod/mail-server";

export const SOURCE_TYPE = "mbox";

export interface MboxMessage {
  bytes: Buffer;
  /** The "From " line's date, when it has one: when the message arrived. */
  received?: Date;
  /** Larger than a message can be (not an mbox, or a broken one): its bytes are left out. */
  tooLarge?: boolean;
}

/** Larger than any mail server takes (Gmail: 50 MB with its encoding): not one message. */
export const MAX_MESSAGE = 256 * 1024 * 1024;

/** The "From " line that starts a message: "From sender Mon Jul 27 06:02:55 +0000 2020". */
const SEPARATOR = /^From \S*\s.*\d{1,2}:\d{2}/;

/**
 * The messages of an mbox stream, one at a time. A message starts at a "From " line after an
 * empty line (or at the very start); ">From " lines (mboxrd) lose one ">".
 */
export async function* readMbox(
  stream: AsyncIterable<Buffer | string>,
  options: { maxBytes?: number } = {},
): AsyncGenerator<MboxMessage> {
  const max = options.maxBytes ?? MAX_MESSAGE;
  let parts: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  let fromLine: string | undefined;
  /** A line that spans chunks, so far. */
  let carry: Buffer[] = [];
  let carrySize = 0;
  let previousEmpty = true;
  let started = false;

  const finish = (): MboxMessage | undefined => {
    if (!started) return undefined;
    if (tooLarge) {
      parts = [];
      size = 0;
      tooLarge = false;
      return { bytes: Buffer.alloc(0), tooLarge: true };
    }
    let bytes = Buffer.concat(parts, size);
    // The empty line before the next "From " belongs to the mbox, not the message.
    if (bytes.length >= 2 && bytes[bytes.length - 1] === 10) {
      if (bytes[bytes.length - 2] === 10) bytes = bytes.subarray(0, bytes.length - 1);
      else if (
        bytes.length >= 3 &&
        bytes[bytes.length - 2] === 13 &&
        bytes[bytes.length - 3] === 10
      )
        bytes = bytes.subarray(0, bytes.length - 2);
    }
    const message: MboxMessage = { bytes };
    const at = fromLine ? receivedOf(fromLine) : undefined;
    if (at) message.received = at;
    parts = [];
    size = 0;
    return message;
  };

  const line = function* (l: Buffer): Generator<MboxMessage> {
    // A line starting "From " after an empty line, that looks like a separator, starts a message.
    if (
      l[0] === 70 &&
      previousEmpty &&
      l.length > 5 &&
      l.subarray(0, 5).toString("latin1") === "From "
    ) {
      const text = l
        .subarray(0, 300)
        .toString("latin1")
        .replace(/\r?\n$/, "");
      if (SEPARATOR.test(text)) {
        const done = finish();
        if (done && (done.bytes.length > 0 || done.tooLarge)) yield done;
        started = true;
        fromLine = text;
        previousEmpty = false;
        return;
      }
    }
    if (!started) {
      // Text before the first "From " line: not an mbox message; a file that is one plain message.
      started = true;
      fromLine = undefined;
    }
    previousEmpty = l.length === 1 || (l.length === 2 && l[0] === 13);
    // mboxrd: ">From ", ">>From " … lose one ">".
    if (l[0] === 62) {
      let i = 0;
      while (l[i] === 62) i++;
      if (l.subarray(i, i + 5).toString("latin1") === "From ") l = l.subarray(1);
    }
    if (tooLarge) return;
    if (size + l.length > max) {
      // Held no longer: the rest of it is skipped up to the next "From " line.
      tooLarge = true;
      parts = [];
      size = 0;
      return;
    }
    parts.push(l);
    size += l.length;
  };

  for await (const chunk of stream) {
    const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    let start = 0;
    for (;;) {
      const nl = data.indexOf(10, start);
      if (nl < 0) break;
      if (carry.length) {
        // Lines are copied only when they span chunks, once, when they end.
        carry.push(data.subarray(start, nl + 1));
        yield* line(Buffer.concat(carry, carrySize + nl + 1 - start));
        carry = [];
        carrySize = 0;
      } else yield* line(data.subarray(start, nl + 1));
      start = nl + 1;
    }
    if (start < data.length) {
      if (carrySize > max) {
        // A "line" without end: not mail. Kept short; it only has to end the message.
        tooLarge = true;
        started = true;
        parts = [];
        size = 0;
        carry = [];
        carrySize = 0;
      }
      carry.push(Buffer.from(data.subarray(start)));
      carrySize += data.length - start;
    }
  }
  if (carry.length) yield* line(Buffer.concat(carry, carrySize));
  const last = finish();
  if (last && (last.bytes.length > 0 || last.tooLarge)) yield last;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The date of a "From " line: "Mon Jul 27 06:02:55 +0000 2020" or "Mon Jul 27 06:02:55 2020". */
function receivedOf(line: string): Date | undefined {
  const m = /\s(\w{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(?:([+-]\d{4})\s+)?(\d{4})/.exec(
    line,
  );
  if (!m) return undefined;
  const month = MONTHS.indexOf((m[1] as string).toLowerCase());
  if (month < 0) return undefined;
  let ms = Date.UTC(Number(m[7]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
  if (m[6]) {
    const sign = m[6][0] === "-" ? -1 : 1;
    ms -= sign * (Number(m[6].slice(1, 3)) * 60 + Number(m[6].slice(3))) * 60_000;
  }
  return Number.isFinite(ms) ? new Date(ms) : undefined;
}

/** Flags an mbox keeps in headers: Status, X-Status (mutt, Apple), X-Mozilla-Status (Thunderbird). */
export function mboxFlags(headers: Map<string, string>): { flags: string; known: boolean } {
  let flags = "";
  let known = false;
  const status = headers.get("status");
  if (status !== undefined) {
    known = true;
    if (status.includes("R")) flags += "S";
  }
  const x = headers.get("x-status");
  if (x !== undefined) {
    if (x.includes("A")) flags += "R";
    if (x.includes("F")) flags += "F";
    if (x.includes("T")) flags += "D";
  }
  const moz = headers.get("x-mozilla-status");
  if (moz && /^[0-9a-f]{1,4}$/i.test(moz)) {
    known = true;
    const n = Number.parseInt(moz, 16);
    if (n & 0x1) flags += "S";
    if (n & 0x2) flags += "R";
    if (n & 0x4) flags += "F";
  }
  return { flags: sortFlags(flags), known };
}

export interface MboxSummary {
  account: string;
  messages: number;
  added: number;
  duplicates: number;
  /** Deleted before; their fingerprints kept them out. */
  deleted: number;
  /** Not mail (damaged, cut off); skipped, the rest imported. */
  damaged: number;
  folders: Record<string, number>;
  files: string[];
}

export interface MboxOptions {
  /** The account the mail goes to (its folder); guessed from the mail if not given. */
  account?: string;
  onProgress?: (p: { done: number; total: number; messages: number; file: string }) => void;
}

/** An mbox to read: a file, or an entry in a Takeout archive or folder. */
interface Source {
  name: string;
  /** The folder its mail goes to when it has no Gmail labels. */
  folder: string;
  size: number;
}

/** The folder an mbox file stands for: "Inbox.mbox" → INBOX, "Sent" → Sent, "Work/Clients.mbox". */
export function folderOfMbox(path: string): string {
  const segments = path
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    // Apple Mail: Inbox.mbox/mbox; Thunderbird: Work.sbd/Clients.
    .filter((s, i, all) => !(s === "mbox" && i === all.length - 1))
    .map((s) => s.replace(/\.(mbox|sbd|mbx)$/i, ""));
  const name = segments.at(-1) ?? "Imported";
  return /^inbox$/i.test(name) ? "INBOX" : folderPath([name]);
}

export const isMboxName = (path: string) => /\.mbox$|(^|\/)mbox$|\.mbx$/i.test(path);

/** Each mbox of the inputs, in turn, as a stream: files as they are, archives in one pass. */
async function eachSource(
  inputs: string[],
  visit: (source: Source, stream: Readable) => Promise<void>,
): Promise<void> {
  for (const input of inputs) {
    const info = await stat(input);
    if (info.isFile() && !/\.(zip|tgz|tar|tar\.gz)$/i.test(input)) {
      await visit(
        { name: basename(input), folder: folderOfMbox(input), size: info.size },
        createReadStream(input, { highWaterMark: 1 << 20 }),
      );
      continue;
    }
    // A Takeout (zip, tgz or folder): every .mbox in it, read straight from the archive.
    const part = await openPart(input);
    await part.forEach(async (entry, open) => {
      if (!isMboxName(entry.path) || entry.size === 0 || inTakeoutDrive(entry.path)) return;
      await visit({ name: entry.path, folder: folderOfMbox(entry.path), size: entry.size }, open());
    });
  }
}

/** Guesses the account from the first messages: the address mail was delivered to most often. */
function guessAccount(first: MboxMessage[]): string | undefined {
  const counts = new Map<string, number>();
  for (const m of first) {
    const h = rawHeaders(m.bytes);
    const to = /[^\s<>"]+@[^\s<>"]+/.exec(
      h.get("delivered-to") ?? h.get("x-original-to") ?? "",
    )?.[0];
    if (to) counts.set(to.toLowerCase(), (counts.get(to.toLowerCase()) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/**
 * Imports mbox files into an account of the archive. Gmail's labels decide the folder (Inbox,
 * Sent, a label of the user's, else Archive) and are kept as labels; other mbox files go to the
 * folder they are named after. Each message is stored once; damaged ones are skipped.
 */
export async function importMbox(
  library: MailLibrary,
  inputs: string[],
  options: MboxOptions = {},
): Promise<MboxSummary> {
  let total = 0;
  for (const input of inputs) {
    const info = await stat(input);
    if (info.isFile()) total += info.size;
  }
  const summary: MboxSummary = {
    account: options.account ? accountFolder(options.account) : "",
    messages: 0,
    added: 0,
    duplicates: 0,
    deleted: 0,
    damaged: 0,
    folders: {},
    files: [],
  };
  let doneBytes = 0;
  /** Messages held back until the account is known (only when it must be guessed). */
  let waiting: { m: MboxMessage; source: Source }[] = [];
  let anyGmail = false;

  const store = async (m: MboxMessage, source: Source) => {
    if (m.tooLarge) {
      summary.messages++;
      summary.damaged++;
      return;
    }
    const headers = rawHeaders(m.bytes);
    let folder = source.folder || "INBOX";
    let flags = "";
    let labels: string[] = [];
    const gmail = headers.get("x-gmail-labels");
    if (gmail !== undefined) {
      const place = gmailPlacement(splitLabels(decodeHeader(gmail)));
      folder = place.folder;
      labels = place.labels;
      flags = place.readKnown ? place.flags : `S${place.flags}`;
    } else {
      const f = mboxFlags(headers);
      // Without a word on it, archived mail counts as read.
      flags = f.known ? f.flags : `S${f.flags}`;
    }
    const received = m.received ?? dateHeader(headers);
    const r: AddResult = await library.add(summary.account, folder, m.bytes, {
      flags: sortFlags(flags),
      ...(received ? { received } : {}),
      ...(labels.length ? { labels } : {}),
    });
    summary.messages++;
    if (r.status === "added") {
      summary.added++;
      summary.folders[folder] = (summary.folders[folder] ?? 0) + 1;
    } else if (r.status === "duplicate") summary.duplicates++;
    else if (r.status === "deleted") summary.deleted++;
    else summary.damaged++;
  };

  const flush = async () => {
    if (!summary.account) {
      const guess = guessAccount(waiting.map((w) => w.m));
      summary.account = accountFolder(guess ?? (anyGmail ? "Google" : "Imported"));
    }
    for (const w of waiting) await store(w.m, w.source);
    waiting = [];
  };

  await eachSource(inputs, async (source, stream) => {
    summary.files.push(source.name);
    if (total < doneBytes + source.size) total = doneBytes + source.size;
    let read = 0;
    const counted = async function* () {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        read += chunk.length;
        yield chunk;
      }
    };
    for await (const m of readMbox(counted())) {
      if (!summary.account) {
        if (rawHeaders(m.bytes).has("x-gmail-labels")) anyGmail = true;
        waiting.push({ m, source });
        // Up to 200 messages (or 64 MB) to go by; then the account is decided.
        if (waiting.length >= 200 || waiting.reduce((n, w) => n + w.m.bytes.length, 0) > 64e6)
          await flush();
      } else await store(m, source);
      options.onProgress?.({
        done: doneBytes + read,
        total,
        messages: summary.messages + waiting.length,
        file: source.name,
      });
    }
    doneBytes += source.size;
  });
  await flush();
  if (summary.messages > 0) {
    await library.settle();
    for (const file of summary.files)
      await library.noteImport(summary.account, {
        kind: SOURCE_TYPE,
        file: basename(file),
        added: summary.added,
      });
  }
  return summary;
}

/** Takeout writes labels as UTF-8; a header may also carry them encoded (=?UTF-8?…?=). */
function decodeHeader(value: string): string {
  const latin = Buffer.from(value, "latin1").toString("utf8");
  return latin.replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (_all, enc: string, text: string) =>
    enc.toLowerCase() === "b"
      ? Buffer.from(text, "base64").toString("utf8")
      : Buffer.from(
          text
            .replace(/_/g, " ")
            .replace(/=([0-9a-f]{2})/gi, (_m, h: string) =>
              String.fromCharCode(Number.parseInt(h, 16)),
            ),
          "latin1",
        ).toString("utf8"),
  );
}

function dateHeader(headers: Map<string, string>): Date | undefined {
  const t = Date.parse(headers.get("date") ?? "");
  return Number.isFinite(t) ? new Date(t) : undefined;
}
