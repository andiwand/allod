// Encrypted chats (see "Encryption" in spec/messages.md). A chat that is kept encrypted lives in
// a folder named by a keyed hash of what identifies it (its service and id, or title), so an
// import finds it again without a key, and the folder name tells nothing to whoever copies the
// disk. In it:
//
//   batches/<time>-<random>.age   what each import brought: the chat's info and its new messages
//   media/<id>.age                each picture, video, voice note, encrypted
//   ids.txt                       the ids of its messages ("<id>" or "<id> omitted"), plain
//   media.txt                     "<sha256> <file>" per media file, plain
//
// The ids and the media hashes are what an import needs to add only what is new; they are
// hashes, and tell only whether a message someone already has is in the archive.

import { createHmac, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { decryptBytes, encryptBytes, encryptStream, newId } from "@allod/seal";
import { writeAtomic } from "@allod/seal/node";
import type { Message } from "./library.ts";

export const BATCHES_DIR = "batches";
export const IDS_FILE = "ids.txt";
export const MEDIA_LIST = "media.txt";

/** What a batch says about its chat (later batches add to or change earlier ones). */
export interface SealedChatInfo {
  title?: string;
  id?: string;
  service?: string;
  kind?: "direct" | "group";
  participants?: string[];
  /** Who the user is; null: not said any more. */
  me?: string | null;
  source?: string;
  imported?: string;
}

export interface Batch {
  info: SealedChatInfo;
  messages: Message[];
}

/** The folder name of an encrypted chat: 26 characters of a keyed hash of what identifies it. */
export function locator(
  key: Uint8Array,
  chat: { service: string; id?: string; title: string },
): string {
  const what = chat.id ? `id\0${chat.id}` : `title\0${chat.title}`;
  const mac = createHmac("sha256", key).update(`${chat.service}\0${what}`).digest();
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let out = "";
  for (let i = 0; i < 26; i++) out += alphabet[(mac[i] as number) & 31];
  return out;
}

/** True if a chat folder holds an encrypted chat. */
export async function isSealedChat(dir: string): Promise<boolean> {
  return (await readdir(join(dir, BATCHES_DIR)).catch(() => undefined)) !== undefined;
}

/** The ids of an encrypted chat's messages, and which came without their media. */
export async function readIds(dir: string): Promise<Map<string, boolean>> {
  const map = new Map<string, boolean>();
  const text = await readFile(join(dir, IDS_FILE), "utf8").catch(() => "");
  for (const line of text.split("\n")) {
    const [id, flag] = line.trim().split(" ");
    if (id) map.set(id, flag === "omitted");
  }
  return map;
}

/** Media of an encrypted chat by content hash. */
export async function readMediaList(dir: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const text = await readFile(join(dir, MEDIA_LIST), "utf8").catch(() => "");
  for (const line of text.split("\n")) {
    const [sha, file] = line.trim().split(" ");
    if (sha && file) map.set(sha, file);
  }
  return map;
}

/** Encrypts a file into the chat's media; answers its path in the chat ("media/<id>.age"). */
export async function sealMedia(
  dir: string,
  recipients: readonly string[],
  source: string,
): Promise<string> {
  await mkdir(join(dir, "media"), { recursive: true });
  const file = `media/${newId()}.age`;
  const tmp = join(dir, `${file}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    const sealed = await encryptStream(
      recipients,
      Readable.toWeb(createReadStream(source)) as ReadableStream<Uint8Array>,
    );
    await pipeline(Readable.fromWeb(sealed as never), createWriteStream(tmp, { flags: "wx" }));
    await rename(tmp, join(dir, file));
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
  return file;
}

/** Adds a batch to an encrypted chat, and its ids and media to the plain lists. */
export async function writeBatch(
  dir: string,
  recipients: readonly string[],
  batch: Batch,
  media: { sha256: string; file: string }[] = [],
): Promise<void> {
  await mkdir(join(dir, BATCHES_DIR), { recursive: true });
  const name = `${Date.now().toString().padStart(15, "0")}-${randomBytes(4).toString("hex")}.age`;
  await writeAtomic(
    join(dir, BATCHES_DIR, name),
    await encryptBytes(recipients, JSON.stringify(batch)),
  );
  if (media.length)
    await appendFile(join(dir, MEDIA_LIST), media.map((m) => `${m.sha256} ${m.file}\n`).join(""));
  if (batch.messages.length)
    await appendFile(
      join(dir, IDS_FILE),
      batch.messages.map((m) => `${m.id}${m.omitted ? " omitted" : ""}\n`).join(""),
    );
}

/** The chat, opened: its info and messages, merged from every batch, oldest first. */
export interface OpenedChat {
  info: SealedChatInfo;
  messages: Message[];
  /** How many batches there were (more than one is joined when rewritten). */
  batches: string[];
}

/** Decrypts every batch of a chat. Throws if the identity opens none of them. */
export async function openChat(dir: string, identity: string): Promise<OpenedChat> {
  const names = (await readdir(join(dir, BATCHES_DIR)).catch(() => [] as string[]))
    .filter((n) => n.endsWith(".age"))
    .sort();
  const info: SealedChatInfo = {};
  const byId = new Map<string, Message>();
  let opened = 0;
  for (const n of names) {
    let batch: Batch;
    try {
      batch = JSON.parse(
        new TextDecoder().decode(
          await decryptBytes(identity, await readFile(join(dir, BATCHES_DIR, n))),
        ),
      ) as Batch;
      opened++;
    } catch {
      continue;
    }
    const { participants, ...rest } = batch.info ?? {};
    Object.assign(info, rest);
    if (participants?.length)
      info.participants = [...new Set([...(info.participants ?? []), ...participants])].sort();
    for (const m of batch.messages ?? []) {
      const old = byId.get(m.id);
      // A later copy counts only if the earlier one lacked its media (or the reply).
      if (!old || (old.omitted && m.attachments?.length)) byId.set(m.id, m);
      else if (m.replyTo && !old.replyTo) byId.set(m.id, { ...old, replyTo: m.replyTo });
    }
  }
  if (names.length && !opened) throw new Error("not encrypted for this key");
  const messages = [...byId.values()].sort(
    (a, b) => Date.parse(a.time) - Date.parse(b.time) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return { info, messages, batches: names };
}

/**
 * Writes an opened chat again as one batch (after deleting, or to join many): the new batch
 * first, then the old ones go; ids.txt and media.txt follow what is left.
 */
export async function rewriteChat(
  dir: string,
  recipients: readonly string[],
  chat: OpenedChat,
): Promise<void> {
  const old = chat.batches;
  await mkdir(join(dir, BATCHES_DIR), { recursive: true });
  const name = `${Date.now().toString().padStart(15, "0")}-${randomBytes(4).toString("hex")}.age`;
  await writeAtomic(
    join(dir, BATCHES_DIR, name),
    await encryptBytes(recipients, JSON.stringify({ info: chat.info, messages: chat.messages })),
  );
  for (const n of old) if (n !== name) await rm(join(dir, BATCHES_DIR, n), { force: true });
  await writeAtomic(
    join(dir, IDS_FILE),
    chat.messages.map((m) => `${m.id}${m.omitted ? " omitted" : ""}\n`).join(""),
  );
  const media = chat.messages.flatMap((m) => m.attachments ?? []);
  await writeAtomic(
    join(dir, MEDIA_LIST),
    [...new Map(media.map((a) => [a.sha256, a.file]))].map(([s, f]) => `${s} ${f}\n`).join(""),
  );
  chat.batches = [name];
}
