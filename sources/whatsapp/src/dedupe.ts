// Folding a backup into a chat that came from chat exports. Export ids are hashes of what the
// export shows (no WhatsApp ids), so the same message from an export and from a backup has two
// ids. A backup message is taken as the export's when both have the same minute, side (the
// user or the other party) and text (for media: the caption, when the export has one), each
// export message standing for at most one backup message: first by the same sender, then by any sender on that side. System lines
// match any system line of the same minute. See "Imports merge" in spec/messages.md.

import type { IncomingMessage, Message } from "@allod/messages-server";

type Side = "me" | "other" | undefined;

const minute = (time: string) => Math.floor(Date.parse(time) / 60_000);

export const normalizeText = (text: string | undefined) =>
  (text ?? "").normalize("NFC").replace(/[‎‏‪-‮]/g, "").replace(/\s+/g, " ").trim();

const normalizeName = (name: string | undefined) => normalizeText(name).toLowerCase();
const digits = (name: string | undefined) => (name ?? "").replace(/\D/g, "");

/** Same person: equal names, or the same phone number however it's written. */
export function sameSender(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  if (normalizeName(a) === normalizeName(b)) return true;
  const da = digits(a);
  return da.length >= 6 && da === digits(b) && !/\p{L}/u.test(a) && !/\p{L}/u.test(b);
}

// Media messages are bucketed without their text: exports often drop the caption of media they
// leave out, so a caption only has to match when the export has one.
function key(m: { time: string; kind?: string; text?: string }, media: boolean): string {
  if (m.kind === "system") return `${minute(m.time)}|system`;
  return media ? `${minute(m.time)}|media` : `${minute(m.time)}|text|${normalizeText(m.text)}`;
}

const hasMedia = (m: { attachments?: unknown[]; omitted?: boolean }) =>
  Boolean(m.attachments?.length || m.omitted);

export interface FoldResult {
  messages: IncomingMessage[];
  /** Backup messages found as export messages already in the chat. */
  matched: number;
}

/**
 * Drops incoming (backup) messages that the chat already has from an export under another id.
 * An export message whose media was left out takes the backup's media. Replies to a dropped
 * message point to the export's message instead. `me` is the user's name, if known.
 */
export function foldIntoExisting(
  existing: Message[],
  incoming: IncomingMessage[],
  me?: string,
): FoldResult {
  const incomingIds = new Set(incoming.map((m) => m.id));
  const existingIds = new Set(existing.map((m) => m.id));
  const candidates = existing.filter((m) => !incomingIds.has(m.id));
  if (candidates.length === 0) return { messages: incoming, matched: 0 };
  // The export says who the user is; the backup's own messages take that name.
  const exportMe = me ? undefined : candidates.find((c) => c.fromMe && c.sender)?.sender;

  const knowsMe = Boolean(me) || candidates.some((c) => c.fromMe);
  const sideOf = (c: Message): Side =>
    c.fromMe || (me && sameSender(c.sender, me)) ? "me" : knowsMe ? "other" : undefined;
  const buckets = new Map<string, Message[]>();
  for (const c of candidates) {
    const k = key(c, hasMedia(c));
    buckets.set(k, [...(buckets.get(k) ?? []), c]);
  }

  const match = new Map<IncomingMessage, Message>();
  const used = new Set<Message>();
  const keyOf = new Map(incoming.map((m) => [m, key(m, hasMedia(m))]));
  // Pass 1: the same sender (or the user on both sides); pass 2: anyone on the same side.
  for (const strict of [true, false]) {
    for (const m of incoming) {
      if (match.has(m) || existingIds.has(m.id)) continue;
      const list = buckets.get(keyOf.get(m) as string);
      if (!list) continue;
      const side: Side = m.fromMe ? "me" : "other";
      const found = list.find((c) => {
        if (used.has(c)) return false;
        if (m.kind === "system") return true;
        if (hasMedia(m) && normalizeText(c.text) && normalizeText(c.text) !== normalizeText(m.text))
          return false;
        const cs = sideOf(c);
        if (strict) return cs === side && (side === "me" || sameSender(c.sender, m.sender));
        return cs === undefined || cs === side;
      });
      if (found) {
        used.add(found);
        match.set(m, found);
      }
    }
  }
  if (match.size === 0 && !exportMe) return { messages: incoming, matched: 0 };

  const renamed = new Map([...match].map(([m, c]) => [m.id, c.id]));
  const messages: IncomingMessage[] = [];
  for (const m of incoming) {
    const c = match.get(m);
    const replyTo = m.replyTo ? (renamed.get(m.replyTo) ?? m.replyTo) : undefined;
    if (!c) {
      const sender = exportMe && m.fromMe ? exportMe : m.sender;
      messages.push(
        replyTo !== m.replyTo || sender !== m.sender
          ? { ...m, ...(replyTo ? { replyTo } : {}), ...(sender ? { sender } : {}) }
          : m,
      );
      continue;
    }
    // The export's message stays; it gains the backup's media when the export lacked it, and
    // the reply the export can't show.
    if (c.omitted && m.attachments?.length) {
      const { attachments: _old, omitted: _omitted, ...kept } = c;
      messages.push({
        ...kept,
        ...(replyTo && !c.replyTo ? { replyTo } : {}),
        attachments: m.attachments,
      });
    }
  }
  return { messages, matched: match.size };
}
