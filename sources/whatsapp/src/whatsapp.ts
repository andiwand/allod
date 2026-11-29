// The whatsapp-export source: imports WhatsApp chat exports into the Messages archive.
// See "whatsapp-export" in spec/sources.md.

import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { openPart } from "@allod/archive";
import {
  attachmentKind,
  type ChatImportResult,
  type IncomingMessage,
  type MessageLibrary,
  type StagedFile,
} from "@allod/messages-server";
import { DateTime } from "luxon";
import { foldIntoExisting } from "./dedupe.ts";
import { chatTitleFromName, type DateOrder, type ParsedMessage, parseChat } from "./parse.ts";

export const SOURCE_TYPE = "whatsapp-export";

export interface WhatsAppOptions {
  sourceId?: string;
  /** The user's own name in the chat, to mark their messages. */
  me?: string;
  /** The chat's title, if the export's file name doesn't tell it. */
  title?: string;
  dateOrder?: DateOrder;
}

export interface WhatsAppSummary extends ChatImportResult {
  title: string;
  messages: number;
  attachments: number;
  omitted: number;
  dateOrder: DateOrder;
  dateOrderGuessed: boolean;
  /** Media named in the chat but missing from the export. */
  missingMedia: string[];
  /** Messages the chat already had under other ids (from a backup or an older export). */
  matched: number;
}

async function readAll(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function isChatText(name: string): boolean {
  return name === "_chat.txt" || (/\.txt$/i.test(name) && /whatsapp/i.test(name));
}

/** Imports one chat export: a .zip, an unpacked folder, or the .txt (with its media beside it). */
export async function importWhatsAppExport(
  library: MessageLibrary,
  path: string,
  options: WhatsAppOptions = {},
): Promise<WhatsAppSummary> {
  const sourceId = options.sourceId ?? SOURCE_TYPE;
  const info = await stat(path);
  const isText = info.isFile() && /\.txt$/i.test(path);

  // 1. Find the chat text and the names of the media files.
  let chatText: string | undefined;
  let chatName = "";
  const media = new Map<string, () => Readable>(); // for a .txt: the files beside it
  const mediaNames = new Set<string>();
  if (isText) {
    chatText = await readAll(createReadStream(path));
    chatName = basename(path);
    const dir = dirname(path);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name !== chatName) {
        mediaNames.add(entry.name);
        media.set(entry.name, () => createReadStream(join(dir, entry.name)));
      }
    }
  } else {
    const part = await openPart(path);
    const texts: { name: string; text: string }[] = [];
    await part.forEach(async (entry, open) => {
      const name = entry.path.split("/").at(-1) ?? entry.path;
      if (name.startsWith(".") || entry.path.startsWith("__MACOSX/")) return;
      // A .txt is the chat or an attached document: it stays a media name until chosen.
      if (/\.txt$/i.test(name) && (isChatText(name) || texts.length === 0)) {
        texts.push({ name, text: await readAll(open()) });
      }
      mediaNames.add(name);
    });
    const chosen = texts.find((t) => isChatText(t.name)) ?? texts[0];
    if (!chosen)
      throw new Error(`${path}: no chat text (_chat.txt or "WhatsApp Chat … .txt") found`);
    chatText = chosen.text;
    chatName = chosen.name;
    mediaNames.delete(chosen.name);
  }

  const parsed = parseChat(chatText, {
    mediaNames,
    ...(options.dateOrder ? { dateOrder: options.dateOrder } : {}),
  });
  if (parsed.messages.length === 0) throw new Error(`${path}: no messages found in ${chatName}`);
  const title =
    options.title ??
    chatTitleFromName(chatName) ??
    chatTitleFromName(basename(path)) ??
    basename(path);

  // 2. Stage the media the chat refers to.
  const wanted = new Set(parsed.messages.flatMap((m) => m.attachments));
  const staged = new Map<string, StagedFile>();
  try {
    if (isText) {
      for (const name of wanted) {
        const open = media.get(name);
        if (open) staged.set(name, await library.stage(open()));
      }
    } else {
      const part = await openPart(path);
      await part.forEach(async (entry, open) => {
        const name = entry.path.split("/").at(-1) ?? entry.path;
        if (wanted.has(name) && !staged.has(name)) staged.set(name, await library.stage(open()));
      });
    }
  } catch (error) {
    for (const file of staged.values()) await library.discard(file);
    throw error;
  }

  // 3. Hand the messages to the archive.
  const zone = library.config.defaultTimezone;
  const missingMedia = [...wanted].filter((name) => !staged.has(name));
  const incoming = parsed.messages.map((m) => toIncoming(m, staged, zone, options.me));
  // Media named in the chat but not in the export counts as left out.
  for (const [i, m] of parsed.messages.entries()) {
    const message = incoming[i];
    if (message && m.attachments.some((name) => !staged.has(name))) message.omitted = true;
  }
  const participants = parsed.senders;
  // Media named twice is staged once; the archive stores it once and discards what is left.
  // What the chat has from a backup (under WhatsApp's ids) is not added a second time.
  let matched = 0;
  const result = await library.importChat(
    {
      service: "whatsapp",
      title,
      kind: participants.length > 2 ? "group" : "direct",
      participants,
      ...(options.me ? { me: options.me } : {}),
    },
    incoming,
    sourceId,
    {
      reconcile: (existing, wanted, gone) => {
        const folded = foldIntoExisting(existing, wanted, {
          ...(options.me ? { me: options.me } : { knowsMe: false }),
          gone,
        });
        matched = folded.matched;
        return folded.messages;
      },
    },
  );
  return {
    ...result,
    matched,
    title,
    messages: parsed.messages.length,
    attachments: staged.size,
    omitted: incoming.filter((m) => m.omitted).length,
    dateOrder: parsed.dateOrder,
    dateOrderGuessed: parsed.dateOrderGuessed,
    missingMedia,
  };
}

function toIncoming(
  m: ParsedMessage,
  staged: Map<string, StagedFile>,
  zone: string,
  me: string | undefined,
): IncomingMessage {
  const time = DateTime.fromObject(m.time, { zone });
  const message: IncomingMessage = {
    id: m.id,
    time: time.toISO({ suppressMilliseconds: true }) ?? "",
  };
  if (m.system) message.kind = "system";
  if (m.sender) message.sender = m.sender;
  if (me && m.sender === me) message.fromMe = true;
  if (m.text) message.text = m.text;
  if (m.omitted) message.omitted = true;
  const attachments = m.attachments.flatMap((name) => {
    const file = staged.get(name);
    return file ? [{ name, file, kind: attachmentKind(name) }] : [];
  });
  if (attachments.length > 0) message.attachments = attachments;
  return message;
}
