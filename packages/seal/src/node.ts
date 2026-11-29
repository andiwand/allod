// The parts of @allod/seal that need Node: a place's keys and names on disk, and encrypting on
// arrival (WebDAV uploads, imports) with only the public keys. Nothing plain is written to disk
// here: encrypted files are written as they are encrypted (a part file, then renamed), names
// lines are sealed before they are written.

import { constants, createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SealError } from "./errors.ts";
import { decryptStream, encryptStream } from "./files.ts";
import {
  type EntryKey,
  formatNameLine,
  isId,
  KEYS_DIR,
  NAMES_FILE,
  type NameLine,
  newEntryKey,
  newId,
  openEntryKey,
  parseNames,
  RECIPIENTS_FILE,
  RULE_FILE,
  sealName,
} from "./names.ts";

// ---------- small file helpers ----------

/** Writes a file whole or not at all: a temporary file next to it, then renamed over it. */
export async function writeAtomic(path: string, data: Uint8Array | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${newId()}.tmp`);
  const fh = await open(tmp, "w", 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } catch (error) {
    await fh.close();
    await rm(tmp, { force: true });
    throw error;
  }
  await fh.close();
  try {
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** One thing at a time per file (appends and rewrites of a names file don't cross). */
const queues = new Map<string, Promise<unknown>>();
function serial<T>(key: string, task: () => Promise<T>): Promise<T> {
  const before = queues.get(key) ?? Promise.resolve();
  const run = before.catch(() => {}).then(task);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

// ---------- recipients ----------

export interface RecipientEntry {
  recipient: string;
  /** Whose it is ("andreas"); written as a comment line above it. */
  comment: string;
}

const recipientsPath = (place: string) => join(place, KEYS_DIR, RECIPIENTS_FILE);

/**
 * A place's recipients from `.allod-keys/recipients.txt`: one per line, each after a comment
 * line naming whose it is (the format `age -R` reads). Empty if there is none.
 */
export async function readRecipients(place: string): Promise<RecipientEntry[]> {
  let text: string;
  try {
    text = await readFile(recipientsPath(place), "utf8");
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  const out: RecipientEntry[] = [];
  let comment = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      comment = line.replace(/^#+\s*/, "");
      continue;
    }
    out.push({ recipient: line, comment });
    comment = "";
  }
  return out;
}

/** Writes a place's recipients. */
export async function writeRecipients(
  place: string,
  entries: readonly RecipientEntry[],
): Promise<void> {
  const text = entries
    .map((e) => `# ${e.comment.replace(/[\r\n]+/g, " ").trim() || "someone"}\n${e.recipient}\n`)
    .join("");
  await serial(recipientsPath(place), () => writeAtomic(recipientsPath(place), text));
}

/** Adds a recipient to a place, if it isn't there yet. */
export async function addRecipient(place: string, entry: RecipientEntry): Promise<void> {
  const list = await readRecipients(place);
  if (list.some((e) => e.recipient === entry.recipient)) return;
  await writeRecipients(place, [...list, entry]);
}

// ---------- entry keys ----------

const entryKeyPath = (place: string, k: string) => {
  if (!isId(k)) throw new SealError("id", "not an entry key's id");
  return join(place, KEYS_DIR, `${k}.age`);
};

/** Writes an entry key's age file into the place (`.allod-keys/<k>.age`). */
export async function writeEntryKey(place: string, entry: Pick<EntryKey, "k" | "file">) {
  await writeAtomic(entryKeyPath(place, entry.k), entry.file);
}

/** An entry key's age file. */
export async function readEntryKey(place: string, k: string): Promise<Uint8Array> {
  try {
    return new Uint8Array(await readFile(entryKeyPath(place, k)));
  } catch (error) {
    if (missing(error)) throw new SealError("damaged", "An entry key is missing.");
    throw error;
  }
}

/** Opens entry keys of a place with an identity, each once. */
export class EntryKeys {
  private readonly place: string;
  private readonly identity: string;
  private readonly keys = new Map<string, Promise<Uint8Array>>();
  constructor(place: string, identity: string) {
    this.place = place;
    this.identity = identity;
  }
  get(k: string): Promise<Uint8Array> {
    let p = this.keys.get(k);
    if (!p) {
      p = readEntryKey(this.place, k).then((file) => openEntryKey(this.identity, file));
      p.catch(() => this.keys.delete(k));
      this.keys.set(k, p);
    }
    return p;
  }
}

