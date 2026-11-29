// The Messages archive on disk. See spec/messages.md.

import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DateTime } from "luxon";
import { parse, stringify } from "smol-toml";

export const CONFIG_FILE = "allod.toml";
export const CHAT_FILE = "chat.toml";
export const MESSAGES_FILE = "messages.jsonl";
export const MEDIA_DIR = "media";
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
  kind?: "direct" | "group";
  participants?: string[];
  me?: string;
}

export interface ChatImportResult {
  folder: string;
  added: number;
  existing: number;
  media: number;
  total: number;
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

function sortMessages(a: Message, b: Message): number {
  const ta = DateTime.fromISO(a.time).toMillis();
  const tb = DateTime.fromISO(b.time).toMillis();
  return ta - tb || a.id.localeCompare(b.id);
}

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
    return new MessageLibrary(root, config);
  }

  private readonly cache = new Map<
    string,
    { mtimeMs: number; size: number; messages: Message[] }
  >();

  /** The absolute folder of a chat, refusing anything outside the archive. */
  resolve(relative: string): string {
    const parts = relative.split("/").filter((p) => p !== "");
    if (
      parts.length === 0 ||
      parts.some((p) => p === ".." || p === "." || p.startsWith(".allod"))
    ) {
      throw new Error("path outside the archive");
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
    return result.sort((a, b) => (b.last?.time ?? "").localeCompare(a.last?.time ?? ""));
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
    return hits.sort((a, b) => b.message.time.localeCompare(a.message.time)).slice(0, limit);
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
    const base = safeName(chat.title);
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base}_${n}`;
      const dir = join(serviceDir, name);
      try {
        const info = parse(await readFile(join(dir, CHAT_FILE), "utf8")) as { title?: string };
        if (info.title === chat.title) return dir;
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

  async readMessages(folder: string): Promise<Message[]> {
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
   * Merges a chat into the archive: new messages are added, known ones (same id) kept as they
   * are, media stored once per content.
   */
  async importChat(
    chat: ChatInfo,
    incoming: IncomingMessage[],
    sourceId: string,
  ): Promise<ChatImportResult> {
    const folder = await this.chatFolder(chat);
    const mediaDir = join(folder, MEDIA_DIR);
    await mkdir(mediaDir, { recursive: true });

    const existing = await this.readMessages(folder);
    const byId = new Map(existing.map((m) => [m.id, m]));
    const mediaByHash = new Map<string, Attachment>();
    for (const m of existing) for (const a of m.attachments ?? []) mediaByHash.set(a.sha256, a);
    const mediaNames = new Set(await readdir(mediaDir));

    let added = 0;
    let media = 0;
    for (const message of incoming) {
      const known = byId.has(message.id);
      const attachments: Attachment[] = [];
      for (const a of message.attachments ?? []) {
        const stored = mediaByHash.get(a.file.sha256);
        if (stored || known) {
          await this.discard(a.file);
          if (stored) attachments.push(stored);
          continue;
        }
        const name = uniqueName(safeName(a.name), mediaNames);
        mediaNames.add(name);
        await rename(a.file.path, join(mediaDir, name));
        const attachment: Attachment = {
          file: `${MEDIA_DIR}/${name}`,
          sha256: a.file.sha256,
          size: a.file.size,
          kind: a.kind,
        };
        mediaByHash.set(a.file.sha256, attachment);
        attachments.push(attachment);
        media++;
      }
      if (known) continue;
      const { attachments: _staged, ...rest } = message;
      const stored: Message = attachments.length > 0 ? { ...rest, attachments } : rest;
      byId.set(stored.id, stored);
      added++;
    }

    const all = [...byId.values()].sort(sortMessages);
    await atomicWrite(
      join(folder, MESSAGES_FILE),
      all.map((m) => JSON.stringify(m)).join("\n") + (all.length > 0 ? "\n" : ""),
    );
    await this.writeChatInfo(folder, chat, sourceId);
    return { folder, added, existing: incoming.length - added, media, total: all.length };
  }

  private async writeChatInfo(folder: string, chat: ChatInfo, sourceId: string): Promise<void> {
    const path = join(folder, CHAT_FILE);
    let info: Record<string, unknown> = {};
    try {
      info = parse(await readFile(path, "utf8")) as Record<string, unknown>;
    } catch {}
    info.title = chat.title;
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
