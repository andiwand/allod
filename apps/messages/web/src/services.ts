// The messaging services Allod archives. A source adds a service by writing chats into
// <archive>/<service>/; anything not listed here still shows, with a neutral look.

export interface Service {
  id: string;
  name: string;
  color: string;
}

export const SERVICES: Record<string, Service> = {
  whatsapp: { id: "whatsapp", name: "WhatsApp", color: "#25a35a" },
  signal: { id: "signal", name: "Signal", color: "#3a76f0" },
  telegram: { id: "telegram", name: "Telegram", color: "#2aa3d8" },
  threema: { id: "threema", name: "Threema", color: "#3a3a3a" },
  imessage: { id: "imessage", name: "iMessage", color: "#34a6f5" },
  sms: { id: "sms", name: "SMS", color: "#6b7b8c" },
  messenger: { id: "messenger", name: "Messenger", color: "#7b5cf0" },
};

export function service(id: string): Service {
  return SERVICES[id] ?? { id, name: id.charAt(0).toUpperCase() + id.slice(1), color: "#7a6f60" };
}

export interface Attachment {
  file: string;
  sha256: string;
  size: number;
  kind: "image" | "video" | "audio" | "voice" | "sticker" | "document" | "other";
}

export interface Message {
  id: string;
  time: string;
  sender?: string;
  fromMe?: boolean;
  kind?: "system";
  text?: string;
  attachments?: Attachment[];
  omitted?: boolean;
  replyTo?: string;
  edited?: boolean;
  reactions?: { emoji: string; sender?: string; fromMe?: boolean; time?: string }[];
}

/** Reactions by emoji, in the order first given, with who gave each. */
export function reactionGroups(m: Message): { emoji: string; who: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const r of m.reactions ?? []) {
    const list = groups.get(r.emoji) ?? [];
    list.push(r.fromMe ? "You" : (r.sender ?? "Someone"));
    groups.set(r.emoji, list);
  }
  return [...groups].map(([emoji, who]) => ({ emoji, who }));
}

export interface ChatSummary {
  folder: string;
  service: string;
  title: string;
  kind?: "direct" | "group";
  participants: string[];
  me?: string;
  count: number;
  first?: string;
  last?: { time: string; sender?: string; text?: string; kind?: "system"; media: boolean };
  /** Kept encrypted on the server. */
  encrypted?: true;
  /** Encrypted, and not opened (the server holds no key for this session). */
  locked?: true;
}

export interface BlendedMessage extends Message {
  folder: string;
  service: string;
}

export interface Conversation {
  key: string;
  title: string;
  chats: string[];
  linked: boolean;
}

/** The cursor of a message in a blended timeline (as the server builds it). */
export const cursor = (m: BlendedMessage) =>
  `${String(Date.parse(m.time)).padStart(15, "0")}|${m.folder}|${m.id}`;

export interface SearchHit {
  folder: string;
  service: string;
  title: string;
  index: number;
  message: Message;
}

export const mediaUrl = (lib: number, folder: string, file: string) =>
  `/api/messages/${lib}/media?folder=${encodeURIComponent(folder)}&file=${encodeURIComponent(file)}`;