// ---------- names ----------

const namesPath = (folder: string) => join(folder, NAMES_FILE);

/** The names lines of a folder, by id (later lines replace earlier ones). */
export async function readNames(folder: string): Promise<Map<string, NameLine>> {
  try {
    return parseNames(await readFile(namesPath(folder), "utf8"));
  } catch (error) {
    if (missing(error)) return new Map();
    throw error;
  }
}

/** Appends lines to a folder's names, in one write (a crash leaves at most a cut-off line). */
export async function appendNames(folder: string, lines: readonly NameLine[]): Promise<void> {
  if (!lines.length) return;
  const path = namesPath(folder);
  const data = Buffer.from(lines.map((l) => `${formatNameLine(l)}\n`).join(""));
  await serial(path, async () => {
    const fh = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT, 0o644);
    try {
      // A cut-off last line (a crash) would swallow this one: start on a line of our own.
      const { size } = await fh.stat();
      let prefix = Buffer.alloc(0);
      if (size > 0) {
        const last = Buffer.alloc(1);
        const r = await open(path, "r");
        try {
          await r.read(last, 0, 1, size - 1);
        } finally {
          await r.close();
        }
        if (last[0] !== 0x0a) prefix = Buffer.from("\n");
      }
      const all = Buffer.concat([prefix, data]);
      const { bytesWritten } = await fh.write(all);
      if (bytesWritten !== all.length) throw new Error("the names file wasn't written whole");
    } finally {
      await fh.close();
    }
  });
}

/** Appends one line to a folder's names. */
export const appendName = (folder: string, line: NameLine) => appendNames(folder, [line]);

/**
 * Rewrites a folder's names: `change` gets the current lines and returns the new ones. Written
 * to a temporary file, then renamed over the old one. Without lines left, the file goes.
 */
export async function rewriteNames(
  folder: string,
  change: (lines: Map<string, NameLine>) => Iterable<NameLine> | Promise<Iterable<NameLine>>,
): Promise<void> {
  const path = namesPath(folder);
  await serial(path, async () => {
    const lines = [...(await change(await readNames(folder)))];
    if (!lines.length) await rm(path, { force: true });
    else await writeAtomic(path, lines.map((l) => `${formatNameLine(l)}\n`).join(""));
  });
}

/** The entries of a folder that a line stands for: `<id>.age` files and `<id>` folders. */
async function present(folder: string): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  for (const e of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    if (e.isFile() && e.name.endsWith(".age") && isId(e.name.slice(0, -4)))
      out.set(e.name.slice(0, -4), false);
    else if (e.isDirectory() && isId(e.name)) out.set(e.name, true);
  }
  return out;
}

/** Drops lines whose entry is gone, and earlier lines of renamed entries. */
export async function compactNames(folder: string): Promise<void> {
  const there = await present(folder);
  await rewriteNames(folder, (lines) => [...lines.values()].filter((l) => there.has(l.id)));
}

/** Removes an entry's line (after the entry itself was removed). */
export async function removeName(folder: string, id: string): Promise<void> {
  await rewriteNames(folder, (lines) => [...lines.values()].filter((l) => l.id !== id));
}

/**
 * Moves an entry's line to another folder as it is (no key needed): appended there first, then
 * dropped here. Move the entry itself between the two.
 */
export async function moveName(from: string, to: string, id: string): Promise<NameLine> {
  const line = (await readNames(from)).get(id);
  if (!line) throw new SealError("missing", "This encrypted item has no name line.");
  await appendName(to, line);
  await removeName(from, id);
  return line;
}

export interface EncryptedEntry {
  id: string;
  dir: boolean;
  /** The entry on disk: `<folder>/<id>.age` or `<folder>/<id>`. */
  path: string;
  /** Its names line (sealed). */
  line: NameLine;
}

/**
 * A folder's encrypted entries: files `<id>.age` and folders `<id>` that have a names line.
 * (Entries without a line are left out; `encryptedNameOf` tells them by their form.)
 */
