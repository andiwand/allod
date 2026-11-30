// Google Keep from a Google Takeout (a folder, .zip or .tgz, also in several parts) into Notes:
// each note's JSON becomes a Markdown note (lists as checklists, links at the end), with its
// pictures and recordings as attachments, its colour, labels, pinned and archived. Notes in
// Keep's bin are left out. A note imported before isn't imported again. See spec/notes.md.

import { posix } from "node:path";
import { type ArchivePart, inTakeoutDrive, openPart } from "@allod/archive";
import type { NotesLibrary } from "@allod/notes-server";

interface KeepNote {
  title?: string;
  textContent?: string;
  listContent?: { text?: string; isChecked?: boolean }[];
  annotations?: { url?: string; title?: string }[];
  attachments?: { filePath?: string; mimetype?: string }[];
  labels?: { name?: string }[];
  color?: string;
  isTrashed?: boolean;
  isPinned?: boolean;
  isArchived?: boolean;
  createdTimestampUsec?: number;
  userEditedTimestampUsec?: number;
}

export interface KeepSummary {
  notes: number;
  attachments: number;
  /** Imported before; left as they are. */
  known: number;
  /** In Keep's bin. */
  trashed: number;
  damaged: number;
}

const COLOR: Record<string, string> = {
  RED: "red",
  ORANGE: "orange",
  YELLOW: "yellow",
  GREEN: "green",
  TEAL: "teal",
  BLUE: "blue",
  CERULEAN: "blue",
  PURPLE: "purple",
  PINK: "pink",
  BROWN: "brown",
  GRAY: "gray",
};

/** A Keep note's folder in a Takeout: ".../Keep/". */
const inKeep = (path: string) => /(^|\/)Keep\//.test(path) && !inTakeoutDrive(path);

const iso = (usec: number | undefined) =>
  usec ? new Date(Math.floor(usec / 1000)).toISOString() : undefined;

/** A Keep note as Markdown. */
export function keepBody(note: KeepNote): string {
  const parts: string[] = [];
  if (note.textContent?.trim()) parts.push(note.textContent.trim());
  if (note.listContent?.length)
    parts.push(
      note.listContent
        .map((i) => `- [${i.isChecked ? "x" : " "}] ${(i.text ?? "").trim()}`)
        .join("\n"),
    );
  const links = (note.annotations ?? []).filter((a) => a.url);
  if (links.length)
    parts.push(
      links.map((a) => `[${(a.title || a.url) as string}](${a.url as string})`).join("\n"),
    );
  return `${parts.join("\n\n")}\n`;
}

/** The title of a Keep note: its own, else its first line. */
function titleOf(note: KeepNote): string {
  const own = note.title?.trim();
  if (own) return own;
  const first = (note.textContent ?? note.listContent?.[0]?.text ?? "").trim().split("\n")[0];
  return (first ?? "").slice(0, 60) || "Untitled";
}

export async function hasKeep(paths: string[]): Promise<boolean> {
  for (const p of paths) {
    let found = false;
    const part = await openPart(p).catch(() => undefined);
    await part
      ?.forEach(async (entry) => {
        if (inKeep(entry.path) && entry.path.endsWith(".json")) found = true;
      })
      .catch(() => {});
    if (found) return true;
  }
  return false;
}

export async function importKeep(
  library: NotesLibrary,
  paths: string[],
  onProgress: (done: number, name: string) => void = () => {},
): Promise<KeepSummary> {
  const summary: KeepSummary = { notes: 0, attachments: 0, known: 0, trashed: 0, damaged: 0 };
  const parts: ArchivePart[] = [];
  for (const p of paths) parts.push(await openPart(p));

  // 1. The notes' JSON (small), and which files they attach.
  const notes = new Map<string, KeepNote>();
  for (const part of parts)
    await part.forEach(async (entry, open) => {
      if (!inKeep(entry.path) || !entry.path.endsWith(".json") || entry.size > 8 << 20) return;
      const chunks: Buffer[] = [];
      for await (const c of open()) chunks.push(c as Buffer);
      try {
        const json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as KeepNote;
        if (
          json &&
          (json.textContent !== undefined || json.listContent || json.title !== undefined)
        )
          notes.set(entry.path, json);
      } catch {
        summary.damaged++;
      }
    });

  // Imported before: known by where they came from.
  const known = new Set(
    (await library.list()).map((n) => n.extra?.keep).filter((x): x is string => !!x),
  );
  // 2. Each note, written; its attachments wanted from the archive afterwards.
  const wanted = new Map<string, string>();
  let done = 0;
  for (const [path, note] of notes) {
    const name = posix.basename(path);
    onProgress(done++, name);
    if (note.isTrashed) {
      summary.trashed++;
      continue;
    }
    const keepId = JSON.stringify(name.replace(/\.json$/, ""));
    if (known.has(keepId)) {
      summary.known++;
      continue;
    }
    const created = iso(note.createdTimestampUsec) ?? new Date().toISOString();
    const written = await library.create({
      title: titleOf(note),
      body: keepBody(note),
      meta: {
        created,
        updated: iso(note.userEditedTimestampUsec) ?? created,
        ...(note.isPinned ? { pinned: true } : {}),
        ...(note.isArchived ? { archived: true } : {}),
        ...(note.color && COLOR[note.color] ? { color: COLOR[note.color] } : {}),
        labels: (note.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
        extra: { keep: keepId },
      },
    });
    known.add(keepId);
    summary.notes++;
    for (const a of note.attachments ?? []) {
      if (a.filePath) wanted.set(posix.join(posix.dirname(path), a.filePath), written.path);
    }
  }

  // 3. The attachments, streamed from the archive into each note's folder.
  if (wanted.size)
    for (const part of parts)
      await part.forEach(async (entry, open) => {
        const note = wanted.get(entry.path);
        if (!note) return;
        await library.attach(note, posix.basename(entry.path), open());
        summary.attachments++;
      });
  onProgress(done, "");
  return summary;
}
