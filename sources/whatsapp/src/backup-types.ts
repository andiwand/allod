// What the Android and iPhone readers hand to the importer: chats and messages in one shape.

import type { AttachmentKind } from "@allod/messages-server";

export interface BackupChat {
  /** The reader's own handle for the chat (a row id). */
  key: number;
  /** The chat's WhatsApp id: "4366412345678@s.whatsapp.net", "1203…@g.us". */
  jid: string;
  title: string;
  kind: "direct" | "group";
}

export interface BackupMessage {
  /** WhatsApp's message key id (the same on Android and iPhone); a stand-in when it has none. */
  keyId: string;
  /** Milliseconds since 1970 (UTC). */
  ms: number;
  fromMe: boolean;
  /** Who sent it (not for the user's own messages): a name or "+number". */
  sender?: string;
  system?: boolean;
  text?: string;
  /** Media: `path` is the file on disk, missing when the backup lacks it. */
  media?: { path?: string; name: string; kind: AttachmentKind };
  /** Key id of the message this one replies to. */
  quotedKeyId?: string;
  /** Emoji put on it: by whom (a name or "+number", none for the user), and when. */
  reactions?: { emoji: string; fromMe: boolean; sender?: string; ms?: number }[];
}

export interface BackupReader {
  platform: "android" | "iphone";
  chats(): BackupChat[];
  messages(chat: BackupChat): Promise<BackupMessage[]>;
  close(): void;
}

/** "+4366412345678" for a phone jid, else the part before the "@". */
export function jidName(jid: string): string {
  const [user = "", server = ""] = jid.split("@");
  const number = user.split(":")[0] ?? user;
  if (/^\d{5,}$/.test(number) && (server === "s.whatsapp.net" || server === "c.us"))
    return `+${number}`;
  return number || jid;
}

/** Chats worth importing: people and groups, not status updates, broadcasts or channels. */
export function isChatJid(jid: string): boolean {
  const server = jid.split("@")[1] ?? "";
  return ["s.whatsapp.net", "c.us", "g.us", "lid"].includes(server) && !jid.startsWith("status@");
}

export const OSM = (lat: number, lon: number) =>
  `📍 https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}`;