export async function listEncrypted(folder: string): Promise<EncryptedEntry[]> {
  const lines = await readNames(folder);
  const out: EncryptedEntry[] = [];
  for (const [id, dir] of await present(folder)) {
    const line = lines.get(id);
    if (!line || line.dir !== dir) continue;
    out.push({ id, dir, path: join(folder, dir ? id : `${id}.age`), line });
  }
  return out;
}

/** Whether a name on disk is an encrypted file (`<id>.age`) or folder (`<id>`) by its form. */
export function encryptedNameOf(name: string): { id: string; dir: boolean } | undefined {
  if (name.endsWith(".age") && isId(name.slice(0, -4)))
    return { id: name.slice(0, -4), dir: false };
  if (isId(name)) return { id: name, dir: true };
  return undefined;
}

// ---------- rules ----------

/**
 * The folder whose `.allod-encrypt` rule covers `folder` (itself or one above it, up to the
 * place's root), or undefined if what comes into it stays plain.
 */
export async function encryptionRule(place: string, folder: string): Promise<string | undefined> {
  const root = resolve(place);
  let dir = resolve(folder);
  const rel = relative(root, dir);
  if (rel === ".." || rel.startsWith(`..${sep}`)) return undefined;
  for (;;) {
    if (
      await stat(join(dir, RULE_FILE)).then(
        (s) => s.isFile(),
        () => false,
      )
    )
      return dir;
    if (dir === root) return undefined;
    dir = dirname(dir);
  }
}

// ---------- encrypting on arrival ----------

export interface Arrival {
  name: string;
  /** Media type; "" if not known. */
  type?: string;
  modified?: Date | string;
  content: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Uint8Array;
}

export interface Sealed {
  id: string;
  /** Where the encrypted file is. */
  path: string;
  line: NameLine;
  /** The plain size. */
  size: number;
}

const HOUR = 60 * 60_000;

function webStream(
  content: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Uint8Array,
): ReadableStream<Uint8Array> {
  if (content instanceof Uint8Array) {
    return new ReadableStream({
      start(c) {
        c.enqueue(content);
        c.close();
      },
    });
  }
  if (content instanceof ReadableStream) return content;
  return Readable.toWeb(Readable.from(content)) as ReadableStream<Uint8Array>;
}

/**
 * Encrypts what comes in for a place's recipients (the server, on arrival): writes `<id>.age`
 * and a names line, never the plain content. Its entry key lives in memory only, at most an
 * hour (then a new one is made), so the server can't read later what it wrote.
 */
