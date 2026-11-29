// The Messages archive on disk. See spec/messages.md.

import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DateTime } from "luxon";
import { parse, stringify } from "smol-toml";

export const CONFIG_FILE = "allod.toml";
export const CHAT_FILE = "chat.toml";
export const MESSAGES_FILE = "messages.jsonl";
export const MEDIA_DIR = "media";
/** Fingerprints of deleted messages and media, one JSON object per line. Part of the data. */
export const DELETED_FILE = "deleted.jsonl";
const CACHE_DIR = ".allod";

export type AttachmentKind =
  | "image"
  | "video"
  | "audio"
  | "voice"
  | "sticker"
  | "document"
  | "other";

export interface Attachment {
  /** Path relative to the chat folder: media/<name>. */
  file: string;
  sha256: string;
  size: number;
  kind: AttachmentKind;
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
  /** Id of the message this one replies to (in the same chat). */
  replyTo?: string;
  edited?: boolean;
  /** Who the message was forwarded from. */
  forwardedFrom?: string;
}

export interface StagedFile {
  path: string;
  sha256: string;
  size: number;
}

/** A message as a source hands it over: media still staged, not yet in the chat folder. */
export interface IncomingMessage extends Omit<Message, "attachments"> {
  attachments?: { name: string; file: StagedFile; kind: AttachmentKind }[];
}

export interface ChatInfo {
  service: string;
  title: string;
  /** The chat's id at the service, if it has one: it finds the chat again after a rename. */
  id?: string;
  kind?: "direct" | "group";
  participants?: string[];
  me?: string;
}

export interface ChatImportResult {
  folder: string;
  added: number;
  /** Deleted before; their fingerprints kept them out. */
  deleted: number;
  existing: number;
  media: number;
  total: number;
}

export interface ImportOptions {
  /**
   * Sees the chat's messages before the merge and returns what to merge in place of the
   * incoming ones: a source uses it to drop (or fold into the existing message) what is already
   * there under another id, e.g. a backup's copy of a message imported from a chat export.
   * Staged media of messages it drops is discarded. A message it returns under a known id only
   * adds what that one lacks: its left-out media, or its reply.
   */
  reconcile?: (existing: Message[], incoming: IncomingMessage[]) => IncomingMessage[];
}

/** What a source reports per chat. */
export interface ChatReport extends ChatImportResult {
  title: string;
  messages: number;
  omitted: number;
}

export interface ChatSummary {
  /** Path of the chat folder relative to the archive: "whatsapp/Anna". */
  folder: string;
  service: string;
  title: string;
  kind?: "direct" | "group";
  participants: string[];
  me?: string;
  count: number;
  first?: string;
  last?: { time: string; sender?: string; text?: string; kind?: "system"; media: boolean };
}

export interface SearchHit {
  folder: string;
  service: string;
  title: string;
  index: number;
  message: Message;
}

/** A message in a blended view: which chat (and service) it comes from. */
export interface BlendedMessage extends Message {
  folder: string;
  service: string;
}

/** Chats shown as one: explicit links, or chats with the same name on several services. */
export interface Conversation {
  key: string;
  title: string;
  chats: string[];
  linked: boolean;
}

export const CONVERSATIONS_FILE = "conversations.toml";

const normalizeTitle = (t: string) =>
  t
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export interface MessagesConfig {
  defaultTimezone: string;
}

function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

