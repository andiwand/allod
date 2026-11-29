// `allod seal open`: a plain copy of a folder with encrypted things in it, without the app: an
// encrypted file is decrypted under its own name, an encrypted folder made under its own name,
// encrypted photos (a Photos library's encrypted/) written under the names they came with,
// encrypted mail decrypted under its own name (a Maildir stays a Maildir), an encrypted chat
// written as a plain chat folder again (chat.toml, messages.jsonl, media/), and plain files
// copied as they are. The original is not changed. See spec/encryption.md.

import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isSealedChat, type Message, openSealedChat } from "@allod/messages-server";
import { decryptBytes, decryptStream, KEYS_DIR, openName } from "@allod/seal";
import { EntryKeys, encryptedNameOf, readNames } from "@allod/seal/node";
import { stringify } from "smol-toml";

const AGE_MAGIC = Buffer.from("age-encryption.org/v1\n");

/** True if a file is an age file (an encrypted mail keeps its Maildir name). */
async function isAgeFile(path: string): Promise<boolean> {
  const { open } = await import("node:fs/promises");
  const h = await open(path, "r");
  try {
    const buf = Buffer.alloc(AGE_MAGIC.length);
    const { bytesRead } = await h.read(buf, 0, buf.length, 0);
    return bytesRead === buf.length && buf.equals(AGE_MAGIC);
  } finally {
    await h.close();
  }
}

export interface OpenSummary {
  decrypted: number;
  copied: number;
  /** Encrypted things that don't open with this key (another person's, or damaged). */
  failed: string[];
}

