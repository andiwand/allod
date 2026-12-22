// What Allod knows about files and folders besides themselves: an id, labels, where a loose one
// came from, folders kept out of "All files". A hidden file in each folder, `.allod-files.jsonl`,
// one JSON line per entry there is something to say about, by its name. It moves with its folder,
// whatever moves it. See "What Allod remembers of a file" in spec/files.md.

import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isId, newId } from "@allod/seal";
import { encryptedNameOf } from "@allod/seal/node";

export const ITEMS_FILE = ".allod-files.jsonl";
/** At most this many labels on one file or folder. */
export const MAX_LABELS = 50;
const MAX_LENGTH = 64;

export interface ItemLine {
  /** The entry's name in the folder (an encrypted one's id). */
  name: string;
  /** Its own for good, wherever it goes (an encrypted one's is the id in its name). */
  id?: string;
  /** Not of an encrypted entry: its labels are sealed in its names line. */
  labels: string[];
  /** A folder kept out of "All files", with everything in it. */
  hidden?: true;
  /** A loose one's path before it was released from its folder: "put back" goes there. */
  from?: string;
  /** A file's size, date and content as last seen: finds it again when something else moved it. */
  size?: number;
  modified?: string;
  sha256?: string;
}

/** A label as it is kept (spaces tidied), or undefined if it can't be one. */
export function cleanLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const label = value.normalize("NFC").replace(/\s+/g, " ").trim();
  return label && label.length <= MAX_LENGTH && !/\p{Cc}/u.test(label) ? label : undefined;
}

/** Labels tidied, each once (upper and lower case are the same label; the first one stays). */
export function cleanLabels(values: readonly unknown[]): string[] {
  const out = new Map<string, string>();
  for (const v of values) {
    const label = cleanLabel(v);
    if (label && !out.has(label.toLowerCase())) out.set(label.toLowerCase(), label);
  }
  return [...out.values()].slice(0, MAX_LABELS);
}

const says = (line: ItemLine) =>
  line.labels.length > 0 || line.hidden === true || line.from !== undefined;

function parse(text: string): Map<string, ItemLine> {
  const out = new Map<string, ItemLine>();
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!v || typeof v.name !== "string" || !v.name) continue;
    const line: ItemLine = {
      name: v.name,
      ...(typeof v.id === "string" && isId(v.id) ? { id: v.id } : {}),
      labels: cleanLabels(Array.isArray(v.labels) ? v.labels : []),
      ...(v.hidden === true ? { hidden: true as const } : {}),
      ...(typeof v.from === "string" && v.from ? { from: v.from } : {}),
      ...(typeof v.size === "number" ? { size: v.size } : {}),
      ...(typeof v.modified === "string" ? { modified: v.modified } : {}),
      ...(typeof v.sha256 === "string" && /^[0-9a-f]{64}$/.test(v.sha256)
        ? { sha256: v.sha256 }
        : {}),
    };
    // A later line for a name replaces an earlier one.
    if (says(line)) out.set(line.name, line);
    else out.delete(line.name);
  }
  return out;
}

/** The labels of what is in a folder, by name; empty if there are none. */
export async function readItems(folder: string): Promise<Map<string, ItemLine>> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    // Never through a link: it could lead out of the place.
    handle = await open(join(folder, ITEMS_FILE), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return new Map();
    throw error;
  }
  try {
    return parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

/** One change at a time per folder. */
const queues = new Map<string, Promise<unknown>>();

/**
 * Changes a folder's labels: `change` edits the lines, and they are written whole (a temporary
 * file, then renamed) if it says something changed. Without lines left, the file goes.
 * `written` is called with the file's path once it is there.
 */
export async function changeItems(
  folder: string,
  change: (lines: Map<string, ItemLine>) => boolean,
  written?: (path: string) => Promise<void>,
): Promise<void> {
  const path = join(folder, ITEMS_FILE);
  const before = queues.get(path) ?? Promise.resolve();
  const run = before
    .catch(() => {})
    .then(async () => {
      const lines = await readItems(folder);
      if (!change(lines)) return;
      const keep = [...lines.values()].filter(says).map((l) => ({
        ...l,
        id: encryptedNameOf(l.name)?.id ?? l.id ?? newId(),
      }));
      if (!keep.length) return rm(path, { force: true });
      const tmp = join(folder, `.allod-${randomBytes(8).toString("hex")}.part`);
      try {
        const handle = await open(tmp, "wx", 0o644);
        try {
          await handle.writeFile(keep.map((l) => `${JSON.stringify(l)}\n`).join(""));
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(tmp, path);
      } catch (error) {
        await rm(tmp, { force: true });
        throw error;
      }
      await written?.(path);
    });
  const tail = run.catch(() => {});
  queues.set(path, tail);
  void tail.then(() => {
    if (queues.get(path) === tail) queues.delete(path);
  });
  return run;
}

/**
 * What was said of files just deleted, by path: some programs save by deleting a file and writing
 * it anew, and the new one is still the same file to its user.
 */
const goneLately = new Map<string, { line: ItemLine; at: number }>();
const LATELY = 2 * 60_000;

export function rememberGone(abs: string, line: ItemLine): void {
  const now = Date.now();
  for (const [path, gone] of goneLately) if (now - gone.at > LATELY) goneLately.delete(path);
  goneLately.set(abs, { line, at: now });
}

/** What was said of the file deleted at this path a moment ago, once. */
export function recallGone(abs: string): ItemLine | undefined {
  const gone = goneLately.get(abs);
  goneLately.delete(abs);
  return gone && Date.now() - gone.at <= LATELY ? gone.line : undefined;
}
