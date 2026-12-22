// The kinds of import the server can run, for the web app and the job queue. Each one wraps a
// source; adding a source here makes it available on the website.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { pipeline } from "node:stream/promises";
import { inTakeoutDrive, openPart } from "@allod/archive";
import type { CalendarLibrary } from "@allod/calendar-server";
import type { ContactsLibrary } from "@allod/contacts-server";
import { cleanLabel, type FileIndex, type FileSpace } from "@allod/files-server";
import type { MailLibrary } from "@allod/mail-server";
import type { MessageLibrary } from "@allod/messages-server";
import type { NotesLibrary } from "@allod/notes-server";
import { dhash, type LinkedFile, type PhotoLibrary, SURE } from "@allod/photos-server";
import { encryptedNameOf } from "@allod/seal/node";
import { basicAuth, readAccounts, syncAccount as syncDavAccount } from "@allod/source-dav";
import { importFiles } from "@allod/source-files";
import { importKeep } from "@allod/source-google-keep";
import { importTakeout } from "@allod/source-google-takeout";
import { type ImapConnect, syncAccount } from "@allod/source-imap";
import { importMbox } from "@allod/source-mbox";
import { importSignalBackup, importSignalDesktop } from "@allod/source-signal";
import { importTelegramExport } from "@allod/source-telegram";
import { importThreemaBackup } from "@allod/source-threema";
import { type DateOrder, importWhatsAppBackup, importWhatsAppExport } from "@allod/source-whatsapp";
import type { App } from "./state.ts";
import { thumbnail } from "./thumbs.ts";
import type { Vision } from "./vision.ts";

export interface Progress {
  phase: string;
  done?: number;
  total?: number;
  message?: string;
}

export interface ImportRun {
  library:
    | PhotoLibrary
    | MessageLibrary
    | MailLibrary
    | NotesLibrary
    | CalendarLibrary
    | ContactsLibrary
    | FileSpace;
  inputs: string[];
  options: Record<string, unknown>;
  /** Scratch space on the data disk, for sources that need files unpacked. */
  tmpDir: string;
  /** Looks at pictures, for tags and search (a model on this server). */
  vision: Vision;
  onProgress: (p: Progress) => void;
  /** Mail: an account's stored password (for its sync), and how IMAP servers are reached. */
  mail?: { password: (account: string) => string | undefined; connect?: ImapConnect };
  /** Calendar and Contacts: a CalDAV or CardDAV account's stored password. */
  dav?: { password: (account: string) => string | undefined };
  /**
   * Files: moves a file in at `rel` below `into` (folders made as needed, never over another
   * file), encrypted on arrival where the folder says so. Returns where it went. `imported`: where
   * an import before put a file; `index`: what is in the place now, to find it if it was moved.
   */
  files?: {
    put: (source: string, into: string, rel: string) => Promise<string>;
    imported?: {
      where: (rel: string, sha256: string) => string | undefined;
      note: (rel: string, sha256: string, at: string) => void;
    };
    index?: () => Promise<FileIndex>;
  };
  /**
   * Photos: the pictures other apps keep that this library shows (a chat's, from the owner's
   * Messages archives), by source.
   */
  linked?: () => Promise<{ source: string; files: LinkedFile[] }[]>;
}

export interface ImportKind {
  id: string;
  /** Not an import the user starts from the import page (tagging, …). */
  hidden?: boolean;
  app: App;
  label: string;
  /** What to give it, for the web app. */
  hint: string;
  /** File types the upload picker offers. */
  accept: string;
  /** Options the web app shows; `more` ones only when asked for. */
  options?: {
    id: string;
    label: string;
    placeholder?: string;
    secret?: boolean;
    more?: boolean;
  }[];
  run(run: ImportRun): Promise<Record<string, unknown>>;
}

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** An archive may unpack to this many times its size; more is a zip bomb, not a backup. */
const MAX_RATIO = 100;