/** The place an encrypted thing belongs to: the nearest folder above with .allod-keys. */
async function placeOf(folder: string): Promise<string | undefined> {
  let dir = resolve(folder);
  for (;;) {
    if ((await stat(join(dir, KEYS_DIR)).catch(() => undefined))?.isDirectory()) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/** A name not taken yet in a folder of the copy ("a.jpg", "a (2).jpg"). */
function uniqueIn(): (dir: string, name: string) => string {
  const used = new Map<string, Set<string>>();
  return (dir, name) => {
    const clean = name.replace(/[/\\\0]/g, "_").replace(/^\.+$/, "_") || "file";
    let set = used.get(dir);
    if (!set) {
      set = new Set();
      used.set(dir, set);
    }
    const dot = clean.lastIndexOf(".");
    const stem = dot > 0 ? clean.slice(0, dot) : clean;
    const ext = dot > 0 ? clean.slice(dot) : "";
    let candidate = clean;
    for (let n = 2; set.has(candidate.toLowerCase()); n++) candidate = `${stem} (${n})${ext}`;
    set.add(candidate.toLowerCase());
    return join(dir, candidate);
  };
}

async function decryptTo(source: string, target: string, identity: string): Promise<void> {
  const plain = await decryptStream(
    identity,
    Readable.toWeb(createReadStream(source)) as ReadableStream<Uint8Array>,
  );
  await pipeline(Readable.fromWeb(plain as never), createWriteStream(target, { flags: "wx" }));
}

/**
 * Copies `from` to `to` (a new folder), decrypting what is encrypted with `identity`. Calls
 * `onFile` for each file written.
 */
export async function openSealedTree(
  from: string,
  to: string,
  identity: string,
  onFile: (path: string) => void = () => {},
): Promise<OpenSummary> {
  const inside = relative(resolve(from), resolve(to));
  if (!inside || (!inside.startsWith("..") && !isAbsolute(inside)))
    throw new Error("the new folder can't be the folder opened, or inside it");
  const summary: OpenSummary = { decrypted: 0, copied: 0, failed: [] };
  const place = await placeOf(from);
  const keys = place ? new EntryKeys(place, identity) : undefined;
  const unique = uniqueIn();
  await mkdir(to, { recursive: true });

  const walk = async (dir: string, out: string): Promise<void> => {
    const lines = await readNames(dir);
    const names = await readdir(dir, { withFileTypes: true });
    // A Photos library's encrypted photos: each named by its details.
    const photoIds = new Set(
      names.map((e) => /^([a-z2-7]{26})\.json\.age$/.exec(e.name)?.[1]).filter(Boolean),
    );
    for (const e of names) {
      if (e.name.startsWith(".")) continue;
      const abs = join(dir, e.name);
      const form = encryptedNameOf(e.name);
      try {
        if (e.name.endsWith(".json.age") && photoIds.size) continue;
        if (form && !form.dir && photoIds.has(form.id)) {
          const details = JSON.parse(
            new TextDecoder().decode(
              await decryptBytes(
                identity,
                new Uint8Array(await readFile(join(dir, `${form.id}.json.age`))),
              ),
            ),
          ) as { name?: string; record?: { taken?: string } };
          const target = unique(out, details.name || `${form.id}`);
          await decryptTo(abs, target, identity);
          if (details.record?.taken) {
            const when = new Date(details.record.taken);
            await utimes(target, when, when).catch(() => {});
          }
          summary.decrypted++;
          onFile(target);
          continue;
        }
        const line = form ? lines.get(form.id) : undefined;
        if (form && line && line.dir === form.dir && keys) {
          const details = openName(await keys.get(line.k), line);
          if (form.dir) {
            const target = unique(out, details.name);
            await mkdir(target, { recursive: true });
            await walk(abs, target);
          } else {
            const target = unique(out, details.name);
            await decryptTo(abs, target, identity);
            if (details.modified) {
              const when = new Date(details.modified);
              await utimes(target, when, when).catch(() => {});
            }
            summary.decrypted++;
            onFile(target);
          }
          continue;
        }
        if (e.isDirectory() && (await isSealedChat(abs))) {
          // An encrypted chat: a plain chat folder again, under its title.
          const chat = await openSealedChat(abs, identity);
          const target = unique(out, chat.info.title || e.name);
          await mkdir(join(target, "media"), { recursive: true });
          const media = uniqueIn();
          const messages: Message[] = [];
          const done = new Map<string, string>();
          for (const m of chat.messages) {
            const attachments = [];
            for (const a of m.attachments ?? []) {
              let file = done.get(a.file);
              if (!file) {
                const path = media(
                  join(target, "media"),
                  a.name || a.file.split("/").at(-1) || "file",
                );
                await decryptTo(join(abs, a.file), path, identity);
                file = `media/${path.split(/[\\/]/).at(-1)}`;
                done.set(a.file, file);
                summary.decrypted++;
                onFile(path);
              }
              const { name: _name, ...rest } = a;
              attachments.push({ ...rest, file });
            }
            messages.push(attachments.length ? { ...m, attachments } : m);
          }
          const { me, ...info } = chat.info;
          await writeFile(
            join(target, "chat.toml"),
            `${stringify({
              ...Object.fromEntries(
                Object.entries(info).filter(
                  ([k, v]) => v !== undefined && k !== "source" && k !== "imported",
                ),
              ),
              ...(me ? { me } : {}),
            })}\n`,
          );
          await writeFile(
            join(target, "messages.jsonl"),
            messages.map((m) => `${JSON.stringify(m)}\n`).join(""),
          );
          summary.decrypted++;
          onFile(join(target, "messages.jsonl"));
        } else if (e.isDirectory()) {
          const target = unique(out, e.name);
          await mkdir(target, { recursive: true });
          await walk(abs, target);
        } else if (e.isFile() && !form && (await isAgeFile(abs))) {
          // Encrypted mail (or another age file of the user's): decrypted under its name.
          const target = unique(out, e.name);
          await decryptTo(abs, target, identity);
          const info = await stat(abs);
          await utimes(target, info.atime, info.mtime).catch(() => {});
          summary.decrypted++;
          onFile(target);
        } else if (e.isFile()) {
          const target = unique(out, e.name);
          await copyFile(abs, target);
          summary.copied++;
          onFile(target);
        }
      } catch {
        summary.failed.push(abs);
      }
    }
  };
  await walk(resolve(from), resolve(to));
  return summary;
}
