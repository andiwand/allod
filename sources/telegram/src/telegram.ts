// The telegram-export source: Telegram Desktop's "Export chat history" / "Export Telegram data"
// in machine-readable JSON. One result.json holds one chat, or (a full export) all of them under
// chats.list; media paths are relative to the folder of result.json.

import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import { openPart } from "@allod/archive";
import {
  type AttachmentKind,
  type ChatReport,
  type IncomingMessage,
  type MessageLibrary,
  messageId,
  type StagedFile,
} from "@allod/messages-server";
import { DateTime } from "luxon";

export const SOURCE_TYPE = "telegram-export";

type Text = string | (string | { type?: string; text?: string })[];

interface TgMessage {
  id: number;
  type: "message" | "service";
  date?: string;
  date_unixtime?: string;
  edited?: string;
  from?: string | null;
  from_id?: string;
  actor?: string | null;
  action?: string;
  title?: string;
  members?: (string | null)[];
  text?: Text;
  reply_to_message_id?: number;
  forwarded_from?: string | null;
  photo?: string;
  file?: string;
  media_type?: string;
  mime_type?: string;
  sticker_emoji?: string;
  poll?: { question?: string; answers?: { text?: string; voters?: number }[] };
  location_information?: { latitude?: number; longitude?: number };
  contact_information?: { first_name?: string; last_name?: string; phone_number?: string };
  duration_seconds?: number;
}

interface TgChat {
  name?: string | null;
  type?: string;
  id?: number;
  messages?: TgMessage[];
}

interface TgExport extends TgChat {
  personal_information?: { user_id?: number; first_name?: string; last_name?: string };
  chats?: { list?: TgChat[] };
  left_chats?: { list?: TgChat[] };
}

export interface TelegramOptions {
  sourceId?: string;
  /** Import only chats whose names contain this (case-insensitive). */
  only?: string;
  onProgress?: (done: number, total: number, title: string) => void;
}

export interface TelegramSummary {
  chats: ChatReport[];
  added: number;
  missingMedia: number;
}

const NOT_INCLUDED = /^\(File not included/;

/** Telegram's text: a string, or a list of strings and formatted pieces. */
export function flatten(text: Text | undefined): string {
  if (text === undefined) return "";
  if (typeof text === "string") return text;
  return text.map((p) => (typeof p === "string" ? p : (p.text ?? ""))).join("");
}

function kindOf(m: TgMessage): AttachmentKind {
  if (m.photo) return "image";
  switch (m.media_type) {
    case "voice_message":
      return "voice";
    case "video_message":
    case "video_file":
    case "animation":
      return "video";
    case "sticker":
      return m.file?.endsWith(".webp") ? "sticker" : "video";
    case "audio_file":
      return "audio";
    default:
      return "document";
  }
}

const ACTIONS: Record<string, string> = {
  create_group: "created the group",
  create_channel: "created the channel",
  invite_members: "added",
  remove_members: "removed",
  join_group_by_link: "joined by link",
  edit_group_title: "changed the name to",
  edit_group_photo: "changed the group photo",
  delete_group_photo: "removed the group photo",
  pin_message: "pinned a message",
  phone_call: "called",
  group_call: "started a group call",
  migrate_to_supergroup: "upgraded the group",
  set_messages_ttl: "changed the timer for disappearing messages",
};

function serviceText(m: TgMessage): string {
  const who = m.actor ?? "Someone";
  const what = ACTIONS[m.action ?? ""] ?? (m.action ?? "").replaceAll("_", " ");
  const members = (m.members ?? []).filter(Boolean).join(", ");
  const title = m.title ? ` “${m.title}”` : "";
  return `${who} ${what}${title}${members ? ` ${members}` : ""}`.trim();
}

/** Text for content that has no file: polls, places, contacts, stickers' emoji. */
function extraText(m: TgMessage): string {
  if (m.poll?.question) {
    const answers = (m.poll.answers ?? []).map(
      (a) => `• ${a.text ?? ""}${a.voters ? ` (${a.voters})` : ""}`,
    );
    return [`📊 ${m.poll.question}`, ...answers].join("\n");
  }
  const loc = m.location_information;
  if (loc?.latitude !== undefined && loc.longitude !== undefined) {
    return `📍 https://www.openstreetmap.org/?mlat=${loc.latitude}&mlon=${loc.longitude}`;
  }
  const c = m.contact_information;
  if (c)
    return `👤 ${[c.first_name, c.last_name].filter(Boolean).join(" ")} ${c.phone_number ?? ""}`.trim();
  return "";
}

const hashId = (chat: string, id: number | string) => messageId("telegram", chat, id);

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i + 1);
}

function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

