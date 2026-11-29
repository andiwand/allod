// Folding WhatsApp's two kinds of import into one chat. Export ids are hashes of what the
// export shows (no WhatsApp ids), so the same message from an export and from a backup has two
// ids. An incoming message is taken as one the chat has when both have the same minute, side
// (the user or someone else) and text (for media: the caption, when both have one), each message
// already there standing for at most one incoming message: first by the same sender, then by
// anyone on that side. System lines match any system line of the same minute. Used both ways: a
// backup into a chat from exports, and an export into a chat from a backup. See "Exports and
// backups" in spec/messages.md.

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
  /** Incoming messages found among the chat's messages under another id. */
  matched: number;
}

export interface FoldOptions {
  /** The user's name, if known. */
  me?: string;
  /**
   * The incoming messages say which are the user's (`fromMe`): true for backups, for exports
   * only when the user said who they are. Default true.
   */
  knowsMe?: boolean;
}

/**
 * Drops incoming messages the chat already has under another id. A message there whose media
 * was left out takes the incoming media, and one without a reply the incoming reply. Replies to
 * a dropped message point to the one already there.
 */
export function foldIntoExisting(
  existing: Message[],
  incoming: IncomingMessage[],
  options: FoldOptions = {},
): FoldResult {
  const { me, knowsMe: incomingKnowsMe = true } = options;
  const incomingIds = new Set(incoming.map((m) => m.id));
  const existingIds = new Set(existing.map((m) => m.id));
  const candidates = existing.filter((m) => !incomingIds.has(m.id));
  if (candidates.length === 0) return { messages: incoming, matched: 0 };
  // The export says who the user is; the backup's own messages take that name.
  const exportMe =
    me || !incomingKnowsMe ? undefined : candidates.find((c) => c.fromMe && c.sender)?.sender;

  const knowsMe = Boolean(me) || candidates.some((c) => c.fromMe);
  const sideOf = (c: Message): Side =>
    c.fromMe || (me && sameSender(c.sender, me)) ? "me" : knowsMe ? "other" : undefined;
  const buckets = new Map<string, Message[]>();
  for (const c of candidates) {
    const k = key(c, hasMedia(c));
    const list = buckets.get(k);
    if (list) list.push(c);
    else buckets.set(k, [c]);
  }

  const match = new Map<IncomingMessage, Message>();
  const used = new Set<Message>();
  // Pass 1: the same sender (or the user on both sides); pass 2: anyone on the same side.
  for (const strict of [true, false]) {
    for (const m of incoming) {
      if (match.has(m) || existingIds.has(m.id)) continue;
      const list = buckets.get(key(m, hasMedia(m)));
      if (!list) continue;
      const side: Side = m.fromMe ? "me" : incomingKnowsMe ? "other" : undefined;
      const found = list.find((c) => {
        if (used.has(c)) return false;
        if (m.kind === "system") return true;
        const caption = normalizeText(c.text);
        if (hasMedia(m) && caption && normalizeText(m.text) && caption !== normalizeText(m.text))
          return false;
        const cs = sideOf(c);
        if (cs !== undefined && side !== undefined && cs !== side) return false;
        return !strict || (cs === "me" && side === "me") || sameSender(c.sender, m.sender);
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
    // The message there stays; it gains the incoming media when it lacked it, and the reply an
    // export can't show.
    const reply = replyTo && !c.replyTo && replyTo !== c.id ? { replyTo } : {};
    if (c.omitted && m.attachments?.length) {
      const { attachments: _old, omitted: _omitted, ...kept } = c;
      messages.push({ ...kept, ...reply, attachments: m.attachments });
    } else if (reply.replyTo) {
      messages.push({ id: c.id, time: c.time, ...reply });
    }
  }
  return { messages, matched: match.size };
}
