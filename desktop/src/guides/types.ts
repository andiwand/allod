// A guide is data: the steps of one task, what the user does in each, and the check the app
// waits for (see "Guides" in spec/desktop.md). The engine (engine.ts) runs the checks; the
// window only shows them.

/** What the app checks for itself before it moves on. Paths may hold {name}s that an earlier step found. */
export type Check =
  /** A phone shows up, authorised or not. */
  | { kind: "phone-seen" }
  /** The phone allows this computer. */
  | { kind: "phone-ready" }
  /** A file or folder is on the phone. */
  | { kind: "exists"; path: string }
  /** Its time is within `hours`, or after the step started (a backup just made). */
  | { kind: "fresh"; path: string; hours: number }
  /** A folder of that name is in the shared storage; its path is kept as {as}. */
  | { kind: "find-dir"; name: string; as: string }
  /** A folder on this computer to copy into. */
  | { kind: "target" }
  /** The copy is done. */
  | { kind: "copied" }
  /** Only the user can tell. */
  | { kind: "done" };

export interface Hint {
  /** Shown while the step waits and this holds. */
  when: Check;
  text: string;
}

export interface Step {
  id: string;
  title: string;
  /** Paragraphs; menu paths written as "Settings → Chats → Chat backup". */
  text: string[];
  check: Check;
  /** A button that opens an app on the phone. */
  open?: { package: string; label: string };
  /** A button that moves on without the check ("Use the backup there"). */
  skip?: string;
  /** A file or folder whose time and size are shown ("Last backup: …"). */
  about?: { path: string; label: string };
  hints?: Hint[];
}

export interface Guide {
  id: string;
  title: string;
  summary: string;
  platform: "android" | "iphone";
  /** Its mark in the list (see Glyph.svelte) and the colour behind it (a CSS colour). */
  icon: "photos" | "messages" | "file" | "phone" | "lock";
  tint: string;
  /** False while it is only planned: listed, not startable. */
  available: boolean;
  steps: Step[];
  /** Folders on the phone to copy (what is new below them). */
  copy: string[];
  /** What comes after, shown at the end. */
  after: string[];
  /** The apps' versions the menu paths were written for. */
  writtenFor?: string;
}