/** Imports a Telegram export (folder or .zip) with one or all chats. */
export async function importTelegramExport(
  library: MessageLibrary,
  path: string,
  options: TelegramOptions = {},
): Promise<TelegramSummary> {
  const sourceId = options.sourceId ?? SOURCE_TYPE;
  const part = await openPart(path);

  // 1. Read every result.json (an export is usually one; split archives could hold several).
  const exports: { dir: string; data: TgExport }[] = [];
  await part.forEach(async (entry, open) => {
    if (entry.path.split("/").at(-1) === "result.json") {
      exports.push({
        dir: dirOf(entry.path),
        data: JSON.parse((await readAll(open())).toString("utf8")) as TgExport,
      });
    }
  });
  if (exports.length === 0)
    throw new Error(`${path}: no result.json (export as "Machine-readable JSON")`);

  const chats: Chats = [];
  for (const { dir, data } of exports) {
    const person = data.personal_information;
    const me =
      person?.user_id !== undefined
        ? {
            id: `user${person.user_id}`,
            name: [person.first_name, person.last_name].filter(Boolean).join(" "),
          }
        : undefined;
    const list = data.chats?.list ? [...data.chats.list, ...(data.left_chats?.list ?? [])] : [data];
    for (const chat of list) {
      if (!chat.messages) continue;
      if (options.only && !(chat.name ?? "").toLowerCase().includes(options.only.toLowerCase()))
        continue;
      chats.push(me ? { chat, dir, me } : { chat, dir });
    }
  }

  // 2. Stage the media the chats refer to; remember the last chat that uses each file.
  const lastUser = new Map<string, number>();
  for (const [index, { chat, dir }] of chats.entries()) {
    for (const m of chat.messages ?? []) {
      const p = mediaOf(m, dir);
      if (p) lastUser.set(p, index);
    }
  }
  const staged = new Map<string, StagedFile>();
  try {
    if (lastUser.size > 0) {
      await part.forEach(async (entry, open) => {
        const p = normalize(entry.path);
        if (lastUser.has(p) && !staged.has(p)) staged.set(p, await library.stage(open()));
      });
    }
    return await importChats(library, chats, staged, lastUser, sourceId, options);
  } finally {
    // Files no chat took, when an import fails half way (the archive moved or discarded the rest).
    for (const file of staged.values()) await library.discard(file);
  }
}

/** Where a message's media is in the export, if the export has it. */
function mediaOf(m: TgMessage, dir: string): string | undefined {
  const p = m.photo ?? m.file;
  return p && !NOT_INCLUDED.test(p) ? normalize(dir + p) : undefined;
}

type Chats = { chat: TgChat; dir: string; me?: { id: string; name: string } }[];

/** 3. One chat at a time into the archive. */
async function importChats(
  library: MessageLibrary,
  chats: Chats,
  staged: Map<string, StagedFile>,
  lastUser: Map<string, number>,
  sourceId: string,
  options: TelegramOptions,
): Promise<TelegramSummary> {
  const zone = library.config.defaultTimezone;
  const summary: TelegramSummary = { chats: [], added: 0, missingMedia: 0 };
  for (const [index, { chat, dir, me }] of chats.entries()) {
    const chatId = String(chat.id ?? chat.name ?? index);
    const title =
      chat.type === "saved_messages"
        ? "Saved Messages"
        : chat.name?.trim() || `Telegram chat ${chatId}`;
    options.onProgress?.(index, chats.length, title);
    const participants = new Set<string>();
    let omitted = 0;
    const incoming: IncomingMessage[] = [];
    // A file another chat uses later is copied: the archive moves what it is given.
    const copies = new Map<string, StagedFile>();
    for (const m of chat.messages ?? []) {
      // Older exports have only `date`, the exporting computer's local time.
      const date = m.date_unixtime
        ? DateTime.fromSeconds(Number(m.date_unixtime), { zone })
        : DateTime.fromISO(m.date ?? "", { zone });
      const time = date.toISO({ suppressMilliseconds: true }) ?? "";
      const message: IncomingMessage = { id: hashId(chatId, m.id), time };
      if (m.type === "service") {
        message.kind = "system";
        message.text = serviceText(m);
        incoming.push(message);
        continue;
      }
      const sender = m.from ?? undefined;
      if (sender) {
        message.sender = sender;
        participants.add(sender);
      }
      if (me && m.from_id === me.id) message.fromMe = true;
      const text = [
        flatten(m.text),
        extraText(m),
        m.media_type === "sticker" && !mediaOf(m, dir) ? (m.sticker_emoji ?? "") : "",
      ]
        .filter(Boolean)
        .join("\n");
      if (text) message.text = text;
      if (m.edited) message.edited = true;
      if (m.forwarded_from) message.forwardedFrom = m.forwarded_from;
      if (m.reply_to_message_id !== undefined)
        message.replyTo = hashId(chatId, m.reply_to_message_id);
      const mediaPath = m.photo ?? m.file;
      if (mediaPath) {
        const p = mediaOf(m, dir);
        let file = p ? staged.get(p) : undefined;
        if (p && file && lastUser.get(p) !== index) {
          file = copies.get(p) ?? (await library.stage(createReadStream(file.path)));
          copies.set(p, file);
        }
        if (file) {
          message.attachments = [
            { name: mediaPath.split("/").at(-1) ?? "file", file, kind: kindOf(m) },
          ];
        } else {
          message.omitted = true;
          omitted++;
          if (p) summary.missingMedia++;
        }
      }
      incoming.push(message);
    }
    const group = !["personal_chat", "bot_chat", "saved_messages"].includes(
      chat.type ?? "personal_chat",
    );
    const result = await library.importChat(
      {
        service: "telegram",
        title,
        id: chatId,
        kind: group ? "group" : "direct",
        participants: [...participants],
        ...(me?.name ? { me: me.name } : {}),
      },
      incoming,
      sourceId,
    );
    summary.chats.push({ ...result, title, messages: incoming.length, omitted });
    summary.added += result.added;
  }
  options.onProgress?.(chats.length, chats.length, "");
  return summary;
}
