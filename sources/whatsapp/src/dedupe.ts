// Folding WhatsApp's two kinds of import into one chat. Export ids are hashes of what the
// export shows (no WhatsApp ids), so the same message from an export and from a backup has two
// ids. An incoming message is taken as one the chat has when both have the same minute, side
// (the user or someone else) and text (for media: the caption, when both have one), each message
// already there standing for at most one incoming message: first by the same sender, then by
// anyone on that side. System lines match any system line of the same minute. Used both ways: a
// backup into a chat from exports, and an export into a chat from a backup. See "Exports and
// backups" in spec/messages.md. Messages deleted from the chat take part as tombstones (what they
// were like, with hashes for text and sender): an incoming message matching one stays out.

import {
  type IncomingMessage,
  type Message,
  normalizeText,
  type Tombstone,
  textHash,
} from "@allod/messages-server";

export { normalizeText };

type Side = "me" | "other" | undefined;

const minute = (time: string) => Math.floor(Date.parse(time) / 60_000);

const normalizeName = (name: string | undefined) => normalizeText(name).toLowerCase();
const digits = (name: string | undefined) => (name ?? "").replace(/\D/g, "");

/** Same person: equal names, or the same phone number however it's written. */
export function sameSender(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  if (normalizeName(a) === normalizeName(b)) return true;
  const da = digits(a);
  return da.length >= 6 && da === digits(b) && !/\p{L}/u.test(a) && !/\p{L}/u.test(b);
}

const hasMedia = (m: { attachments?: unknown[]; omitted?: boolean }) =>
  Boolean(m.attachments?.length || m.omitted);

/** A message there, or a deleted one's tombstone: what matching needs of it. */
interface Candidate {
  id: string;
  minute: number;
  system: boolean;
  media: boolean;
  /** Hash of the normalized text; undefined when it has none. */
  text: string | undefined;
  fromMe: boolean;
  /** Same person as `name`? */
  sender: (name: string | undefined) => boolean;
  /** The message there; none for a tombstone. */
  message?: Message;
}

const hashOf = (text: string | undefined) => {
  const t = normalizeText(text);
  return t ? textHash(t) : undefined;
};

// Media messages are bucketed without their text: exports often drop the caption of media they
// leave out, so a caption only has to match when the export has one.
function key(c: { minute: number; system: boolean; media: boolean; text: string | undefined }) {
  if (c.system) return `${c.minute}|system`;
  return c.media ? `${c.minute}|media` : `${c.minute}|text|${c.text ?? ""}`;
}

export interface FoldResult {
  messages: IncomingMessage[];
  /** Incoming messages found among the chat's messages under another id. */
  matched: number;
  /** Incoming messages that are ones deleted from the chat: left out. */
  deleted?: number;
}

export interface FoldOptions {
  /** The user's name, if known. */
  me?: string;
  /**
   * The incoming messages say which are the user's (`fromMe`): true for backups, for exports
   * only when the user said who they are. Default true.
   */
  knowsMe?: boolean;
  /** Messages deleted from the chat (see Tombstone in the Messages library). */
  gone?: Tombstone[];
}

/**
 * Drops incoming messages the chat already has under another id, or had and deleted. A message
 * there whose media was left out takes the incoming media, and one without a reply the incoming
 * reply. Replies to a dropped message point to the one already there.
 */
