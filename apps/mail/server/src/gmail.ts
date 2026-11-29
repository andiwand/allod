// Gmail has labels, not folders: one message can be in the inbox and under "Work" at once. The
// archive keeps each message once, in one folder, and the labels beside it (labels.jsonl). The
// same rules hold for Takeout's mbox (X-Gmail-Labels) and for IMAP (X-GM-LABELS).

import { folderPath } from "./maildir.ts";

export interface Placement {
  /** The folder below the account: "INBOX", "Sent", "Work/Projects", "Archive". */
  folder: string;
  /** Flags the labels tell (Takeout: Opened, Unread, Starred); "" if they tell none. */
  flags: string;
  /** Labels kept as labels: the user's own, Important, and Gmail's categories. */
  labels: string[];
  /** The labels said whether it was read. */
  readKnown: boolean;
}

const FOLDERS: Record<string, string> = {
  inbox: "INBOX",
  sent: "Sent",
  "sent mail": "Sent",
  draft: "Drafts",
  drafts: "Drafts",
  spam: "Spam",
  trash: "Trash",
  chat: "Chats",
  chats: "Chats",
};
/** Labels that are states, not names: they become flags or nothing. */
const STATES = new Set(["opened", "unread", "starred", "archived", "all mail", "muted"]);

/** Takeout's X-Gmail-Labels: commas between labels, quotes around ones that have a comma. */
export function splitLabels(header: string): string[] {
  const out: string[] = [];
  for (const m of header.matchAll(/"((?:[^"\\]|\\.)*)"|([^,]+)/g)) {
    const label = (m[1] ?? m[2] ?? "").replace(/\\(.)/g, "$1").trim();
    if (label) out.push(label);
  }
  return out;
}

export function gmailPlacement(labels: string[]): Placement {
  const names = labels.map((l) => l.replace(/^\\+/, "").trim()).filter(Boolean);
  const lower = names.map((l) => l.toLowerCase());
  let folder: string | undefined;
  for (const special of [
    "inbox",
    "sent",
    "sent mail",
    "draft",
    "drafts",
    "chat",
    "chats",
    "spam",
    "trash",
  ]) {
    if (lower.includes(special)) {
      folder = FOLDERS[special];
      break;
    }
  }
  const kept = names.filter((_l, i) => {
    const k = lower[i] as string;
    return !(k in FOLDERS) && !STATES.has(k);
  });
  const own = kept.filter((l) => !/^(important|category .+)$/i.test(l));
  if (!folder) folder = own[0] ? folderPath(own[0].split("/")) : "Archive";
  let flags = "";
  if (lower.includes("opened")) flags += "S";
  if (lower.includes("starred")) flags += "F";
  return {
    folder,
    flags,
    labels: kept,
    readKnown: lower.includes("opened") || lower.includes("unread"),
  };
}
