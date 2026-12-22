// "All files": the plain files come from the server sorted and a page at a time; the encrypted ones
// come all at once, and are sorted and narrowed here, once their names are opened.
// See "All files" in spec/files.md.

import type { NameLine } from "@allod/seal";

export type Sort = "modified" | "modified-reverse" | "added" | "name" | "size";
export const SORTS: { id: Sort; label: string }[] = [
  { id: "modified", label: "Newest first" },
  { id: "modified-reverse", label: "Oldest first" },
  { id: "added", label: "Added last" },
  { id: "name", label: "Name" },
  { id: "size", label: "Largest first" },
];

export type Kind = "picture" | "video" | "audio" | "document" | "archive" | "other";
export const KINDS: { id: Kind; label: string }[] = [
  { id: "document", label: "Documents" },
  { id: "picture", label: "Pictures" },
  { id: "video", label: "Videos" },
  { id: "audio", label: "Sound" },
  { id: "archive", label: "Archives" },
  { id: "other", label: "Other" },
];
/** As in the server's index (apps/files/server/src/search.ts), for encrypted files' names. */
const NAMES: [Kind, RegExp][] = [
  [
    "picture",
    /\.(jpe?g|png|gif|webp|avif|heic|heif|tiff?|bmp|svg|dng|cr2|cr3|nef|arw|orf|rw2|raf)$/i,
  ],
  ["video", /\.(mp4|mov|m4v|webm|mkv|avi|3gp|mpe?g)$/i],
  ["audio", /\.(mp3|m4a|aac|ogg|opus|flac|wav|aiff?|wma|amr)$/i],
  [
    "document",
    /\.(pdf|docx?|odt|rtf|xlsx?|ods|csv|tsv|pptx?|odp|odg|txt|text|md|markdown|epub|pages|numbers|key)$/i,
  ],
  ["archive", /\.(zip|tgz|tar|gz|bz2|xz|7z|rar)$/i],
];
export const kindOf = (name: string): Kind =>
  NAMES.find(([, names]) => names.test(name))?.[0] ?? "other";

/** What sorting and narrowing look at. */
export interface Facts {
  name: string;
  size: number;
  modified: string;
  added: string;
  labels: string[];
}

export interface Filter {
  labels: readonly string[];
  kind: Kind | "";
  words: string;
}
export const narrowed = (f: Filter) => f.labels.length > 0 || f.kind !== "" || !!f.words.trim();

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export const hasLabel = (labels: readonly string[], label: string) =>
  labels.some((l) => same(l, label));
/** Each label once; upper and lower case are the same one. */
export const distinct = (labels: readonly string[]): string[] =>
  labels.filter((l, i) => !hasLabel(labels.slice(0, i), l));

export function matches(f: Facts, filter: Filter): boolean {
  if (!filter.labels.every((l) => hasLabel(f.labels, l))) return false;
  if (filter.kind && kindOf(f.name) !== filter.kind) return false;
  const text = [f.name, ...f.labels].join("\n").toLowerCase();
  return filter.words
    .toLowerCase()
    .split(/\s+/)
    .every((w) => text.includes(w));
}

export function compare(sort: Sort): (a: Facts, b: Facts) => number {
  const time = (s: string) => Date.parse(s) || 0;
  switch (sort) {
    case "modified":
      return (a, b) => time(b.modified) - time(a.modified);
    case "modified-reverse":
      return (a, b) => time(a.modified) - time(b.modified);
    case "added":
      return (a, b) => time(b.added) - time(a.added);
    case "size":
      return (a, b) => b.size - a.size;
    case "name": {
      // Plain, as the server sorts: both lists must agree.
      const key = (s: string) => s.toLowerCase();
      return (a, b) => (key(a.name) < key(b.name) ? -1 : key(a.name) > key(b.name) ? 1 : 0);
    }
  }
}

/**
 * The encrypted files put in among the plain ones (which stay in the server's order). While there
 * are more plain ones to load, those that belong after the last loaded wait.
 */
export function merge<T>(
  plain: readonly T[],
  sealed: readonly T[],
  by: (a: T, b: T) => number,
  more: boolean,
): T[] {
  const rest = sealed.toSorted(by);
  const out: T[] = [];
  let i = 0;
  for (const p of plain) {
    while (i < rest.length && by(rest[i] as T, p) < 0) out.push(rest[i++] as T);
    out.push(p);
  }
  return more ? out : [...out, ...rest.slice(i)];
}

export interface LabelCount {
  name: string;
  count: number;
}

/** The labels in use with how many files have them: the server's, and the encrypted files' own. */
export function countLabels(plain: readonly LabelCount[], sealed: readonly string[][]) {
  const all = new Map(plain.map((l) => [l.name.toLowerCase(), { ...l }]));
  for (const labels of sealed)
    for (const name of labels) {
      const there = all.get(name.toLowerCase());
      if (there) there.count++;
      else all.set(name.toLowerCase(), { name, count: 1 });
    }
  return [...all.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** The encrypted folders a path goes through, outermost first. */
export function sealedAbove(path: string, folders: Record<string, NameLine>): NameLine[] {
  const parts = path.split("/").slice(0, -1);
  return parts.flatMap((_, i) => folders[parts.slice(0, i + 1).join("/")] ?? []);
}
