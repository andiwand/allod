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
import { join, relative, sep } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { readRecipients } from "@allod/seal/node";
import { DateTime } from "luxon";
import { parse, stringify } from "smol-toml";
import {
  type Batch,
  isSealedChat,
  locator,
  type OpenedChat,
  openChat,
  readIds,
  readMediaList,
  rewriteChat,
  sealMedia,
  writeBatch,
} from "./sealed.ts";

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
  /** Its name as it came (an encrypted chat's media is stored as media/<id>.age). */
  name?: string;
}

/** An emoji someone put on a message. */
export interface Reaction {
  emoji: string;
  /** Who: a name or number as the service shows it. */
  sender?: string;
  fromMe?: boolean;
  /** When, ISO 8601, if known. */
  time?: string;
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
  /** Emoji people put on it, as the newest import knew them. */
  reactions?: Reaction[];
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
   * adds what that one lacks: its left-out media, or its reply; its reactions replace those
   * there (the newer backup knows them best).
   */
  reconcile?: (
    existing: Message[],
    incoming: IncomingMessage[],
    /** Messages deleted from the chat, as tombstones: what matches one stays out. */
    gone: Tombstone[],
  ) => IncomingMessage[];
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
  /** Kept encrypted. */
  encrypted?: true;
  /** Encrypted and not opened (no key): only that it is there, and how many messages. */
  locked?: true;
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

/**
 * What a deleted message was like, without what it said: so that the same message coming in
 * again under another id (a WhatsApp backup after an export) stays out. Its minute and side,
 * whether it had media, and hashes of its text and sender (see "Deleting" in spec/messages.md).
 */
export interface Tombstone {
  id: string;
  /** Minutes since 1970. */
  minute: number;
  fromMe?: true;
  system?: true;
  media?: true;
  /** A hash of the normalized text (see textHash); none for an empty text. */
  text?: string;
  /** A hash of the normalized sender name. */
  sender?: string;
}

interface DeletedLine {
  message?: string;
  sha256?: string;
  chat: string;
  like?: Omit<Tombstone, "id">;
}

/** Text as the export and the backup both show it: no direction marks, single spaces. */
export const normalizeText = (text: string | undefined) =>
  (text ?? "")
    .normalize("NFC")
    .replace(/[\u200e\u200f\u202a-\u202e]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** A short hash of a normalized text or name, for matching without keeping it. */
export const textHash = (text: string) =>
  createHash("sha256").update(`allod-tombstone\0${text}`).digest("hex").slice(0, 16);

function likeOf(m: Message): Omit<Tombstone, "id"> {
  const text = normalizeText(m.text);
  return {
    minute: Math.floor(Date.parse(m.time) / 60_000),
    ...(m.fromMe ? { fromMe: true as const } : {}),
    ...(m.kind === "system" ? { system: true as const } : {}),
    ...(m.attachments?.length || m.omitted ? { media: true as const } : {}),
    ...(text ? { text: textHash(text) } : {}),
    ...(m.sender ? { sender: textHash(normalizeText(m.sender).toLowerCase()) } : {}),
  };
}

/** An encrypted chat, and no key that opens it. */
export class MessagesLocked extends Error {
  constructor() {
    super("this chat is encrypted; unlock (decrypting on the server) to read it");
  }
}

/**
 * Where a library keeps what its list of chats was made of, outside the archive (the server's
 * config disk): each plain chat's summary, with the sizes and times of its files then.
 */
export interface SummaryStore {
  load(): Record<string, { stamp: string; summary: ChatSummary }>;
  save(all: Record<string, { stamp: string; summary: ChatSummary }>): void;
}

export class MessageLibrary {
  readonly root: string;
  readonly config: MessagesConfig;
  /** Whether what comes in is encrypted (`[encryption] everything` in allod.toml). */
  encrypts = false;
  /**
   * The key that names encrypted chats' folders (the server's, kept outside the archive), so an
   * import finds a chat again without reading it.
   */
  private readonly lookupKey: Uint8Array | undefined;
  /**
   * Plain chats' summaries by folder, with their files' sizes and times: the list after a restart
   * looks at those (a stat each), not at every message of every chat.
   */
  private readonly summaries = new Map<string, { stamp: string; summary: ChatSummary }>();
  private readonly summaryStore: SummaryStore | undefined;

  private constructor(
    root: string,
    config: MessagesConfig,
    lookupKey?: Uint8Array,
    summaryStore?: SummaryStore,
  ) {
    this.root = root;
    this.config = config;
    this.lookupKey = lookupKey;
    this.summaryStore = summaryStore;
    try {
      for (const [folder, known] of Object.entries(summaryStore?.load() ?? {}))
        if (typeof known?.stamp === "string" && known.summary) this.summaries.set(folder, known);
    } catch {}
  }

  /** Opens (and if needed creates) the archive at `root`. */
  static async open(
    root: string,
    options: { lookupKey?: Uint8Array; summaries?: SummaryStore } = {},
  ): Promise<MessageLibrary> {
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
    const library = new MessageLibrary(root, config, options.lookupKey, options.summaries);
    await library.loadDeleted();
    const raw = parse(await readFile(path, "utf8").catch(() => "")) as {
      encryption?: { everything?: unknown };
    };
    library.encrypts = raw.encryption?.everything === true;
    return library;
  }

  // ---------- encryption ----------

  /** Turns "encrypt what comes in" on or off. */
  async setEncryption(on: boolean): Promise<void> {
    const path = join(this.root, CONFIG_FILE);
    const raw = parse(await readFile(path, "utf8").catch(() => "")) as Record<string, unknown>;
    const section =
      typeof raw.encryption === "object" && raw.encryption !== null
        ? (raw.encryption as Record<string, unknown>)
        : {};
    section.everything = on;
    raw.encryption = section;
    await atomicWrite(
      path,
      `# Allod Messages archive. See spec/messages.md.\n\n${stringify(raw)}\n`,
    );
    this.encrypts = on;
  }

  /** Who the archive's chats are encrypted for. */
  async recipients(): Promise<string[]> {
    return (await readRecipients(this.root)).map((r) => r.recipient);
  }

  private async recipientsOrFail(): Promise<string[]> {
    const r = await this.recipients();
    if (!r.length) throw new Error("this archive encrypts, but nobody to encrypt for is set up");
    return r;
  }

  /** Encrypted chats opened, kept while their batches don't change; per key that opened them. */
  private readonly opened = new Map<
    string,
    { stamp: string; allowed: Set<string>; chat: OpenedChat }
  >();

  /** An encrypted chat, opened with a key (each key is checked once by decrypting). */
  private async openSealed(dir: string, identity: string | undefined): Promise<OpenedChat> {
    if (!identity) throw new MessagesLocked();
    const names = (await readdir(join(dir, "batches")).catch(() => [] as string[])).sort();
    const stamp = names.join("|");
    const who = createHash("sha256").update(identity).digest("hex");
    const hit = this.opened.get(dir);
    if (hit && hit.stamp === stamp && hit.allowed.has(who)) return hit.chat;
    let chat: OpenedChat;
    try {
      chat = await openChat(dir, identity);
    } catch {
      throw new MessagesLocked();
    }
    const allowed = hit && hit.stamp === stamp ? hit.allowed : new Set<string>();
    allowed.add(who);
    this.opened.set(dir, { stamp, allowed, chat });
    return chat;
  }

  /** Forgets every chat opened with a key (when a key is forgotten). */
  lock(): void {
    this.opened.clear();
  }

  /** How many chats are encrypted, and how many not. */
  async sealedCount(): Promise<{ encrypted: number; plain: number }> {
    let encrypted = 0;
    let plain = 0;
    for (const folder of await this.chatFolders()) {
      if (await isSealedChat(join(this.root, folder))) encrypted++;
      else plain++;
    }
    return { encrypted, plain };
  }

  /** Every chat folder ("whatsapp/Anna"), plain or encrypted. */
  private async chatFolders(): Promise<string[]> {
    const out: string[] = [];
    const services = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    for (const service of services) {
      if (!service.isDirectory() || service.name.startsWith(".")) continue;
      const chats = await readdir(join(this.root, service.name), { withFileTypes: true }).catch(
        () => [],
      );
      for (const chat of chats) if (chat.isDirectory()) out.push(`${service.name}/${chat.name}`);
    }
    return out;
  }

  /** The folder an encrypted chat has (or would have). */
  private sealedDir(chat: { service: string; id?: string; title: string }): string | undefined {
    if (!this.lookupKey) return undefined;
    return join(this.root, safeName(chat.service), locator(this.lookupKey, chat));
  }

  /**
   * Encrypts every plain chat (when the archive starts to encrypt): its messages into a batch,
   * its media one by one, then the plain folder goes. Returns how many chats.
   */
  encryptExisting(onProgress?: (done: number, total: number) => void): Promise<number> {
    return this.exclusive(async () => {
      const recipients = await this.recipientsOrFail();
      const plain: string[] = [];
      for (const f of await this.chatFolders())
        if (!(await isSealedChat(join(this.root, f)))) plain.push(f);
      let done = 0;
      const renamed = new Map<string, string>();
      for (const folder of plain) {
        const dir = join(this.root, folder);
        let info: Record<string, unknown>;
        try {
          info = parse(await readFile(join(dir, CHAT_FILE), "utf8")) as Record<string, unknown>;
        } catch {
          continue;
        }
        const chat: ChatInfo = {
          service:
            typeof info.service === "string" ? info.service : (folder.split("/")[0] as string),
          title: typeof info.title === "string" ? info.title : (folder.split("/")[1] as string),
          ...(typeof info.id === "string" ? { id: info.id } : {}),
        };
        const target = this.sealedDir(chat);
        if (!target) throw new Error("no key to name encrypted chats with");
        const messages = await this.readMessages(dir);
        const known = await readMediaList(target);
        const media: { sha256: string; file: string }[] = [];
        const sealed = new Map<string, string>();
        const out: Message[] = [];
        for (const m of messages) {
          const attachments: Attachment[] = [];
          for (const a of m.attachments ?? []) {
            let file = known.get(a.sha256) ?? sealed.get(a.sha256);
            if (!file) {
              const source = join(dir, a.file);
              if (!(await stat(source).catch(() => undefined))) continue;
              file = await sealMedia(target, recipients, source);
              sealed.set(a.sha256, file);
              media.push({ sha256: a.sha256, file });
            }
            attachments.push({ ...a, file, name: a.name ?? a.file.split("/").at(-1) ?? "" });
          }
          const { attachments: _was, ...rest } = m;
          out.push(attachments.length ? { ...rest, attachments } : rest);
        }
        const batch: Batch = {
          info: {
            title: chat.title,
            service: chat.service,
            ...(chat.id ? { id: chat.id } : {}),
            ...(info.kind === "direct" || info.kind === "group" ? { kind: info.kind } : {}),
            ...(Array.isArray(info.participants)
              ? { participants: (info.participants as unknown[]).map(String) }
              : {}),
            ...(typeof info.me === "string" ? { me: info.me } : {}),
          },
          messages: out,
        };
        await writeBatch(target, recipients, batch, media);
        await rm(dir, { recursive: true, force: true });
        this.cache.delete(join(dir, MESSAGES_FILE));
        renamed.set(folder, `${folder.split("/")[0]}/${target.split(/[\\/]/).at(-1)}`);
        done++;
        onProgress?.(done, plain.length);
      }
      // Conversations that named the plain folders name the encrypted ones.
      if (renamed.size) {
        const file = await this.readConversationFile();
        const swap = (f: string) => renamed.get(f) ?? f;
        await this.writeConversationFile({
          // A conversation's own title could be a name: it goes for those encrypted.
          groups: file.groups.map((g) =>
            g.chats.some((c) => renamed.has(c))
              ? { title: "", chats: g.chats.map(swap) }
              : { ...g, chats: g.chats.map(swap) },
          ),
          separate: file.separate.map(swap),
        });
      }
      return done;
    });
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
  /** What deleted messages were like, by chat folder (see Tombstone). */
  private readonly tombstones = new Map<string, Tombstone[]>();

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
        const e = JSON.parse(line) as DeletedLine;
        if (e.message) this.deletedIds.add(e.message);
        if (e.sha256) this.deletedMedia.add(e.sha256);
        if (e.message && e.like) this.addTombstone(e.chat, { id: e.message, ...e.like });
      } catch {}
    }
  }

