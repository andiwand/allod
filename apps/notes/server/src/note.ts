// A note is a Markdown file: what Allod knows about it in front matter (a small YAML block at the
// top), what the note says below. Readable and writable by any editor (Obsidian, iA Writer, a
// plain text editor). See spec/notes.md.

export interface NoteMeta {
  /** Stays the same when the note is renamed or moved. */
  id: string;
  /** ISO times. */
  created: string;
  updated: string;
  pinned?: boolean;
  archived?: boolean;
  /** One of the note colours: red, orange, yellow, green, teal, blue, purple, pink, brown, gray. */
  color?: string;
  labels?: string[];
  /** Fields Allod doesn't know, kept as they were (other apps' front matter). */
  extra?: Record<string, string>;
}

export const COLORS = [
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
  "blue",
  "purple",
  "pink",
  "brown",
  "gray",
] as const;

const KNOWN = new Set(["id", "created", "updated", "pinned", "archived", "color", "labels"]);

/** A YAML scalar as text: quoted when plain YAML would read it as something else. */
function scalar(value: string): string {
  if (
    value === "" ||
    /^[\s\-?:,[\]{}#&*!|>'"%@`]|[:#]\s|\s$|^(true|false|null|yes|no|~)$/i.test(value) ||
    /^[\d.+-]+$/.test(value) ||
    value.includes("\n")
  )
    return JSON.stringify(value);
  return value;
}

function unquote(raw: string): string {
  const v = raw.trim();
  if (v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/** A YAML flow list ("[a, b]") or a block list's items. */
function list(raw: string): string[] {
  const v = raw.trim();
  if (!v.startsWith("[") || !v.endsWith("]")) return v ? [unquote(v)] : [];
  const items: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (const ch of v.slice(1, -1)) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      items.push(unquote(current));
      current = "";
    } else current += ch;
  }
  if (current.trim()) items.push(unquote(current));
  return items.filter(Boolean);
}

/** Splits a note into its front matter (parsed) and its body. A note without one is all body. */
export function parseNote(text: string): { meta: Partial<NoteMeta>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta: Partial<NoteMeta> = {};
  const extra: Record<string, string> = {};
  const lines = (m[1] as string).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const kv = /^([A-Za-z_][\w-]*):(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1] as string;
    let value = (kv[2] as string).trim();
    // A block list below the key.
    if (!value) {
      const items: string[] = [];
      while (i + 1 < lines.length && /^\s+-\s/.test(lines[i + 1] as string)) {
        i++;
        items.push(unquote((lines[i] as string).replace(/^\s+-\s/, "")));
      }
      if (items.length) value = `[${items.map((x) => JSON.stringify(x)).join(", ")}]`;
    }
    switch (key) {
      case "id":
      case "created":
      case "updated":
      case "color":
        meta[key] = unquote(value);
        break;
      case "pinned":
      case "archived":
        meta[key] = /^(true|yes)$/i.test(value);
        break;
      case "labels":
      case "tags":
        meta.labels = [...new Set([...(meta.labels ?? []), ...list(value)])];
        break;
      default:
        if (!KNOWN.has(key)) extra[key] = value;
    }
  }
  if (Object.keys(extra).length) meta.extra = extra;
  return { meta, body: text.slice(m[0].length) };
}

/** A note as its file: front matter, then the body. */
export function formatNote(meta: NoteMeta, body: string): string {
  const lines = [
    "---",
    `id: ${scalar(meta.id)}`,
    `created: ${meta.created}`,
    `updated: ${meta.updated}`,
  ];
  if (meta.pinned) lines.push("pinned: true");
  if (meta.archived) lines.push("archived: true");
  if (meta.color) lines.push(`color: ${scalar(meta.color)}`);
  if (meta.labels?.length) lines.push(`labels: [${meta.labels.map(scalar).join(", ")}]`);
  for (const [k, v] of Object.entries(meta.extra ?? {})) lines.push(`${k}: ${v}`);
  lines.push("---", "");
  return `${lines.join("\n")}${body.replace(/^\n+/, "")}`;
}

/** Checklist items ("- [ ] milk", "- [x] eggs"): how many, how many done. */
export function checklist(body: string): { done: number; total: number } | undefined {
  let done = 0;
  let total = 0;
  for (const m of body.matchAll(/^\s*[-*+] \[( |x|X)\] /gm)) {
    total++;
    if (m[1] !== " ") done++;
  }
  return total ? { done, total } : undefined;
}

/** The first few lines of a body, as plain text, for a card. */
export function snippet(body: string, max = 280): string {
  return body
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/[*_`~]/g, "")
    .trim()
    .slice(0, max);
}
