// What was dropped in: a Google Takeout, chat exports or backups, or just photos and videos. The
// import page asks this before anything runs, so the user only says where it goes and what the
// source needs (a key, a password). Looks at names only, never inside files.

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
  | "threema"
  | "mbox"
  | "google-keep"
  | "ics"
  | "vcf"
  | "files";

export interface Finding {
  kind: Detected | undefined;
  /** Photos and videos found (for "files"), as far as looked. */
  media: number;
}

/** Names that tell a source by themselves. */
function marker(path: string): Detected | undefined {
  const p = path.toLowerCase();
  const name = p.slice(p.lastIndexOf("/") + 1);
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

/** Tells a source from the names of its files ("/" between folders). */
class Names {
  kind: Detected | undefined;
  media = 0;
  seen = 0;
  /** False once there is enough to say. */
  add(path: string): boolean {
    this.kind = marker(path);
    // An iPhone backup: Manifest.db at the top, files in hashed folders.
    if (!this.kind && path.split("/").length <= 2 && /(^|\/)manifest\.db$/i.test(path))
      this.kind = "whatsapp-backup";
    if (this.kind) return false;
    if (isMediaName(path) && !/(^|\/)(\.|__MACOSX\/)/.test(path)) this.media++;
    return ++this.seen < LOOK;
  }
  get finding(): Finding {
    if (this.kind) return { kind: this.kind, media: 0 };
    return { kind: this.media > 0 ? "files" : undefined, media: this.media };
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
    if (isMediaName(path)) return { kind: "files", media: 1 };
    const named = marker(basename(path));
    if (named) return { kind: named, media: 0 };
    if (basename(path).toLowerCase() === "manifest.db")
      return { kind: "whatsapp-backup", media: 0 };
    if (!/\.(zip|tgz|tar|tar\.gz)$/i.test(path)) return { kind: undefined, media: 0 };
  }
  const names = new Names();
  try {
    const part = await openPart(path);
    await part.forEach(async (entry) => {
      if (!names.add(entry.path)) throw new Enough();
    });
  } catch (error) {
    if (!(error instanceof Enough)) return { kind: undefined, media: 0 };
  }
  return names.finding;
}