  private addTombstone(chat: string, t: Tombstone): void {
    const list = this.tombstones.get(chat) ?? [];
    list.push(t);
    this.tombstones.set(chat, list);
  }

  private async remember(entries: DeletedLine[]): Promise<void> {
    if (entries.length === 0) return;
    const at = DateTime.now().toISO();
    await appendFile(
      join(this.root, DELETED_FILE),
      `${entries.map((e) => JSON.stringify({ ...e, deletedAt: at })).join("\n")}\n`,
    );
    for (const e of entries) {
      if (e.message) this.deletedIds.add(e.message);
      if (e.sha256) this.deletedMedia.add(e.sha256);
      if (e.message && e.like) this.addTombstone(e.chat, { id: e.message, ...e.like });
    }
  }

  /**
   * Deletes messages for good: they and their media (unless another message uses it) leave the
   * chat; their fingerprints stay in deleted.jsonl so no later export brings them back.
   */
  deleteMessages(folder: string, ids: string[], identity?: string): Promise<number> {
    return this.exclusive(async () => {
      const dir = this.resolve(folder);
      if (await isSealedChat(dir)) return this.deleteSealed(folder, dir, ids, identity);
      const all = await this.readMessages(dir);
      const remove = new Set(ids);
      const gone = all.filter((m) => remove.has(m.id));
      if (gone.length === 0) return 0;
      const kept = all.filter((m) => !remove.has(m.id));
      const stillUsed = new Set(kept.flatMap((m) => (m.attachments ?? []).map((a) => a.sha256)));
      const entries: DeletedLine[] = [];
      const removed = new Set<string>();
      for (const m of gone) {
        entries.push({ message: m.id, chat: folder, like: likeOf(m) });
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

  /** Deleting in an encrypted chat: opened with the key, written again without them. */
  private async deleteSealed(
    folder: string,
    dir: string,
    ids: string[],
    identity: string | undefined,
  ): Promise<number> {
    const chat = await this.openSealed(dir, identity);
    const remove = new Set(ids);
    const gone = chat.messages.filter((m) => remove.has(m.id));
    if (!gone.length) return 0;
    const kept = chat.messages.filter((m) => !remove.has(m.id));
    const stillUsed = new Set(kept.flatMap((m) => (m.attachments ?? []).map((a) => a.sha256)));
    const entries: DeletedLine[] = [];
    const removed = new Set<string>();
    for (const m of gone) {
      entries.push({ message: m.id, chat: folder, like: likeOf(m) });
      for (const a of m.attachments ?? []) {
        if (stillUsed.has(a.sha256) || removed.has(a.sha256)) continue;
        removed.add(a.sha256);
        entries.push({ sha256: a.sha256, chat: folder });
        await rm(join(dir, a.file), { force: true });
      }
    }
    await this.remember(entries);
    chat.messages = kept;
    await rewriteChat(dir, await this.recipientsOrFail(), chat);
    this.opened.delete(dir);
    return gone.length;
  }

  /** Deletes a whole chat for good, keeping only the fingerprints of its messages and media. */
  deleteChat(folder: string): Promise<number> {
    return this.exclusive(async () => {
      const dir = this.resolve(folder);
      if (await isSealedChat(dir)) {
        // Its ids and media hashes are plain: no key needed.
        const ids = await readIds(dir);
        const media = await readMediaList(dir);
        await this.remember([
          ...[...ids.keys()].map((message) => ({ message, chat: folder })),
          ...[...media.keys()].map((sha256) => ({ sha256, chat: folder })),
        ]);
        await rm(dir, { recursive: true, force: true });
        this.opened.delete(dir);
        return ids.size;
      }
      const all = await this.readMessages(dir);
      const media = new Set(all.flatMap((m) => (m.attachments ?? []).map((a) => a.sha256)));
      await this.remember([
        ...all.map((m) => ({ message: m.id, chat: folder, like: likeOf(m) })),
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
      const dir = this.resolve(folder);
      if (await isSealedChat(dir)) {
        // A batch of its own: needs only who to encrypt for.
        await writeBatch(dir, await this.recipientsOrFail(), { info: { me }, messages: [] });
        return;
      }
      const path = join(dir, CHAT_FILE);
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

  /**
   * Every chat in the archive, the most recently active first. Encrypted ones are opened with
   * `identity` if it is given and opens them; else they show as locked, last.
   */
  async chats(identity?: string): Promise<ChatSummary[]> {
    const result: ChatSummary[] = [];
    // Plain chats there now; a summary of one gone is dropped. Encrypted ones are never kept:
    // what a key opened stays in memory.
    const seen = new Set<string>();
    let changed = false;
    const services = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    for (const service of services) {
      if (!service.isDirectory() || service.name.startsWith(".")) continue;
      const chats = await readdir(join(this.root, service.name), { withFileTypes: true });
      for (const chat of chats) {
        if (!chat.isDirectory()) continue;
        const folder = `${service.name}/${chat.name}`;
        const dir = join(this.root, folder);
        if (await isSealedChat(dir)) {
          let opened: OpenedChat | undefined;
          if (identity) opened = await this.openSealed(dir, identity).catch(() => undefined);
          if (!opened) {
            result.push({
              folder,
              service: service.name,
              title: "",
              participants: [],
              count: (await readIds(dir)).size,
              encrypted: true,
              locked: true,
            });
            continue;
          }
          const i = opened.info;
          const summary: ChatSummary = {
            folder,
            service: i.service ?? service.name,
            title: i.title ?? "",
            participants: i.participants ?? [],
            count: opened.messages.length,
            encrypted: true,
          };
          if (i.kind) summary.kind = i.kind;
          if (i.me) summary.me = i.me;
          withEnds(summary, opened.messages);
          result.push(summary);
          continue;
        }
        seen.add(folder);
        // As it was the last time, while its two files are as they were then.
        const stamp = await stampOf(dir);
        if (stamp === undefined) continue;
        const known = this.summaries.get(folder);
        if (known?.stamp === stamp) {
          result.push(known.summary);
          continue;
        }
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
        const summary: ChatSummary = {
          folder,
          service: typeof info.service === "string" ? info.service : service.name,
          title: typeof info.title === "string" ? info.title : chat.name,
          participants: Array.isArray(info.participants) ? (info.participants as string[]) : [],
          count: messages.length,
        };
        if (info.kind === "direct" || info.kind === "group") summary.kind = info.kind;
        if (typeof info.me === "string") summary.me = info.me;
        withEnds(summary, messages);
        this.summaries.set(folder, { stamp, summary });
        changed = true;
        result.push(summary);
      }
    }
    for (const folder of [...this.summaries.keys()])
      if (!seen.has(folder)) {
        this.summaries.delete(folder);
        changed = true;
      }
    if (changed) this.saveSummaries();
    return result.sort((a, b) => newestFirst(a.last?.time, b.last?.time));
  }

  /** Writes the summaries out, a moment after the last change (a list made anew changes many). */
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private saveSummaries(): void {
    if (!this.summaryStore) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        this.summaryStore?.save(Object.fromEntries(this.summaries));
      } catch {}
    }, 200);
    this.saveTimer.unref?.();
  }

  /** The messages of a chat, oldest first; read once and kept while the file is unchanged. */
  async chatMessages(folder: string, identity?: string): Promise<Message[]> {
    const dir = this.resolve(folder);
    if (await isSealedChat(dir)) return (await this.openSealed(dir, identity)).messages;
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
      const key =
        separate.has(c.folder) || c.locked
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
    identity?: string,
  ): Promise<{ messages: BlendedMessage[]; older: boolean; newer: boolean }> {
    const limit = Math.max(1, Math.min(options.limit ?? 200, 1000));
    const all: { key: string; message: BlendedMessage }[] = [];
    for (const folder of [...new Set(folders)]) {
      const dir = this.resolve(folder);
      let service: string;
      if (await isSealedChat(dir))
        service = (await this.openSealed(dir, identity)).info.service ?? folder.split("/")[0] ?? "";
      else {
        const info = parse(await readFile(join(dir, CHAT_FILE), "utf8")) as { service?: string };
        service = typeof info.service === "string" ? info.service : (folder.split("/")[0] ?? "");
      }
      for (const m of await this.chatMessages(folder, identity)) {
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

  /**
   * Messages whose text or sender contains all words of the query, newest first. `names`
   * gives a sender known only by number the name it is known by elsewhere (the contacts), so
   * a search for the name finds them too.
   */
  async search(
    query: string,
    limit = 100,
    identity?: string,
    names?: (sender: string) => string | undefined,
  ): Promise<SearchHit[]> {
    const words = query
      .toLocaleLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 0);
    if (words.length === 0) return [];
    const hits: SearchHit[] = [];
    for (const chat of await this.chats(identity)) {
      if (chat.locked) continue;
      const messages = await this.chatMessages(chat.folder, identity);
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i] as Message;
        const alias = m.sender && names ? (names(m.sender) ?? "") : "";
        const hay = `${m.sender ?? ""} ${alias} ${m.text ?? ""}`.toLocaleLowerCase();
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
    const sealed = this.sealedDir(chat);
    if (sealed && (await isSealedChat(sealed))) {
      const ids = await readIds(sealed);
      return (id) => (ids.has(id) && !ids.get(id)) || this.deletedIds.has(id);
    }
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
    const sealed = this.sealedDir(chat);
    if (sealed && (this.encrypts || (await isSealedChat(sealed))))
      return this.mergeSealed(sealed, chat, wanted, deleted, sourceId, moved);
    if (this.encrypts)
      throw new Error(
        "this archive keeps its chats encrypted: import through the server (the web app), which names them",
      );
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
    if (options.reconcile)
      wanted = options.reconcile(
        [...byId.values()],
        wanted,
        this.tombstones.get(relative(this.root, folder).split(sep).join("/")) ?? [],
      );
    const mediaByHash = new Map<string, Attachment>();
    for (const m of byId.values())
      for (const a of m.attachments ?? []) mediaByHash.set(a.sha256, a);
    const mediaNames = new Set(await readdir(mediaDir));

    let added = 0;
    let media = 0;
    for (const message of wanted) {
      const old = byId.get(message.id);
      // A known message stays as it is, unless the export it came from lacked its media (or
      // the reply and reactions, which a backup knows and an export doesn't).
      if (old && !(old.omitted && message.attachments?.length)) {
        let now = old;
        if (message.replyTo && !old.replyTo) now = { ...now, replyTo: message.replyTo };
        if (
          message.reactions?.length &&
          JSON.stringify(message.reactions) !== JSON.stringify(old.reactions)
        )
          now = { ...now, reactions: message.reactions };
        if (now !== old) byId.set(old.id, now);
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
      const { attachments: _staged, ...incoming } = message;
      const rest =
        old?.reactions && !incoming.reactions
          ? { ...incoming, reactions: old.reactions }
          : incoming;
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

  /**
   * Adds to an encrypted chat: only messages it hasn't got (by id, from ids.txt), their media
   * encrypted one by one (once per content, by media.txt), all in one new batch.
   */
  private async mergeSealed(
    dir: string,
    chat: ChatInfo,
    wanted: IncomingMessage[],
    deleted: number,
    sourceId: string,
    _moved: Set<string>,
  ): Promise<ChatImportResult> {
    const recipients = await this.recipientsOrFail();
    const ids = await readIds(dir);
    const known = await readMediaList(dir);
    const media: { sha256: string; file: string }[] = [];
    const out: Message[] = [];
    let added = 0;
    for (const message of wanted) {
      const had = ids.has(message.id);
      if (had && !(ids.get(message.id) && message.attachments?.length)) continue;
      const attachments: Attachment[] = [];
      for (const a of message.attachments ?? []) {
        let file = known.get(a.file.sha256);
        if (!file) {
          file = await sealMedia(dir, recipients, a.file.path);
          known.set(a.file.sha256, file);
          media.push({ sha256: a.file.sha256, file });
        }
        if (!attachments.some((x) => x.sha256 === a.file.sha256))
          attachments.push({
            file,
            sha256: a.file.sha256,
            size: a.file.size,
            kind: a.kind,
            name: a.name,
          });
      }
      const { attachments: _staged, ...rest } = message;
      out.push(attachments.length ? { ...rest, attachments } : rest);
      if (!had) added++;
    }
    // The staged files were read, not moved: the caller discards them.
    const exists = await stat(dir).then(
      () => true,
      () => false,
    );
    if (out.length || !exists)
      await writeBatch(
        dir,
        recipients,
        {
          info: {
            title: chat.title,
            service: chat.service,
            ...(chat.id ? { id: chat.id } : {}),
            ...(chat.kind ? { kind: chat.kind } : {}),
            ...(chat.participants?.length ? { participants: chat.participants } : {}),
            ...(chat.me ? { me: chat.me } : {}),
            source: sourceId,
            imported: DateTime.now().toISO() ?? "",
          },
          messages: sortMessages(out),
        },
        media,
      );
    this.opened.delete(dir);
    return {
      folder: dir,
      added,
      deleted,
      existing: wanted.length - out.length,
      media: media.length,
      total: ids.size + added,
    };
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

/**
 * The sizes and times of a chat's two files: while they are the same, so is its summary.
 * Undefined when its chat.toml isn't there (not a chat).
 */
async function stampOf(dir: string): Promise<string | undefined> {
  const [info, messages] = await Promise.all([
    stat(join(dir, CHAT_FILE)).catch(() => undefined),
    stat(join(dir, MESSAGES_FILE)).catch(() => undefined),
  ]);
  if (!info) return undefined;
  const of = (s?: { size: number; mtimeMs: number }) => (s ? `${s.size}:${s.mtimeMs}` : "-");
  return `${of(info)}|${of(messages)}`;
}

/** A chat's first and last message, for the list. */
function withEnds(summary: ChatSummary, messages: Message[]): void {
  const last = messages.at(-1);
  if (messages[0]) summary.first = messages[0].time;
  if (last) {
    summary.last = { time: last.time, media: (last.attachments?.length ?? 0) > 0 };
    if (last.sender) summary.last.sender = last.sender;
    if (last.text) summary.last.text = last.text.slice(0, 200);
    if (last.kind) summary.last.kind = last.kind;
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
