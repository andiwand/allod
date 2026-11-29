// A Notes library: a folder of Markdown notes, notebooks as folders, attachments next to a note
// in "<note>.assets/". The file name is the note's title. Changes are checked against what was
// read (an etag of size and time): one writer at a time, never a silent overwrite. Other apps
// may edit the files too; Allod reads them again when they change. Two people saving one note
// at once: their changes are merged (merge.ts). See spec/notes.md.

import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { merge3 } from "./merge.ts";
import { checklist, formatNote, type NoteMeta, parseNote, snippet } from "./note.ts";

export interface NoteSummary extends NoteMeta {
  /** Its path in the library, "/" between folders, ending in ".md". */
  path: string;
  title: string;
  /** The notebook (folder) it is in, "" for the top. */
  folder: string;
  snippet: string;
  checklist?: { done: number; total: number };
  /** Attachments in "<note>.assets/". */
  attachments: string[];
  etag: string;
}

export interface Note extends NoteSummary {
  body: string;
}

/** Something asked that can't be done; `status` for the web. */
export class NotesError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const toPosix = (p: string) => (sep === "/" ? p : p.split(sep).join("/"));
const ASSETS = ".assets";

/** A title as a file name: no slashes or characters file systems refuse, not hidden. */
export function fileTitle(title: string): string {
  const clean = title
    .replace(/[\\/:*?"<>|\0]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, 120)
    .trim();
  return clean || "Untitled";
}

export class NotesLibrary {
  readonly root: string;
  private readonly cache = new Map<string, { stamp: string; note: Note }>();

  constructor(root: string) {
    this.root = resolve(root);
  }

  /** The absolute path of `path`; refuses what leads outside, hidden parts and links out. */
  async resolve(path: string): Promise<string> {
    const parts = path.split("/").filter((p) => p && p !== ".");
    if (parts.some((p) => p === ".." || p.startsWith(".") || /[\\\0]/.test(p)))
      throw new NotesError("not a path in this library");
    await mkdir(this.root, { recursive: true });
    const abs = join(this.root, ...parts);
    let existing = abs;
    let real = await realpath(existing).catch(() => undefined);
    while (!real && existing !== this.root) {
      existing = dirname(existing);
      real = await realpath(existing).catch(() => undefined);
    }
    const rootReal = await realpath(this.root).catch(() => this.root);
    const rel = real ? relative(rootReal, real) : "..";
    if (rel === ".." || rel.startsWith(`..${sep}`))
      throw new NotesError("not a path in this library");
    return abs;
  }

  private async read(abs: string): Promise<Note> {
    const info = await stat(abs);
    // Attachments added or removed change their folder's time, not the note's.
    const assets = await stat(abs.slice(0, -3) + ASSETS).catch(() => undefined);
    const stamp = `${info.size}-${info.mtimeMs}-${assets?.mtimeMs ?? 0}`;
    const hit = this.cache.get(abs);
    if (hit?.stamp === stamp) return hit.note;
    const text = await readFile(abs, "utf8");
    const { meta, body } = parseNote(text);
    const path = toPosix(relative(this.root, abs));
    const assetsDir = abs.slice(0, -3) + ASSETS;
    const attachments = (await readdir(assetsDir).catch(() => [] as string[])).filter(
      (n) => !n.startsWith("."),
    );
    const done = checklist(body);
    const note: Note = {
      id: meta.id ?? path,
      created: meta.created ?? info.birthtime.toISOString(),
      updated: meta.updated ?? info.mtime.toISOString(),
      ...(meta.pinned ? { pinned: true } : {}),
      ...(meta.archived ? { archived: true } : {}),
      ...(meta.color ? { color: meta.color } : {}),
      labels: meta.labels ?? [],
      ...(meta.extra ? { extra: meta.extra } : {}),
      path,
      title: basename(abs, ".md"),
      folder: toPosix(dirname(path)) === "." ? "" : toPosix(dirname(path)),
      snippet: snippet(body),
      ...(done ? { checklist: done } : {}),
      attachments,
      etag: stamp,
      body,
    };
    this.cache.set(abs, { stamp, note });
    return note;
  }

  /** Every note, newest change first (pinned ones first). */
  async list(): Promise<NoteSummary[]> {
    const out: NoteSummary[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (e.name.startsWith(".")) continue;
        const abs = join(dir, e.name);
        if (e.isDirectory()) {
          if (!e.name.endsWith(ASSETS)) await walk(abs);
        } else if (e.isFile() && extname(e.name).toLowerCase() === ".md") {
          try {
            const { body: _body, ...summary } = await this.read(abs);
            out.push(summary);
          } catch {}
        }
      }
    };
    await walk(this.root);
    return out.sort(
      (a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updated.localeCompare(a.updated),
    );
  }

  /** The notebooks (folders) there are. */
  async folders(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (!e.isDirectory() || e.name.startsWith(".") || e.name.endsWith(ASSETS)) continue;
        const abs = join(dir, e.name);
        out.push(toPosix(relative(this.root, abs)));
        await walk(abs);
      }
    };
    await walk(this.root);
    return out.sort((a, b) => a.localeCompare(b));
  }

  async note(path: string): Promise<Note> {
    const abs = await this.resolve(path);
    if (extname(abs).toLowerCase() !== ".md") throw new NotesError("not a note", 404);
    return this.read(abs).catch(() => {
      throw new NotesError("no such note", 404);
    });
  }

  /** A free file name for a title in a folder ("Title.md", "Title (2).md"). */
  private async freeName(dir: string, title: string, except?: string): Promise<string> {
    const base = fileTitle(title);
    for (let n = 1; ; n++) {
      const abs = join(dir, `${n === 1 ? base : `${base} (${n})`}.md`);
      if (abs === except) return abs;
      if (!(await lstat(abs).catch(() => undefined))) return abs;
    }
  }

  /**
   * Writes a note: a new one (no `path`), or changes to one read before (`etag` from then). If
   * it changed since and `base` (the text as it was read) is given, the two are merged line by
   * line (see merge.ts; `merged` in the answer); without `base`, 409 and nothing is written. A
   * new title renames the file (and its attachments folder). Answers the note as it is now.
   */
  async save(input: {
    path?: string;
    etag?: string;
    /** The body and title as read with `etag`: for merging with a change made meanwhile. */
    base?: { title: string; body: string };
    folder?: string;
    title: string;
    body: string;
    pinned?: boolean;
    archived?: boolean;
    color?: string | null;
    labels?: string[];
  }): Promise<Note & { merged?: { clean: boolean } }> {
    return this.serial(() => this.saveNow(input));
  }

  /** Saves one at a time: a check and its write never interleave with another save. */
  private queue: Promise<unknown> = Promise.resolve();
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => {});
    return run;
  }

  private async saveNow(
    input: Parameters<NotesLibrary["save"]>[0],
  ): Promise<Note & { merged?: { clean: boolean } }> {
    const now = new Date().toISOString();
    let meta: NoteMeta;
    let abs: string;
    let merged: { clean: boolean } | undefined;
    if (input.path) {
      const old = await this.note(input.path);
      if (input.etag !== undefined && input.etag !== old.etag) {
        if (!input.base)
          throw new NotesError("this note was changed elsewhere meanwhile; open it again", 409);
        // Changed meanwhile (someone else, or another device): both changes are kept.
        const body = merge3(input.base.body, old.body, input.body);
        input = {
          ...input,
          body: body.text,
          // A title changed only on one side is that side's.
          title: input.title === input.base.title ? old.title : input.title,
        };
        merged = { clean: body.clean };
      }
      const oldAbs = await this.resolve(old.path);
      abs = await this.freeName(dirname(oldAbs), input.title, oldAbs);
      meta = {
        id: old.id,
        created: old.created,
        updated: now,
        ...(old.extra ? { extra: old.extra } : {}),
      };
      if (abs !== oldAbs) {
        await rename(oldAbs, abs);
        await rename(oldAbs.slice(0, -3) + ASSETS, abs.slice(0, -3) + ASSETS).catch(() => {});
      }
      if (input.pinned ?? old.pinned) meta.pinned = true;
      if (input.archived ?? old.archived) meta.archived = true;
      const color = input.color === undefined ? old.color : input.color;
      if (color) meta.color = color;
      meta.labels = input.labels ?? old.labels ?? [];
    } else {
      const dir = await this.resolve(input.folder ?? "");
      await mkdir(dir, { recursive: true });
      abs = await this.freeName(dir, input.title);
      meta = { id: randomUUID(), created: now, updated: now };
      if (input.pinned) meta.pinned = true;
      if (input.archived) meta.archived = true;
      if (input.color) meta.color = input.color;
      meta.labels = input.labels ?? [];
    }
    if (!meta.pinned) delete meta.pinned;
    if (!meta.archived) delete meta.archived;
    const tmp = join(dirname(abs), `.${randomUUID()}.tmp`);
    await writeFile(tmp, formatNote(meta, input.body));
    await rename(tmp, abs);
    const note = await this.read(abs);
    return merged ? { ...note, merged } : note;
  }

  /**
   * A note as it came from elsewhere (an import): its own times and extra fields (where it
   * came from). Answers it.
   */
  async create(input: {
    folder?: string;
    title: string;
    body: string;
    meta: Omit<NoteMeta, "id"> & { id?: string };
  }): Promise<Note> {
    const dir = await this.resolve(input.folder ?? "");
    await mkdir(dir, { recursive: true });
    const abs = await this.freeName(dir, input.title);
    const meta: NoteMeta = { ...input.meta, id: input.meta.id ?? randomUUID() };
    if (!meta.pinned) delete meta.pinned;
    if (!meta.archived) delete meta.archived;
    const tmp = join(dir, `.${randomUUID()}.tmp`);
    await writeFile(tmp, formatNote(meta, input.body));
    await rename(tmp, abs);
    return this.read(abs);
  }

  /** Moves a note (with its attachments) into another notebook. */
  async move(path: string, folder: string): Promise<Note> {
    const note = await this.note(path);
    const from = await this.resolve(path);
    const dir = await this.resolve(folder);
    await mkdir(dir, { recursive: true });
    const to = await this.freeName(dir, note.title);
    await rename(from, to);
    await rename(from.slice(0, -3) + ASSETS, to.slice(0, -3) + ASSETS).catch(() => {});
    return this.read(to);
  }

  /** Makes a notebook. */
  async makeFolder(path: string): Promise<void> {
    const abs = await this.resolve(path);
    if (basename(abs).endsWith(ASSETS)) throw new NotesError("that name is kept for attachments");
    await mkdir(abs, { recursive: true });
  }

  /** Adds an attachment to a note: into "<note>.assets/", a free name. Answers its name. */
  async attach(path: string, name: string, data: AsyncIterable<Uint8Array>): Promise<string> {
    const abs = await this.resolve(path);
    await this.note(path);
    const dir = abs.slice(0, -3) + ASSETS;
    await mkdir(dir, { recursive: true });
    const clean = name.replace(/[\\/:*?"<>|\0]/g, "_").replace(/^\.+/, "") || "file";
    const ext = extname(clean);
    const stem = clean.slice(0, clean.length - ext.length);
    for (let n = 1; ; n++) {
      const target = join(dir, n === 1 ? clean : `${stem} (${n})${ext}`);
      if (await lstat(target).catch(() => undefined)) continue;
      await pipeline(data, createWriteStream(target, { flags: "wx" }));
      return basename(target);
    }
  }

  /** The file of an attachment ("<note>.assets/<name>"). */
  async attachment(path: string, name: string): Promise<string> {
    const abs = await this.resolve(path);
    if (extname(abs).toLowerCase() !== ".md") throw new NotesError("no such file", 404);
    if (/[\\/\0]/.test(name) || name.startsWith(".")) throw new NotesError("no such file", 404);
    const file = join(abs.slice(0, -3) + ASSETS, name);
    if (!(await stat(file).catch(() => undefined))?.isFile())
      throw new NotesError("no such file", 404);
    return file;
  }

  /** Removes a note and its attachments for good (the server's bin keeps them first). */
  async remove(path: string): Promise<void> {
    const abs = await this.resolve(path);
    await this.note(path);
    await rm(abs, { force: true });
    await rm(abs.slice(0, -3) + ASSETS, { recursive: true, force: true });
    this.cache.delete(abs);
  }

  /** Notes with all the words, in their title, text or labels. */
  async search(q: string, limit = 50): Promise<NoteSummary[]> {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 12);
    if (!words.length) return [];
    const out: NoteSummary[] = [];
    for (const summary of await this.list()) {
      const note = await this.note(summary.path).catch(() => undefined);
      if (!note) continue;
      const hay = `${note.title}\n${note.body}\n${(note.labels ?? []).join(" ")}`.toLowerCase();
      if (words.every((w) => hay.includes(w))) {
        const at = hay.indexOf(words[0] as string);
        const { body: _b, ...rest } = note;
        out.push({
          ...rest,
          snippet: at > 40 ? `…${snippetAt(note, at)}` : rest.snippet,
        });
        if (out.length >= limit) break;
      }
    }
    return out;
  }
}

function snippetAt(note: Note, at: number): string {
  const hay = `${note.title}\n${note.body}`;
  return hay.slice(Math.max(0, at - 30), at + 200).replace(/\s+/g, " ");
}