export class ArrivalSealer {
  readonly place: string;
  private readonly fixed: readonly string[] | undefined;
  private readonly maxAgeMs: number;
  private readonly now: () => number;
  private entry: Promise<{ k: string; key: Uint8Array; at: number }> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    place: string,
    options: { recipients?: readonly string[]; maxAgeMs?: number; now?: () => number } = {},
  ) {
    this.place = resolve(place);
    this.fixed = options.recipients;
    this.maxAgeMs = options.maxAgeMs ?? HOUR;
    this.now = options.now ?? Date.now;
  }

  /** The recipients encrypted for: given, or the place's `recipients.txt`. */
  async recipients(): Promise<string[]> {
    const list = this.fixed
      ? [...this.fixed]
      : (await readRecipients(this.place)).map((e) => e.recipient);
    if (!list.length)
      throw new SealError("recipients", "Encryption isn't set up for this place (no recipients).");
    return list;
  }

  private async entryKey(): Promise<{ k: string; key: Uint8Array }> {
    const current = await this.entry?.catch(() => undefined);
    if (current && this.now() - current.at < this.maxAgeMs) return current;
    this.forget();
    const made = (async () => {
      const entry = await newEntryKey(await this.recipients());
      await writeEntryKey(this.place, entry);
      return { k: entry.k, key: entry.key, at: this.now() };
    })();
    this.entry = made;
    made.catch(() => {
      if (this.entry === made) this.entry = undefined;
    });
    this.timer = setTimeout(() => this.forget(), this.maxAgeMs);
    this.timer.unref?.();
    return made;
  }

  /** Drops the entry key from memory (it stays on disk, readable only with an identity). */
  forget(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.entry = undefined;
  }

  /** Encrypts one file into `folder` (inside the place). */
  async seal(folder: string, arrival: Arrival): Promise<Sealed> {
    const dir = this.inside(folder);
    const recipients = await this.recipients();
    const entry = await this.entryKey();
    const id = newId();
    const path = join(dir, `${id}.age`);
    const part = join(dir, `.${id}.age.part`);
    let size = 0;
    const counted = webStream(arrival.content).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.length;
          controller.enqueue(chunk);
        },
      }),
    );
    await mkdir(dir, { recursive: true });
    try {
      const sealed = await encryptStream(recipients, counted);
      await pipeline(Readable.fromWeb(sealed as never), createWriteStream(part, { flags: "wx" }));
      await rename(part, path);
    } catch (error) {
      await rm(part, { force: true });
      throw error;
    }
    const modified =
      arrival.modified === undefined
        ? new Date().toISOString()
        : new Date(arrival.modified).toISOString();
    const line = sealName(entry, id, {
      name: arrival.name,
      type: arrival.type ?? "",
      size,
      modified,
    });
    try {
      await appendName(dir, line);
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    return { id, path, line, size };
  }

  /** Makes an encrypted folder `<id>` in `folder`, with its name sealed. */
  async sealFolder(folder: string, name: string, modified?: Date | string): Promise<Sealed> {
    const dir = this.inside(folder);
    const entry = await this.entryKey();
    const id = newId();
    const path = join(dir, id);
    await mkdir(path, { recursive: true });
    const line = sealName(
      entry,
      id,
      { name, type: "", size: 0, modified: new Date(modified ?? Date.now()).toISOString() },
      true,
    );
    await appendName(dir, line);
    return { id, path, line, size: 0 };
  }

  private inside(folder: string): string {
    const dir = resolve(this.place, folder);
    const rel = relative(this.place, dir);
    if (rel === ".." || rel.startsWith(`..${sep}`))
      throw new SealError("place", "That folder isn't in this place.");
    return dir;
  }
}

// ---------- sharing: who a place is encrypted for ----------

export interface ResealSummary {
  /** Encrypted files written again for the new recipients. */
  resealed: number;
  /** Encrypted files this identity can't open (someone else's): left as they are. */
  skipped: number;
}

/**
 * Encrypts every encrypted file of a place again, for `recipients` (someone added, or someone
 * taken out): the files themselves, entry keys (so names follow), thumbnails, indexes, the bin.
 * Each is decrypted and encrypted as a stream, written beside it and put in its place. Then the
 * place's recipients.txt names them. Stops between files when `stop()` says so.
 */
export async function resealPlace(
  place: string,
  identity: string,
  recipients: readonly RecipientEntry[],
  options: { stop?: () => boolean; onProgress?: (done: number) => void } = {},
): Promise<ResealSummary> {
  const list = recipients.map((r) => r.recipient);
  if (!list.length) throw new SealError("recipients", "There is nobody to encrypt for.");
  // New arrivals are encrypted for the new list from now on.
  await writeRecipients(place, recipients);
  const summary: ResealSummary = { resealed: 0, skipped: 0 };
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (options.stop?.()) return;
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        await walk(abs);
        continue;
      }
      // Only what Allod encrypted (an id for a name, an entry key, a photo's parts, the index):
      // an age file of the user's own in the folder stays as it is.
      const allods =
        /^[a-z2-7]{26}(\.(json|s|l))?\.age$/.test(e.name) ||
        (basename(dir) === KEYS_DIR && e.name.endsWith(".age")) ||
        (e.name === "index.age" && basename(dir) === "encrypted");
      if (!e.isFile() || !allods) continue;
      const tmp = join(dir, `.${e.name}.${process.pid}.reseal`);
      try {
        const plain = await decryptStream(
          identity,
          Readable.toWeb(createReadStream(abs)) as ReadableStream<Uint8Array>,
        );
        const sealed = await encryptStream(list, plain);
        await pipeline(Readable.fromWeb(sealed as never), createWriteStream(tmp, { flags: "wx" }));
        await rename(tmp, abs);
        summary.resealed++;
        options.onProgress?.(summary.resealed);
      } catch {
        await rm(tmp, { force: true });
        summary.skipped++;
      }
    }
  };
  await walk(resolve(place));
  return summary;
}
