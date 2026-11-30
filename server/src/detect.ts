// What was dropped in: a Google Takeout, chat exports or backups, or just photos and videos. The
// import page asks this before anything runs, so the user only says where it goes and what the
// source needs (a key, a password). Looks at names only, never inside files. One Takeout part
// may hold several things (Contacts and Calendar, Drive and Keep): each is found.

import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { openPart } from "@allod/archive";
import { isMediaName } from "@allod/photos-server";

export type Detected =
  | "google-takeout"
  | "whatsapp"
  | "whatsapp-backup"
  | "telegram"
  | "signal"
  | "signal-backup"
  | "threema"
  | "mbox"
  | "google-keep"
  | "ics"
  | "vcf"
  | "google-drive"
  | "files";

export interface Finding {
  /** What it holds, each import once; empty if nothing Allod imports. */
  kinds: Detected[];
  /** Photos and videos found (for "files"), as far as looked. */
  media: number;
  /** A Takeout part with nothing to import: what it has instead ("Mail/User Settings"). */
  takeout?: string[];
}

/** Names that tell a source by themselves. */
function marker(path: string): Detected | undefined {
  const p = path.toLowerCase();
  const name = p.slice(p.lastIndexOf("/") + 1);
  // Drive's files are files, whatever they are (pictures, calendars and all).
  if (/(^|\/)takeout\/drive\//.test(p)) return "google-drive";
  if (
    p.includes("google photos/") ||
    p.includes("google fotos/") ||
    name.endsWith(".supplemental-metadata.json")
  )
    return "google-takeout";
  if (/^msgstore(-[\d-]+\.\d+)?\.db(\.crypt1[45])?$/.test(name) || name === "chatstorage.sqlite")
    return "whatsapp-backup";
  if (name === "_chat.txt" || /^whatsapp[ -].*\.txt$/.test(name)) return "whatsapp";
  if (name === "result.json") return "telegram";
  if (p.endsWith("sql/db.sqlite")) return "signal";
  // Signal's on-device backup: SignalBackups/signal-backup-<time>/main.
  if (/(^|\/)signal-backup-[^/]+\/main$/.test(p)) return "signal-backup";
  if (/^(group_)?message_[^/]+\.csv$/.test(name)) return "threema";
  // Calendars and contacts: .ics and .vcf files (Takeout's Calendar/ and Contacts/ hold them).
  if (name.endsWith(".ics")) return "ics";
  if (name.endsWith(".vcf")) return "vcf";
  // Notes: Takeout's Keep/ (a note is a .json there).
  if (/(^|\/)keep\/[^/]+\.json$/.test(p)) return "google-keep";
  // Mail: Takeout's Mail/*.mbox, Thunderbird's and Apple Mail's exports (Inbox.mbox/mbox).
  if (/\.(mbox|mbx)$/.test(name) || /\.mbox\/mbox$/.test(p)) return "mbox";
  return undefined;
}

/** Enough names looked at to call it photos; a Takeout or backup shows itself early. */
const LOOK = 5000;

class Enough extends Error {}

/** A zip's or folder's names cost nothing to read: this many are looked at, all of a Takeout. */
const LOOK_ALL = 500_000;

/**
 * Tells a source from the names of its files ("/" between folders). `streamed`: an archive read
 * from start to end (.tgz), where looking further means unpacking it: it stops at the first
 * thing it knows.
 */
class Names {
  kinds = new Set<Detected>();
  media = 0;
  seen = 0;
  /** Takeout's folders, two deep ("Mail/User Settings"). */
  takeout = new Set<string>();
  private readonly streamed: boolean;
  constructor(streamed = false) {
    this.streamed = streamed;
  }
  /** False once there is enough to say. */
  add(path: string): boolean {
    let kind = marker(path);
    // An iPhone backup: Manifest.db at the top, files in hashed folders.
    if (!kind && path.split("/").length <= 2 && /(^|\/)manifest\.db$/i.test(path))
      kind = "whatsapp-backup";
    const t = /^(?:[^/]+\/)?takeout\/([^/]+)\/(?:([^/]+)\/)?/i.exec(path);
    if (t && this.takeout.size < 20) this.takeout.add(t[2] ? `${t[1]}/${t[2]}` : (t[1] as string));
    if (kind) {
      this.kinds.add(kind);
      if (this.streamed) return false;
    } else if (isMediaName(path) && !/(^|\/)(\.|__MACOSX\/)/.test(path)) this.media++;
    ++this.seen;
    // Photos alone: enough seen to say so. Something known: on, for what else is there.
    return this.seen < (this.kinds.size && !this.streamed ? LOOK_ALL : LOOK);
  }
  get finding(): Finding {
    if (this.kinds.size) return { kinds: [...this.kinds], media: 0 };
    if (this.media > 0) return { kinds: ["files"], media: this.media };
    return {
      kinds: [],
      media: 0,
      ...(this.takeout.size ? { takeout: [...this.takeout].slice(0, 5) } : {}),
    };
  }
}

/** What a dropped folder is, from the paths of its files. */
export function detectNames(paths: string[]): Finding {
  const names = new Names();
  for (const path of paths) if (!names.add(path)) break;
  return names.finding;
}

export async function detect(path: string): Promise<Finding> {
  const info = await stat(path);
  if (!info.isDirectory()) {
    if (isMediaName(path)) return { kinds: ["files"], media: 1 };
    const named = marker(basename(path));
    if (named) return { kinds: [named], media: 0 };
    if (basename(path).toLowerCase() === "manifest.db")
      return { kinds: ["whatsapp-backup"], media: 0 };
    if (!/\.(zip|tgz|tar|tar\.gz)$/i.test(path)) return { kinds: [], media: 0 };
  }
  const names = new Names(!info.isDirectory() && !/\.zip$/i.test(path));
  try {
    const part = await openPart(path);
    await part.forEach(async (entry) => {
      if (!names.add(entry.path)) throw new Enough();
    });
  } catch (error) {
    if (!(error instanceof Enough)) return { kinds: [], media: 0 };
  }
  return names.finding;
}