export function foldIntoExisting(
  existing: Message[],
  incoming: IncomingMessage[],
  options: FoldOptions = {},
): FoldResult {
  const { me, knowsMe: incomingKnowsMe = true, gone = [] } = options;
  const incomingIds = new Set(incoming.map((m) => m.id));
  const existingIds = new Set(existing.map((m) => m.id));
  const there = existing.filter((m) => !incomingIds.has(m.id));
  const candidates: Candidate[] = [
    ...there.map((m) => ({
      id: m.id,
      minute: minute(m.time),
      system: m.kind === "system",
      media: hasMedia(m),
      text: hashOf(m.text),
      fromMe: !!m.fromMe || (!!me && sameSender(m.sender, me)),
      sender: (name: string | undefined) => sameSender(m.sender, name),
      message: m,
    })),
    ...gone
      .filter((t) => !incomingIds.has(t.id))
      .map((t) => ({
        id: t.id,
        minute: t.minute,
        system: !!t.system,
        media: !!t.media,
        text: t.text,
        fromMe: !!t.fromMe,
        sender: (name: string | undefined) =>
          !!t.sender && !!name && t.sender === textHash(normalizeName(name)),
      })),
  ];
  if (candidates.length === 0) return { messages: incoming, matched: 0 };
  // The export says who the user is; the backup's own messages take that name.
  const exportMe =
    me || !incomingKnowsMe ? undefined : there.find((c) => c.fromMe && c.sender)?.sender;

  const knowsMe = Boolean(me) || candidates.some((c) => c.fromMe);
  const sideOf = (c: Candidate): Side => (c.fromMe ? "me" : knowsMe ? "other" : undefined);
  const buckets = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const k = key(c);
    const list = buckets.get(k);
    if (list) list.push(c);
    else buckets.set(k, [c]);
  }

  const match = new Map<IncomingMessage, Candidate>();
  const used = new Set<Candidate>();
  // Pass 1: the same sender (or the user on both sides); pass 2: anyone on the same side.
  for (const strict of [true, false]) {
    for (const m of incoming) {
      if (match.has(m) || existingIds.has(m.id)) continue;
      const mine = {
        minute: minute(m.time),
        system: m.kind === "system",
        media: hasMedia(m),
        text: hashOf(m.text),
      };
      const list = buckets.get(key(mine));
      if (!list) continue;
      const side: Side = m.fromMe ? "me" : incomingKnowsMe ? "other" : undefined;
      const found = list.find((c) => {
        if (used.has(c)) return false;
        if (mine.system) return true;
        if (mine.media && c.text && mine.text && c.text !== mine.text) return false;
        const cs = sideOf(c);
        if (cs !== undefined && side !== undefined && cs !== side) return false;
        return !strict || (cs === "me" && side === "me") || c.sender(m.sender);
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
  let matched = 0;
  let deleted = 0;
  for (const m of incoming) {
    const c = match.get(m);
    const replyTo = m.replyTo ? (renamed.get(m.replyTo) ?? m.replyTo) : undefined;
    // The user's own reactions under the export's name for them.
    const reactions = m.reactions?.length
      ? {
          reactions: m.reactions.map((r) =>
            exportMe && r.fromMe ? { ...r, sender: exportMe } : r,
          ),
        }
      : {};
    if (!c) {
      const sender = exportMe && m.fromMe ? exportMe : m.sender;
      messages.push(
        replyTo !== m.replyTo || sender !== m.sender || (exportMe && m.reactions?.length)
          ? {
              ...m,
              ...(replyTo ? { replyTo } : {}),
              ...(sender ? { sender } : {}),
              ...reactions,
            }
          : m,
      );
      continue;
    }
    const had = c.message;
    // Deleted from the chat: it stays out.
    if (!had) {
      deleted++;
      continue;
    }
    matched++;
    // The message there stays; it gains the incoming media when it lacked it, and the reply an
    // export can't show.
    const reply = replyTo && !had.replyTo && replyTo !== had.id ? { replyTo } : {};
    // Reactions, which an export doesn't have.
    if (had.omitted && m.attachments?.length) {
      const { attachments: _old, omitted: _omitted, ...kept } = had;
      messages.push({ ...kept, ...reply, ...reactions, attachments: m.attachments });
    } else if (reply.replyTo || reactions.reactions) {
      messages.push({ id: had.id, time: had.time, ...reply, ...reactions });
    }
  }
  return { messages, matched, ...(deleted ? { deleted } : {}) };
}