// Characters not allowed in file names on Windows, macOS or Linux, and control characters.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what we remove
const UNSAFE = /[<>:"/\\|?*\u0000-\u001f]/g;

export function safeName(name: string): string {
  let s = name
    .normalize("NFC")
    .replace(UNSAFE, "_")
    .replace(/[. ]+$/, "")
    .trim();
  if (s === "" || s === "." || s === "..") s = "_";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = `_${s}`;
  return s.slice(0, 120);
}

/** A message id: 16 hex characters of a hash of what identifies the message at its source. */
export function messageId(...parts: (string | number | boolean)[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}

/** Milliseconds since 1970 as ISO 8601 with the offset `zone` has then. */
export function isoTime(ms: number, zone: string): string {
  return DateTime.fromMillis(ms, { zone }).toISO({ suppressMilliseconds: true }) ?? "";
}

/**
 * Milliseconds since 1970 of an ISO or SQL time ("2024-05-01 14:30:00"), read in `zone` when it
 * has no offset.
 */
export function parseTime(text: string, zone: string): number | undefined {
  const iso = DateTime.fromISO(text, { zone });
  const t = iso.isValid ? iso : DateTime.fromSQL(text, { zone });
  return t.isValid ? t.toMillis() : undefined;
}

export function attachmentKind(name: string): AttachmentKind {
  const lower = name.toLowerCase();
  if (/^ptt-|\.opus$/.test(lower)) return "voice";
  if (/^stk-|\.webp$/.test(lower)) return "sticker";
  if (/\.(jpe?g|png|gif|heic|heif|avif)$/.test(lower)) return "image";
  if (/\.(mp4|mov|3gp|m4v|webm|mkv)$/.test(lower)) return "video";
  if (/\.(m4a|mp3|aac|ogg|wav|amr)$/.test(lower)) return "audio";
  if (/\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp|txt|csv|zip|vcf)$/.test(lower)) return "document";
  return "other";
}

/** Messages by time, then id (as messages.jsonl keeps them); each time parsed once. */
function sortMessages(messages: Message[]): Message[] {
  const at = new Map(messages.map((m) => [m, Date.parse(m.time)]));
  return messages.sort(
    (a, b) => (at.get(a) ?? 0) - (at.get(b) ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** Newest first by an ISO time with any offset. */
const newestFirst = (a: string | undefined, b: string | undefined) =>
  (b ? Date.parse(b) : 0) - (a ? Date.parse(a) : 0);

export class MessageLibrary {
  readonly root: string;
  readonly config: MessagesConfig;

  private constructor(root: string, config: MessagesConfig) {
    this.root = root;
    this.config = config;
  }

  /** Opens (and if needed creates) the archive at `root`. */
  static async open(root: string): Promise<MessageLibrary> {
    await mkdir(join(root, CACHE_DIR, "tmp"), { recursive: true });
    const path = join(root, CONFIG_FILE);
    let config: MessagesConfig = { defaultTimezone: systemTimezone() };
    try {
      const raw = parse(await readFile(path, "utf8")) as {
        layout?: { default_timezone?: unknown };
      };
      const zone = raw.layout?.default_timezone;
      if (typeof zone === "string") {
        if (!DateTime.local().setZone(zone).isValid) {
          throw new Error(`${path}: layout.default_timezone: unknown zone "${zone}"`);
        }
        config = { defaultTimezone: zone };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await writeFile(
        path,
        `# Allod Messages archive. See spec/messages.md.\n\n${stringify({ layout: { default_timezone: config.defaultTimezone } })}\n`,
        { flag: "wx" },
      );
    }
    const library = new MessageLibrary(root, config);
    await library.loadDeleted();
    return library;
  }

  private writes: Promise<unknown> = Promise.resolve();

  /** Changes run one at a time: an import and a deletion must not overwrite each other. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writes.then(work, work);
    this.writes = run.catch(() => {});
    return run;
  }

  private readonly deletedIds = new Set<string>();
  private readonly deletedMedia = new Set<string>();

  private async loadDeleted(): Promise<void> {
    let text = "";
    try {
      text = await readFile(join(this.root, DELETED_FILE), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as { message?: string; sha256?: string };
        if (e.message) this.deletedIds.add(e.message);
        if (e.sha256) this.deletedMedia.add(e.sha256);
      } catch {}
    }
  }

  private async remember(
    entries: { message?: string; sha256?: string; chat: string }[],
  ): Promise<void> {
    if (entries.length === 0) return;
    const at = DateTime.now().toISO();
    await appendFile(
      join(this.root, DELETED_FILE),
      `${entries.map((e) => JSON.stringify({ ...e, deletedAt: at })).join("\n")}\n`,
    );
    for (const e of entries) {
      if (e.message) this.deletedIds.add(e.message);
      if (e.sha256) this.deletedMedia.add(e.sha256);
    }
  }

  /**
   * Deletes messages for good: they and their media (unless another message uses it) leave the
   * chat; their fingerprints stay in deleted.jsonl so no later export brings them back.
   */
  deleteMessages(folder: string, ids: string[]): Promise<number> {
    return this.exclusive(async () => {
      const dir = this.resolve(folder);
      const all = await this.readMessages(dir);
      const remove = new Set(ids);
      const gone = all.filter((m) => remove.has(m.id));
      if (gone.length === 0) return 0;
      const kept = all.filter((m) => !remove.has(m.id));
      const stillUsed = new Set(kept.flatMap((m) => (m.attachments ?? []).map((a) => a.sha256)));
      const entries: { message?: string; sha256?: string; chat: string }[] = [];
      const removed = new Set<string>();
      for (const m of gone) {
        entries.push({ message: m.id, chat: folder });
        for (const a of m.attachments ?? []) {
          // Media another message still shows stays, and so may come in again.
          if (stillUsed.has(a.sha256) || removed.has(a.sha256)) continue;
          removed.add(a.sha256);
          entries.push({ sha256: a.sha256, chat: folder });
          await rm(join(dir, a.file), { force: true });
        }
      }
      await this.remember(entries);
      await atomicWrite(
        join(dir, MESSAGES_FILE),
        kept.map((m) => JSON.stringify(m)).join("\n") + (kept.length > 0 ? "\n" : ""),
      );
      this.cache.delete(join(dir, MESSAGES_FILE));
      return gone.length;
    });
  }

  /** Deletes a whole chat for good, keeping only the fingerprints of its messages and media. */
  deleteChat(folder: string): Promise<number> {
    return this.exclusive(async () => {
      const dir = this.resolve(folder);
      const all = await this.readMessages(dir);
      const media = new Set(all.flatMap((m) => (m.attachments ?? []).map((a) => a.sha256)));
      await this.remember([
        ...all.map((m) => ({ message: m.id, chat: folder })),
        ...[...media].map((sha256) => ({ sha256, chat: folder })),
      ]);
      await rm(dir, { recursive: true, force: true });
      this.cache.delete(join(dir, MESSAGES_FILE));
      return all.length;
    });
  }

  /** Says who the user is in a chat (written to chat.toml), so their messages show as theirs. */
  setMe(folder: string, me: string | null): Promise<void> {
    return this.exclusive(async () => {
      const path = join(this.resolve(folder), CHAT_FILE);
      const info = parse(await readFile(path, "utf8")) as Record<string, unknown>;
      if (me) info.me = me;
      else delete info.me;
      await atomicWrite(path, `${stringify(info)}\n`);
    });
  }

  private readonly cache = new Map<
    string,
    { mtimeMs: number; size: number; messages: Message[] }
  >();

  /** The absolute folder of a chat ("whatsapp/Anna"), refusing anything else. */
  resolve(folder: string): string {
    const parts = folder.split("/").filter((p) => p !== "");
    if (
      parts.length !== 2 ||
      parts[0]?.startsWith(".") ||
      parts.some((p) => p === "." || p === ".." || /[\\\0]/.test(p))
    ) {
      throw new Error(`not a chat folder: ${folder}`);
    }
    return join(this.root, ...parts);
  }

  /** Every chat in the archive, the most recently active first. */
  async chats(): Promise<ChatSummary[]> {
    const result: ChatSummary[] = [];
    const services = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    for (const service of services) {
      if (!service.isDirectory() || service.name.startsWith(".")) continue;
      const chats = await readdir(join(this.root, service.name), { withFileTypes: true });
      for (const chat of chats) {
        if (!chat.isDirectory()) continue;
        const folder = `${service.name}/${chat.name}`;
        let info: Record<string, unknown>;
        try {
          info = parse(await readFile(join(this.root, folder, CHAT_FILE), "utf8")) as Record<
            string,
            unknown
          >;
        } catch {
          continue;
        }
        const messages = await this.chatMessages(folder);
        const last = messages.at(-1);
        const summary: ChatSummary = {
          folder,
          service: typeof info.service === "string" ? info.service : service.name,
          title: typeof info.title === "string" ? info.title : chat.name,
          participants: Array.isArray(info.participants) ? (info.participants as string[]) : [],
          count: messages.length,
        };
        if (info.kind === "direct" || info.kind === "group") summary.kind = info.kind;
        if (typeof info.me === "string") summary.me = info.me;
        if (messages[0]) summary.first = messages[0].time;
        if (last) {
          summary.last = { time: last.time, media: (last.attachments?.length ?? 0) > 0 };
          if (last.sender) summary.last.sender = last.sender;
          if (last.text) summary.last.text = last.text.slice(0, 200);
          if (last.kind) summary.last.kind = last.kind;
        }
        result.push(summary);
      }
    }
    return result.sort((a, b) => newestFirst(a.last?.time, b.last?.time));
  }

  /** The messages of a chat, oldest first; read once and kept while the file is unchanged. */
  async chatMessages(folder: string): Promise<Message[]> {
    const dir = this.resolve(folder);
    const path = join(dir, MESSAGES_FILE);
    let info: { mtimeMs: number; size: number };
    try {
      info = await stat(path);
    } catch {
      return [];
    }
    const cached = this.cache.get(path);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return cached.messages;
    }
    const messages = await this.readMessages(dir);
    this.cache.set(path, { mtimeMs: info.mtimeMs, size: info.size, messages });
    return messages;
  }

  private async readConversationFile(): Promise<{
    groups: { title: string; chats: string[] }[];
    separate: string[];
  }> {
    try {
      const raw = parse(await readFile(join(this.root, CONVERSATIONS_FILE), "utf8")) as {
        conversation?: { title?: string; chats?: string[] }[];
        separate?: string[];
      };
      return {
        groups: (raw.conversation ?? [])
          .filter((g) => Array.isArray(g.chats))
          .map((g) => ({ title: String(g.title ?? ""), chats: (g.chats ?? []).map(String) })),
        separate: (raw.separate ?? []).map(String),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { groups: [], separate: [] };
      throw error;
    }
  }

  private async writeConversationFile(data: {
    groups: { title: string; chats: string[] }[];
    separate: string[];
  }) {
    const groups = data.groups.filter((g) => g.chats.length > 1);
    const out: Record<string, unknown> = {};
    if (groups.length) out.conversation = groups;
    if (data.separate.length) out.separate = [...new Set(data.separate)].sort();
    await atomicWrite(
      join(this.root, CONVERSATIONS_FILE),
      `# Chats shown as one conversation, and chats never blended. See spec/messages.md.\n\n${stringify(out)}\n`,
    );
  }

  /**
   * Groups chats into conversations: the explicit links of conversations.toml first, then chats
   * with the same name on different services, except those marked separate.
   */
  async conversations(chats?: ChatSummary[]): Promise<Conversation[]> {
    const all = chats ?? (await this.chats());
    const known = new Set(all.map((c) => c.folder));
    const file = await this.readConversationFile();
    const taken = new Set<string>();
    const out: Conversation[] = [];
    for (const g of file.groups) {
      const present = g.chats.filter((f) => known.has(f) && !taken.has(f));
      if (present.length === 0) continue;
      for (const f of present) taken.add(f);
      out.push({
        key: present.join("|"),
        title: g.title || all.find((c) => c.folder === present[0])?.title || "",
        chats: present,
        linked: true,
      });
    }
    const separate = new Set(file.separate);
    const byTitle = new Map<string, ChatSummary[]>();
    for (const c of all) {
      if (taken.has(c.folder)) continue;
      const key = separate.has(c.folder)
        ? `\u0000${c.folder}`
        : `${c.kind ?? "direct"}:${normalizeTitle(c.title) || c.title}`;
      byTitle.set(key, [...(byTitle.get(key) ?? []), c]);
    }
    for (const group of byTitle.values()) {
      // Blend only across services: two chats of the same service with one name are two chats.
      const services = new Set(group.map((c) => c.service));
      const sets = services.size === group.length ? [group] : group.map((c) => [c]);
      for (const set of sets) {
        out.push({
          key: set.map((c) => c.folder).join("|"),
          title: set[0]?.title ?? "",
          chats: set.map((c) => c.folder),
          linked: false,
        });
      }
    }
    const last = new Map(all.map((c) => [c.folder, c.last?.time ? Date.parse(c.last.time) : 0]));
    const newest = (c: Conversation) => Math.max(...c.chats.map((f) => last.get(f) ?? 0));
    return out.sort((a, b) => newest(b) - newest(a));
  }

  /** Shows chats as one conversation from now on. */
  linkChats(chats: string[], title?: string): Promise<void> {
    return this.exclusive(async () => {
      const file = await this.readConversationFile();
      const set = new Set(chats);
      const groups = file.groups
        .map((g) => ({ ...g, chats: g.chats.filter((c) => !set.has(c)) }))
        .filter((g) => g.chats.length > 0);
      groups.push({ title: title ?? "", chats });
      await this.writeConversationFile({
        groups,
        separate: file.separate.filter((c) => !set.has(c)),
      });
    });
  }

  /** Takes a chat out of its conversation and keeps it on its own. */
  separateChat(chat: string): Promise<void> {
    return this.exclusive(async () => {
      const file = await this.readConversationFile();
      const groups = file.groups.map((g) => ({ ...g, chats: g.chats.filter((c) => c !== chat) }));
      await this.writeConversationFile({ groups, separate: [...file.separate, chat] });
    });
  }

  /**
   * Messages of several chats as one timeline, a page at a time. `before` and `after` are
   * cursors (see `cursor`) of the oldest and newest message the client has; `around` a time to
   * centre on (for search hits); none of them: the newest page.
   */
  async blend(
    folders: string[],
    options: { before?: string; after?: string; around?: string; limit?: number } = {},
  ): Promise<{ messages: BlendedMessage[]; older: boolean; newer: boolean }> {
    const limit = Math.max(1, Math.min(options.limit ?? 200, 1000));
    const all: { key: string; message: BlendedMessage }[] = [];
    for (const folder of [...new Set(folders)]) {
      const info = parse(await readFile(join(this.resolve(folder), CHAT_FILE), "utf8")) as {
        service?: string;
      };
      const service =
        typeof info.service === "string" ? info.service : (folder.split("/")[0] ?? "");
      for (const m of await this.chatMessages(folder)) {
        const message = { ...m, folder, service };
        all.push({ key: MessageLibrary.cursor(message), message });
      }
    }
    // Plain string order, the same the cursors are compared with.
    all.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const firstAtOrAfter = (key: string) => {
      let lo = 0;
      let hi = all.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((all[mid] as { key: string }).key < key) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    let start: number;
    let end: number;
    if (options.after) {
      start = firstAtOrAfter(`${options.after}\u0000`);
      end = Math.min(all.length, start + limit);
    } else {
      if (options.around) {
        const at = firstAtOrAfter(String(Date.parse(options.around)).padStart(15, "0"));
        end = Math.min(all.length, at + Math.floor(limit / 2));
      } else if (options.before) end = firstAtOrAfter(options.before);
      else end = all.length;
      start = Math.max(0, end - limit);
      if (options.around) end = Math.min(all.length, start + limit);
    }
    return {
      messages: all.slice(start, end).map((e) => e.message),
      older: start > 0,
      newer: end < all.length,
    };
  }

  /** The cursor of a blended message, for `blend({ before })` and `blend({ after })`. */
  static cursor(m: { time: string; folder: string; id: string }): string {
    return `${String(Date.parse(m.time)).padStart(15, "0")}|${m.folder}|${m.id}`;
  }

  /** Messages whose text or sender contains all words of the query, newest first. */
  async search(query: string, limit = 100): Promise<SearchHit[]> {
    const words = query
      .toLocaleLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 0);
    if (words.length === 0) return [];
    const hits: SearchHit[] = [];
    for (const chat of await this.chats()) {
      const messages = await this.chatMessages(chat.folder);
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i] as Message;
        const hay = `${m.sender ?? ""} ${m.text ?? ""}`.toLocaleLowerCase();
        if (words.every((w) => hay.includes(w))) {
          hits.push({
            folder: chat.folder,
            service: chat.service,
            title: chat.title,
            index: i,
            message: m,
          });
        }
      }
    }
    return hits.sort((a, b) => newestFirst(a.message.time, b.message.time)).slice(0, limit);
  }

  /** Writes a stream to the archive's temporary folder, hashing it on the way. */
  async stage(stream: Readable): Promise<StagedFile> {
    const path = join(this.root, CACHE_DIR, "tmp", randomUUID());
    const hash = createHash("sha256");
    let size = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        size += chunk.length;
        done(null, chunk);
      },
    });
    try {
      await pipeline(stream, counter, createWriteStream(path));
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    return { path, sha256: hash.digest("hex"), size };
  }

  async discard(file: StagedFile): Promise<void> {
    await rm(file.path, { force: true });
  }

  /** The folder of a chat: an existing one with this title and service, or a new one. */
  private async chatFolder(chat: ChatInfo): Promise<string> {
    const serviceDir = join(this.root, safeName(chat.service));
    await mkdir(serviceDir, { recursive: true });
    const readInfo = async (dir: string) =>
      parse(await readFile(join(dir, CHAT_FILE), "utf8")) as { title?: string; id?: string };
    if (chat.id) {
      for (const entry of await readdir(serviceDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const info = await readInfo(join(serviceDir, entry.name)).catch(() => undefined);
        if (info?.id === chat.id) return join(serviceDir, entry.name);
      }
    }
    const base = safeName(chat.title);
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base}_${n}`;
      const dir = join(serviceDir, name);
      try {
        const info = await readInfo(dir);
        if (info.title === chat.title && (!chat.id || !info.id)) return dir;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const exists = await readdir(dir).then(
          () => true,
          () => false,
        );
        if (!exists) return dir;
      }
    }
  }

  private async readMessages(folder: string): Promise<Message[]> {
    try {
      const text = await readFile(join(folder, MESSAGES_FILE), "utf8");
      return text
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as Message);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  /**
   * Which messages of a chat a new import can't change (there with their media, or deleted): a
   * source need not read or stage their media again.
   */
  async complete(chat: ChatInfo): Promise<(id: string) => boolean> {
    const there = new Set<string>();
    for (const m of await this.readMessages(await this.chatFolder(chat)))
      if (!m.omitted) there.add(m.id);
    return (id) => there.has(id) || this.deletedIds.has(id);
  }

  /**
   * Merges a chat into the archive: new messages are added, known ones (same id) kept as they
   * are, media stored once per content.
   */
  importChat(
    chat: ChatInfo,
    incoming: IncomingMessage[],
    sourceId: string,
    options: ImportOptions = {},
  ): Promise<ChatImportResult> {
    return this.exclusive(async () => {
      // Staged files can be shared by several messages: whatever wasn't moved in is discarded at
      // the end, also when the import fails.
      const moved = new Set<string>();
      try {
        return await this.merge(chat, incoming, sourceId, moved, options);
      } finally {
        for (const m of incoming) {
          for (const a of m.attachments ?? []) {
            if (!moved.has(a.file.path)) await this.discard(a.file);
          }
        }
      }
    });
  }

  private async merge(
    chat: ChatInfo,
    incoming: IncomingMessage[],
    sourceId: string,
    moved: Set<string>,
    options: ImportOptions,
  ): Promise<ChatImportResult> {
    // Messages the user deleted stay out; so does their media.
    let wanted = incoming
      .filter((m) => !this.deletedIds.has(m.id))
      .map((m) =>
        m.attachments?.some((a) => this.deletedMedia.has(a.file.sha256))
          ? {
              ...m,
              attachments: m.attachments.filter((a) => !this.deletedMedia.has(a.file.sha256)),
            }
          : m,
      );
    const deleted = incoming.length - wanted.length;
    const folder = await this.chatFolder(chat);
    if (wanted.length === 0) {
      const exists = await stat(folder).then(
        () => true,
        () => false,
      );
      if (!exists) return { folder, added: 0, deleted, existing: 0, media: 0, total: 0 };
    }
    const mediaDir = join(folder, MEDIA_DIR);
    await mkdir(mediaDir, { recursive: true });
    // chat.toml first: a folder without one would not be found again after a failure here, and
    // the next run would make a second folder ("Anna_2").
    await this.writeChatInfo(folder, chat, sourceId);

    const byId = new Map((await this.readMessages(folder)).map((m) => [m.id, m]));
    if (options.reconcile) wanted = options.reconcile([...byId.values()], wanted);
    const mediaByHash = new Map<string, Attachment>();
    for (const m of byId.values())
      for (const a of m.attachments ?? []) mediaByHash.set(a.sha256, a);
    const mediaNames = new Set(await readdir(mediaDir));

    let added = 0;
    let media = 0;
    for (const message of wanted) {
      const old = byId.get(message.id);
      // A known message stays as it is, unless the export it came from lacked its media (or
      // the reply, which a backup knows and an export doesn't).
      if (old && !(old.omitted && message.attachments?.length)) {
        if (message.replyTo && !old.replyTo) byId.set(old.id, { ...old, replyTo: message.replyTo });
        continue;
      }
      const attachments: Attachment[] = [...(old?.attachments ?? [])];
      for (const a of message.attachments ?? []) {
        let stored = mediaByHash.get(a.file.sha256);
        if (!stored) {
          const name = uniqueName(safeName(a.name), mediaNames);
          mediaNames.add(name);
          await rename(a.file.path, join(mediaDir, name));
          moved.add(a.file.path);
          stored = {
            file: `${MEDIA_DIR}/${name}`,
            sha256: a.file.sha256,
            size: a.file.size,
            kind: a.kind,
          };
          mediaByHash.set(a.file.sha256, stored);
          media++;
        }
        const sha256 = stored.sha256;
        if (!attachments.some((x) => x.sha256 === sha256)) attachments.push(stored);
      }
      const { attachments: _staged, ...rest } = message;
      byId.set(message.id, attachments.length > 0 ? { ...rest, attachments } : rest);
      if (!old) added++;
    }

    const all = sortMessages([...byId.values()]);
    await atomicWrite(
      join(folder, MESSAGES_FILE),
      all.map((m) => JSON.stringify(m)).join("\n") + (all.length > 0 ? "\n" : ""),
    );
    return { folder, added, deleted, existing: wanted.length - added, media, total: all.length };
  }

  private async writeChatInfo(folder: string, chat: ChatInfo, sourceId: string): Promise<void> {
    const path = join(folder, CHAT_FILE);
    let info: Record<string, unknown> = {};
    try {
      info = parse(await readFile(path, "utf8")) as Record<string, unknown>;
    } catch {}
    info.title = chat.title;
    if (chat.id) info.id = chat.id;
    info.service = chat.service;
    if (chat.kind) info.kind = chat.kind;
    const participants = new Set<string>([
      ...((info.participants as string[] | undefined) ?? []),
      ...(chat.participants ?? []),
    ]);
    if (participants.size > 0) info.participants = [...participants].sort();
    if (chat.me) info.me = chat.me;
    const sources = (info.sources as Record<string, { imported?: string[] }> | undefined) ?? {};
    const source = sources[sourceId] ?? {};
    source.imported = [...(source.imported ?? []), DateTime.now().toISO() ?? ""];
    sources[sourceId] = source;
    info.sources = sources;
    await atomicWrite(path, `${stringify(info)}\n`);
  }
}

function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; ; n++) {
    const candidate = `${stem}_${n}${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
}

async function atomicWrite(path: string, content: string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, content);
  await rename(tmp, path);
}