/** Unpacks a .zip into a temporary folder (for sources that need real files, like databases). */
async function unpacked<T>(
  path: string,
  tmp: string,
  run: (folder: string) => Promise<T>,
): Promise<T> {
  const info = await stat(path);
  if (info.isDirectory()) return run(path);
  await mkdir(tmp, { recursive: true });
  const dir = await mkdtemp(join(tmp, "unpack-"));
  try {
    const part = await openPart(path);
    let bytes = 0;
    await part.forEach(async (entry, open) => {
      const target = join(dir, entry.path);
      const rel = relative(dir, target);
      if (!rel || rel.startsWith("..")) return;
      bytes += entry.size;
      if (bytes > Math.max(info.size, 1e6) * MAX_RATIO) {
        throw new Error(`${path}: unpacks to far more than its size; is it damaged?`);
      }
      await mkdir(dirname(target), { recursive: true });
      await pipeline(open(), createWriteStream(target));
    });
    // A zipped folder: use the folder inside if there is just one.
    const top = await readdir(dir, { withFileTypes: true });
    const only = top.length === 1 && top[0]?.isDirectory() ? join(dir, top[0].name) : dir;
    return await run(only);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A file's SHA-256, to tell a file that is there already from one that changed. */
async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Google Drive from Takeout: the files under Takeout/Drive/, with their folders, into a Files
 * library. A file that is there already (same place, same bytes) is left, also one an import
 * before brought that was moved since; one that changed comes next to it ("Report (2).pdf"), as
 * Files never overwrites. With the option `label`, the folder they go into gets that label.
 */
async function importDrive(run: ImportRun): Promise<Record<string, unknown>> {
  const space = run.library as FileSpace;
  const put = run.files?.put ?? ((source, into, rel) => space.put(source, into, rel));
  const into = text(run.options.folder) ?? "Google Drive";
  const label = text(run.options.label);
  if (label && !cleanLabel(label)) throw new Error("a label is 1 to 64 characters");
  const known = run.files?.imported;
  let index: Promise<FileIndex | undefined> | undefined;
  /** Whether a file an import before put at `at` is still in the place, there or elsewhere. */
  const stillThere = async (at: string, size: number, sha: string): Promise<boolean> => {
    const isFile = (path: string) =>
      space.file(path).then(
        (abs) => abs,
        () => undefined,
      );
    if (await isFile(at)) return true;
    index ??= run.files?.index?.() ?? Promise.resolve(undefined);
    const places = await index;
    if (!places) return false;
    // An encrypted file keeps its name on disk wherever it goes.
    if (encryptedNameOf(basename(at))) {
      for (const path of places.named(basename(at))) if (await isFile(path)) return true;
      return false;
    }
    for (const path of places.ofSize(size)) {
      const abs = await isFile(path);
      if (abs && (await sha256(abs).catch(() => "")) === sha) return true;
    }
    return false;
  };
  await mkdir(run.tmpDir, { recursive: true });
  const scratch = await mkdtemp(join(run.tmpDir, "drive-"));
  let added = 0;
  let existing = 0;
  let done = 0;
  const errors: { path: string; message: string }[] = [];
  let failed = 0;
  try {
    for (const input of run.inputs) {
      const part = await openPart(input);
      // An archive unpacks to at most MAX_RATIO times its size; more is a zip bomb.
      const info = await stat(input);
      const most = info.isDirectory()
        ? Number.POSITIVE_INFINITY
        : Math.max(info.size, 1e6) * MAX_RATIO;
      let unpackedBytes = 0;
      await part.forEach(async (entry, open) => {
        const rel = /(?:^|\/)takeout\/drive\/(.+)$/i.exec(entry.path)?.[1];
        if (!rel) return;
        unpackedBytes += entry.size;
        if (unpackedBytes > most)
          throw new Error(`${part.name}: unpacks to far more than its size; is it damaged?`);
        run.onProgress({ phase: "Importing files", done, message: rel.split("/").at(-1) ?? "" });
        done++;
        const tmp = join(scratch, String(done));
        try {
          const hash = createHash("sha256");
          await pipeline(
            open(),
            async function* (source: AsyncIterable<Buffer>) {
              for await (const chunk of source) {
                hash.update(chunk);
                yield chunk;
              }
            },
            createWriteStream(tmp),
          );
          if (entry.mtime) await utimes(tmp, entry.mtime, entry.mtime).catch(() => {});
          const sha = hash.digest("hex");
          const { size } = await stat(tmp);
          const before = known?.where(rel, sha);
          if (before !== undefined && (await stillThere(before, size, sha))) {
            existing++;
            return;
          }
          const there = await space
            .resolve(`${into}/${rel}`)
            .then((abs) => stat(abs).then((info) => ({ abs, info })))
            .catch(() => undefined);
          if (
            there?.info.isFile() &&
            there.info.size === size &&
            (await sha256(there.abs)) === sha
          ) {
            known?.note(rel, sha, `${into}/${rel}`);
            existing++;
            return;
          }
          known?.note(rel, sha, await put(tmp, "", `${into}/${rel}`));
          added++;
        } catch (error) {
          failed++;
          if (errors.length < 20) errors.push({ path: rel, message: (error as Error).message });
        } finally {
          await rm(tmp, { force: true });
        }
      });
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  // One label on the folder counts for everything in it. Not there if nothing came.
  if (label && added + existing > 0)
    await space.label([into], { add: [label] }).catch((error: Error) => {
      errors.push({ path: into, message: `the label wasn't set: ${error.message}` });
    });
  return { files: done, added, existing, failed, errors };
}

function messageSummary(
  chats: { title: string; added: number; existing: number; media: number; deleted: number }[],
) {
  return {
    chats: chats.map((c) => ({
      title: c.title,
      added: c.added,
      existing: c.existing,
      media: c.media,
    })),
    added: chats.reduce((n, c) => n + c.added, 0),
    deleted: chats.reduce((n, c) => n + c.deleted, 0),
  };
}

export const importKinds: ImportKind[] = [
  {
    id: "files",
    app: "photos",
    label: "Photos and videos",
    hint: "Photos and videos as they are: files, folders or .zip archives. Folders become albums.",
    accept: "image/*,video/*,.zip,.heic,.dng,.cr2,.cr3,.nef,.arw",
    async run({ library, inputs, options, onProgress }) {
      const folders = options.folders as Record<string, string> | undefined;
      const summary = await importFiles(library as PhotoLibrary, inputs, {
        ...(folders ? { folders } : {}),
        onProgress: (done, total, name) =>
          onProgress({ phase: "Importing", done, total, message: name }),
      });
      return summary as unknown as Record<string, unknown>;
    },
  },
  {
    id: "google-takeout",
    app: "photos",
    label: "Google Photos Takeout",
    hint: "All parts of one export (.zip or .tgz), or a folder that holds them.",
    accept: ".zip,.tgz,.gz,.tar",
    options: [{ id: "albumPrefix", label: "Put albums in a folder", placeholder: "e.g. Google" }],
    async run({ library, inputs, options, onProgress }) {
      const albumPrefix = text(options.albumPrefix);
      const summary = await importTakeout(library as PhotoLibrary, inputs, {
        ...(albumPrefix ? { albumPrefix } : {}),
        onProgress: (e) => {
          if (e.phase === "scan") onProgress({ phase: "Reading", message: e.part, done: e.files });
          else if (e.phase === "plan")
            onProgress({ phase: "Importing", done: e.alreadyDone, total: e.mediaFiles });
          else if (e.phase === "import")
            onProgress({
              phase: "Importing",
              done: e.done,
              total: e.total,
              message: e.path.split("/").at(-1) ?? "",
            });
        },
      });
      return summary as unknown as Record<string, unknown>;
    },
  },
  {
    id: "whatsapp",
    app: "messages",
    label: "WhatsApp chats",
    hint: "Chat exports from WhatsApp (Export chat → Include media): one .zip per chat.",
    accept: ".zip,.txt",
    options: [
      { id: "me", label: "Your name in the chats", placeholder: "as WhatsApp shows it" },
      {
        id: "dateOrder",
        label: "Date order (if ambiguous)",
        placeholder: "dmy, mdy or ymd",
        more: true,
      },
    ],
    async run({ library, inputs, options, onProgress }) {
      const chats: Record<string, unknown>[] = [];
      const me = text(options.me);
      const order = text(options.dateOrder);
      for (const [i, path] of inputs.entries()) {
        onProgress({
          phase: "Importing",
          done: i,
          total: inputs.length,
          message: path.split("/").at(-1) ?? "",
        });
        const r = await importWhatsAppExport(library as MessageLibrary, path, {
          ...(me ? { me } : {}),
          ...(order === "dmy" || order === "mdy" || order === "ymd"
            ? { dateOrder: order as DateOrder }
            : {}),
        });
        chats.push({
          title: r.title,
          added: r.added,
          existing: r.existing,
          media: r.media,
          omitted: r.omitted,
          dateOrderGuessed: r.dateOrderGuessed,
        });
      }
      onProgress({ phase: "Done", done: inputs.length, total: inputs.length });
      return { chats, added: chats.reduce((n, c) => n + (c.added as number), 0) };
    },
  },
  {
    id: "whatsapp-backup",
    app: "messages",
    label: "WhatsApp backup",
    hint: "The whole history: Android's WhatsApp folder (with Databases/ and Media/) and the 64-digit key of the end-to-end encrypted backup, or an unencrypted iPhone backup from Finder or iTunes. Zipped, or a folder on the server. Chats already imported from exports are merged, not doubled.",
    accept: ".zip",
    options: [
      { id: "key", label: "Backup key (Android)", placeholder: "64 hex digits", secret: true },
      { id: "me", label: "Your name", placeholder: "how you want to appear" },
    ],
    async run({ library, inputs, options, tmpDir, onProgress }) {
      const chats = [];
      const key = text(options.key);
      const me = text(options.me);
      for (const path of inputs) {
        const r = await unpacked(path, tmpDir, (folder) =>
          importWhatsAppBackup(library as MessageLibrary, folder, {
            ...(key ? { key } : {}),
            ...(me ? { me } : {}),
            onProgress: (done, total, title) =>
              onProgress({ phase: "Importing", done, total, message: title }),
          }),
        );
        chats.push(...r.chats);
      }
      return messageSummary(chats);
    },
  },
  {
    id: "telegram",
    app: "messages",
    label: "Telegram",
    hint: "Telegram Desktop → Settings → Advanced → Export Telegram data (or Export chat history), as JSON. Zip the export folder.",
    accept: ".zip",
    async run({ library, inputs, onProgress }) {
      const chats = [];
      for (const path of inputs) {
        const r = await importTelegramExport(library as MessageLibrary, path, {
          onProgress: (done, total, title) =>
            onProgress({ phase: "Importing", done, total, message: title }),
        });
        chats.push(...r.chats);
      }
      return messageSummary(chats);
    },
  },
  {
    id: "signal-backup",
    app: "messages",
    label: "Signal backup",
    hint: "Signal's on-device backup (Settings → Chats → Chat backups, Android or iPhone): the SignalBackups folder, zipped, or a folder on the server, and your recovery key as Signal shows it (64 characters, # and = included).",
    accept: ".zip",
    options: [
      { id: "key", label: "Recovery key", placeholder: "as Signal shows it", secret: true },
    ],
    async run({ library, inputs, options, tmpDir, onProgress }) {
      const key = text(options.key);
      if (!key) throw new Error("the recovery key is missing");
      const chats = [];
      for (const path of inputs) {
        const r = await unpacked(path, tmpDir, (folder) =>
          importSignalBackup(library as MessageLibrary, folder, {
            key,
            onProgress: (done, total, title) =>
              onProgress({ phase: "Importing", done, total, message: title }),
          }),
        );
        chats.push(...r.chats);
      }
      return messageSummary(chats);
    },
  },
  {
    id: "signal",
    app: "messages",
    label: "Signal Desktop",
    hint: "Signal Desktop's data folder (with config.json, sql/ and attachments.noindex/), zipped. Newer versions encrypt its key with the computer's keychain: then give the key.",
    accept: ".zip",
    options: [
      { id: "key", label: "Database key (if needed)", placeholder: "64 hex digits", secret: true },
    ],
    async run({ library, inputs, options, tmpDir, onProgress }) {
      const chats = [];
      const key = text(options.key);
      for (const path of inputs) {
        const r = await unpacked(path, tmpDir, (folder) =>
          importSignalDesktop(library as MessageLibrary, folder, {
            ...(key ? { key } : {}),
            onProgress: (done, total, title) =>
              onProgress({ phase: "Importing", done, total, message: title }),
          }),
        );
        chats.push(...r.chats);
      }
      return messageSummary(chats);
    },
  },
  {
    id: "threema",
    app: "messages",
    label: "Threema",
    hint: "A data backup from Threema on Android (Settings → Backups → Data backup): the .zip and its password.",
    accept: ".zip",
    options: [
      {
        id: "password",
        label: "Backup password",
        placeholder: "the password you chose",
        secret: true,
      },
      { id: "me", label: "Your name", placeholder: "how you want to appear" },
    ],
    async run({ library, inputs, options, onProgress }) {
      const chats = [];
      const password = text(options.password);
      const me = text(options.me);
      for (const path of inputs) {
        const r = await importThreemaBackup(library as MessageLibrary, path, {
          ...(password ? { password } : {}),
          ...(me ? { me } : {}),
          onProgress: (done, total, title) =>
            onProgress({ phase: "Importing", done, total, message: title }),
        });
        chats.push(...r.chats);
      }
      return messageSummary(chats);
    },
  },
  {
    id: "ics",
    app: "calendar",
    label: "Calendars (.ics)",
    hint: "Google Takeout's Calendar (the .ics files in Takeout/Calendar, or the whole Takeout .zip), or .ics files from elsewhere. Each file becomes a calendar of its name; importing again updates, never doubles.",
    accept: ".ics,.zip,.tgz,.gz,.tar",
    async run({ library, inputs, onProgress }) {
      const calendar = library as CalendarLibrary;
      let added = 0;
      let updated = 0;
      let calendars = 0;
      const known = await calendar.calendars();
      for (const input of inputs) {
        const part = await openPart(input).catch(() => undefined);
        const files: { name: string; text: string }[] = [];
        if (part)
          await part.forEach(async (entry, open) => {
            if (!entry.path.toLowerCase().endsWith(".ics") || inTakeoutDrive(entry.path)) return;
            const chunks: Buffer[] = [];
            for await (const c of open()) chunks.push(c as Buffer);
            files.push({ name: entry.path, text: Buffer.concat(chunks).toString("utf8") });
          });
        else if (input.toLowerCase().endsWith(".ics"))
          files.push({ name: input, text: await readFile(input, "utf8") });
        for (const f of files) {
          // A calendar per file, named after it ("anna@gmail.com.ics" → "anna@gmail.com").
          const title = (f.name.split("/").at(-1) ?? "Calendar").replace(/\.ics$/i, "");
          let id = known.find((c) => c.name === title)?.id;
          if (!id) {
            id = await calendar.store.create(title);
            known.push(await calendar.store.info(id));
            calendars++;
          }
          onProgress({ phase: "Importing calendars", done: added + updated, message: title });
          try {
            const r = await calendar.importIcs(id, f.text);
            added += r.added;
            updated += r.updated;
          } catch {
            // A file that isn't a calendar is left out.
          }
        }
      }
      return { calendars, added, updated };
    },
  },
  {
    id: "vcf",
    app: "contacts",
    label: "Contacts (.vcf)",
    hint: "Google Takeout's Contacts (the .vcf files, or the whole Takeout .zip), or .vcf files from a phone or another app. Importing again updates, never doubles.",
    accept: ".vcf,.zip,.tgz,.gz,.tar",
    async run({ library, inputs, onProgress }) {
      const contacts = library as ContactsLibrary;
      const [book] = await contacts.books();
      let added = 0;
      let updated = 0;
      for (const input of inputs) {
        const part = await openPart(input).catch(() => undefined);
        const files: { name: string; text: string }[] = [];
        if (part)
          await part.forEach(async (entry, open) => {
            if (!entry.path.toLowerCase().endsWith(".vcf") || inTakeoutDrive(entry.path)) return;
            const chunks: Buffer[] = [];
            for await (const c of open()) chunks.push(c as Buffer);
            files.push({ name: entry.path, text: Buffer.concat(chunks).toString("utf8") });
          });
        else if (input.toLowerCase().endsWith(".vcf"))
          files.push({ name: input, text: await readFile(input, "utf8") });
        // Takeout has a file per label and one with everyone: that one is enough.
        const all = files.filter((f) => /all contacts\.vcf$/i.test(f.name));
        for (const f of all.length ? all : files) {
          onProgress({ phase: "Importing contacts", done: added + updated, message: f.name });
          try {
            const r = await contacts.importVcf(book?.id as string, f.text);
            added += r.added;
            updated += r.updated;
          } catch {}
        }
      }
      return { added, updated };
    },
  },
  {
    id: "google-keep",
    app: "notes",
    label: "Google Keep",
    hint: "Google Takeout's Keep (the Keep folder, or the Takeout .zip or .tgz): notes, lists, pictures, colours and labels.",
    accept: ".zip,.tgz,.gz,.tar,.json",
    async run({ library, inputs, onProgress }) {
      const summary = await importKeep(library as NotesLibrary, inputs, (done, name) =>
        onProgress({ phase: "Importing notes", done, message: name }),
      );
      return summary as unknown as Record<string, unknown>;
    },
  },
  {
    id: "google-drive",
    app: "files",
    label: "Google Drive",
    hint: "Google Takeout's Drive (the Takeout .zip or .tgz parts): your files with their folders, into Files. Google Docs, Sheets and Slides come as Word, Excel and PowerPoint files. Importing again adds only what is new or changed.",
    accept: ".zip,.tgz,.gz,.tar",
    options: [
      { id: "folder", label: "Into the folder", placeholder: "Google Drive" },
      { id: "label", label: "Label them", placeholder: "None" },
    ],
    run: importDrive,
  },
  {
    id: "mbox",
    app: "mail",
    label: "Mail (mbox)",
    hint: "Google Takeout's Mail (the .mbox in Takeout/Mail, or the whole Takeout .zip or .tgz), or .mbox files from Thunderbird or Apple Mail. Gmail's labels are kept.",
    accept: ".mbox,.mbx,.zip,.tgz,.gz,.tar",
    options: [
      {
        id: "account",
        label: "Account",
        placeholder: "e.g. anna@gmail.com (else found in the mail)",
      },
    ],
    async run({ library, inputs, options, onProgress }) {
      const account = text(options.account);
      const summary = await importMbox(library as MailLibrary, inputs, {
        ...(account ? { account } : {}),
        onProgress: (p) =>
          onProgress({
            phase: "Importing",
            done: p.messages,
            message: `${p.file.split("/").at(-1) ?? ""} · ${Math.round((p.done / Math.max(1, p.total)) * 100)}%`,
          }),
      });
      return summary as unknown as Record<string, unknown>;
    },
  },
  {
    id: "mail-sync",
    app: "mail",
    hidden: true,
    label: "Sync mail",
    hint: "Copies new mail from an account's IMAP server and follows its flags.",
    accept: "",
    async run({ library, options, mail, onProgress }) {
      const mails = library as MailLibrary;
      const name = String(options.account ?? "");
      const account = await mails.account(name);
      if (!account?.imap) throw new Error(`${name} doesn't sync from a server any more`);
      const password = mail?.password(name);
      if (!password)
        throw new Error("the password of this account isn't stored on the server; give it again");
      const summary = await syncAccount(mails, account, password, {
        ...(mail?.connect ? { connect: mail.connect } : {}),
        onProgress: (p) => onProgress(p),
      });
      return summary as unknown as Record<string, unknown>;
    },
  },
  {
    id: "encrypt-messages",
    app: "messages",
    hidden: true,
    label: "Encrypt chats",
    hint: "Encrypts the archive's plain chats for its recipients; the plain folders go.",
    accept: "",
    async run({ library, onProgress }) {
      const count = await (library as MessageLibrary).encryptExisting((done, total) =>
        onProgress({ phase: "Encrypting chats", done, total }),
      );
      return { chats: count };
    },
  },
  {
    id: "encrypt-mail",
    app: "mail",
    hidden: true,
    label: "Encrypt mail",
    hint: "Encrypts the archive's plain messages for its recipients; the index forgets what they say.",
    accept: "",
    async run({ library, onProgress }) {
      const count = await (library as MailLibrary).encryptExisting((done, total) =>
        onProgress({ phase: "Encrypting mail", done, total }),
      );
      return { messages: count };
    },
  },
  davSyncKind("dav-sync", "calendar"),
  davSyncKind("dav-sync-contacts", "contacts"),
  {
    id: "mail-reindex",
    app: "mail",
    hidden: true,
    label: "Read the mail folders",
    hint: "Reads the account folders again and brings the index up to date.",
    accept: "",
    async run({ library, onProgress }) {
      const count = await (library as MailLibrary).refresh((done, total) =>
        onProgress({ phase: "Reading mail", done, total }),
      );
      return { messages: count };
    },
  },
  {
    id: "link-chats",
    app: "photos",
    hidden: true,
    label: "Show chats' pictures",
    hint: "Shows the pictures and videos of the owner's chats (Messages) in Photos, where they are.",
    accept: "",
    async run({ library, linked, onProgress }) {
      const photos = library as PhotoLibrary;
      const total = { files: 0, added: 0, changed: 0, gone: 0, hidden: 0, copies: 0 };
      const sources = (await linked?.()) ?? [];
      total.gone += await photos.pruneLinked();
      for (const { source, files } of sources) {
        const s = await photos.scanLinked(source, files, (done, all, name) =>
          onProgress({ phase: "Looking at chats' pictures", done, total: all, message: name }),
        );
        for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += s[key];
      }
      return total;
    },
  },
  {
    id: "scan-folder",
    app: "photos",
    hidden: true,
    label: "Read the folder",
    hint: "Looks for new, changed and moved files in a folder read in place.",
    accept: "",
    async run({ library, onProgress }) {
      const summary = await (library as PhotoLibrary).scanFolder((done, total, name) =>
        onProgress({ phase: "Reading the folder", done, total, message: name }),
      );
      return summary as unknown as Record<string, unknown>;
    },
  },
  {
    id: "encrypt-photos",
    app: "photos",
    hidden: true,
    label: "Encrypt photos",
    hint: "Encrypts photos of the library for its recipients; the plain ones go.",
    accept: "",
    async run({ library, options, onProgress }) {
      const photos = library as PhotoLibrary;
      const userName = typeof options.by === "string" ? options.by : undefined;
      const album = typeof options.album === "string" ? options.album : undefined;
      const albumId = typeof options.albumId === "string" ? options.albumId : undefined;
      const albums = album && albumId ? { [album]: `#${albumId}` } : undefined;
      const paths = Array.isArray(options.paths) ? options.paths.map(String) : undefined;
      let done = 0;
      let failed = 0;
      const one = async (path: string) => {
        if (!photos.item(path)) return;
        onProgress({ phase: "Encrypting photos", done, message: path.split("/").at(-1) ?? "" });
        try {
          await photos.encryptExisting(path, {
            ...(albums ? { albums } : {}),
            ...(userName ? { by: userName } : {}),
          });
          done++;
        } catch {
          failed++;
        }
      };
      if (paths) for (const path of paths) await one(path);
      else {
        // A whole album, or everything, a page at a time in the gallery's order: each one
        // encrypted leaves the index, one that can't be stays, and the page after goes on.
        let after: { sortMs: number; path: string } | undefined;
        for (;;) {
          const page = photos.items({
            ...(album ? { album } : {}),
            ...(after ? { after } : {}),
            limit: 200,
          });
          const last = page.at(-1);
          if (!last) break;
          after = { sortMs: last.sortMs, path: last.path };
          // A chat's pictures stay the chat's (shown where they are): not encrypted here.
          for (const item of page) if (!item.path.startsWith("linked/")) await one(item.path);
        }
        if (album && albumId) await photos.removeAlbumFolder(album).catch(() => {});
      }
      return { encrypted: done, failed };
    },
  },
  {
    id: "tag-photos",
    app: "photos",
    hidden: true,
    label: "Look at photos",
    hint: "Looks at photos with a model on this server: tags, and search by text.",
    accept: "",
    async run({ library, vision, onProgress }) {
      const photos = library as PhotoLibrary;
      let done = 0;
      let tagged = 0;
      // How many there are to look at, for the progress (one no tool can read still counts once).
      const total = photos.unscoredCount(vision.model);
      for (;;) {
        const batch = photos.unscored(100, vision.model);
        if (batch.length === 0) break;
        for (const item of batch) {
          onProgress({
            phase: "Looking at photos",
            done,
            total: Math.max(total, done + 1),
            message: item.path.split("/").at(-1) ?? "",
          });
          // As the user turned it: a model sees people upright.
          const preview = await thumbnail(
            photos.root,
            photos.resolve(item.path),
            item.sha256,
            "s",
            item.rotation,
          );
          // Files from before fingerprints existed get one from their preview; a photo no tool can
          // read gets an empty fingerprint and scores, so it isn't tried again and again.
          if (!item.phash) {
            const phash = preview ? await dhash(preview) : undefined;
            await photos.setHash(item.path, phash ?? "0".repeat(16));
          }
          // One look gives the tags and the vector for search; a photo no tool can read gets
          // empty scores and no vector, and is not tried again until it changes.
          const look = preview ? await vision.look(preview).catch(() => undefined) : undefined;
          if (!item.scored) {
            const scores = look?.scores ?? {};
            await photos.setModelTags(item.path, scores);
            if (Object.values(scores).some((s) => s >= SURE)) tagged++;
          }
          photos.setVector(item.sha256, vision.model, look?.vector ?? new Float32Array(0));
          done++;
        }
      }
      onProgress({ phase: "Looking for copies", done, total: done });
      const copies = await photos.scanCopies();
      return { photos: done, tagged, copies };
    },
  },
];

/** Keeps a library's calendars or address books in step with a CalDAV or CardDAV account. */
function davSyncKind(id: string, app: "calendar" | "contacts"): ImportKind {
  return {
    id,
    app,
    hidden: true,
    label: "Sync an account",
    hint: "Copies in what changed in a CalDAV or CardDAV account's calendars or address books.",
    accept: "",
    async run({ library, options, onProgress, dav }) {
      const lib = library as CalendarLibrary | ContactsLibrary;
      const kind = app === "contacts" ? "carddav" : "caldav";
      const name = String(options.account ?? "");
      const account = (await readAccounts(lib.root, kind)).find((a) => a.name === name);
      if (!account) throw new Error("this account isn't there any more");
      const password = dav?.password(name);
      if (!password) throw new Error("the password isn't stored any more; give it again");
      const summary = await syncDavAccount(
        lib.store,
        account,
        basicAuth(account.username, password),
        (done, total, what) => onProgress({ phase: "Syncing", done, total, message: what }),
      );
      return summary as unknown as Record<string, unknown>;
    },
  };
}
