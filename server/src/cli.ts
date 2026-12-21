#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// The Allod command line: the server, its users, and imports into Photos, Messages and Mail.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { accountFolder, MailLibrary } from "@allod/mail-server";
import { MessageLibrary } from "@allod/messages-server";
import {
  type LibraryWarning,
  loadOrCreateConfig,
  PhotoLibrary,
  saveConfig,
} from "@allod/photos-server";
import { importFiles } from "@allod/source-files";
import {
  importTakeout,
  type ProgressEvent,
  type TakeoutSummary,
} from "@allod/source-google-takeout";
import { syncAccount } from "@allod/source-imap";
import { importMbox } from "@allod/source-mbox";
import { defaultSignalFolder, importSignalBackup, importSignalDesktop } from "@allod/source-signal";
import { importTelegramExport } from "@allod/source-telegram";
import { importThreemaBackup } from "@allod/source-threema";
import { type DateOrder, importWhatsAppBackup, importWhatsAppExport } from "@allod/source-whatsapp";
import pc from "picocolors";
import { Context } from "./context.ts";
import { serve } from "./serve.ts";
import { thumbnailBytes } from "./thumbs.ts";

const HELP = `${pc.bold("allod")} – your data, owned outright

${pc.bold("Usage")}
  allod serve [--data <folder>] [--config <folder>] [--import <folder>] [--port 8080] [--trust-proxy]
              [--public-port 8081 [--public-url https://share.example.org]]
  allod users add <username> [--admin] [--name <name>] [--quota 50GB]
  allod users list
  allod photos import google-takeout <part>... --library <folder>
  allod photos import files <file, folder or zip>... --library <folder>
  allod photos scan --library <folder> [--folder <your photos> [--write]]
  allod messages import telegram|signal|signal-backup|threema|whatsapp-backup … --library <folder>
  allod photos reindex --library <folder>
  allod messages import whatsapp <export>... --library <folder>
  allod mail import mbox <file or folder>... --library <folder> [--account <name>]
  allod mail sync --library <folder> --account <name> [--host … --user …]
  allod mail reindex --library <folder>
  allod seal open <folder> --out <new folder> [--identity <key file> | --locked <identity.age>]

${pc.bold("Seal")}
  open: a plain copy of a folder with encrypted things in it (a place of Files, a Photos
  library), without the app: encrypted files and folders under their own names, encrypted
  photos under the names they came with. The folder itself is not changed. The key comes from
  --identity (a file with AGE-SECRET-KEY-PQ-1…), from --locked (users/<name>/.allod-keys/
  identity.age, with the passphrase from ALLOD_PASSPHRASE or a prompt), or else from your 24
  recovery words (ALLOD_RECOVERY_WORDS or a prompt).

${pc.bold("Serve")}
  Runs the Allod server with its web app: photos, messages, imports, users.
  --data <folder>    Where user data lives (or ALLOD_DATA; default ./data).
  --config <folder>  Accounts, sessions, jobs and settings (or ALLOD_CONFIG; default "config"
                     next to the data folder). Keep it apart from the data you share.
  --import <folder>  A folder admins may import from (or ALLOD_IMPORT; repeatable).
  --port, --host     Where to listen (or PORT and HOST; default 8080 on 0.0.0.0).
  --trust-proxy      Behind a reverse proxy: read the client's address from X-Forwarded-For
                     (or ALLOD_TRUST_PROXY=1). Only with a proxy in front.
  --public-port      A second port for the internet that opens share links and nothing else:
                     no sign-in, no app, no WebDAV (or ALLOD_PUBLIC_PORT; on --host, or
                     ALLOD_PUBLIC_HOST). Put it behind a reverse proxy with HTTPS.
  --public-url       Where share links are opened from outside, e.g. https://share.example.org
                     (or ALLOD_PUBLIC_URL): new links are given with it.
  The first visit asks for a setup code that the server prints in its log.

${pc.bold("Users")}
  The password comes from ALLOD_PASSWORD or a prompt. Takes --data and --config like serve.

${pc.bold("Import a Google Photos Takeout")}
  <part>             Takeout parts: .zip, .tgz or unpacked folders. Give all parts of one
                     export together; a folder can be split across parts. A folder that
                     holds .zip or .tgz files stands for all of them.
  --library <folder> The Photos library (created if it doesn't exist).
  --album-prefix <p> Put Google's albums in a folder below albums/, e.g. "Google".
  --source-id <id>   Id of this source in the library (default: google-takeout).

  Running the same import again is safe: files already imported are skipped.

${pc.bold("Import WhatsApp chats")}
  <export>           Chat exports ("Export chat" in WhatsApp, with media): a .zip, an
                     unpacked folder, or the .txt with its media beside it. A folder of
                     .zip exports stands for all of them.
  --library <folder> The Messages archive (created if it doesn't exist).
  --me <name>        Your name as it appears in the chat, to mark your messages.
  --title <name>     The chat's name, if the file name doesn't tell it.
  --date-order <o>   dmy, mdy or ymd, if the dates are ambiguous (01/02/24).

  Importing a newer export of the same chat adds only what is new.

${pc.bold("Import a WhatsApp backup, Telegram, Signal and Threema")}
  allod messages import whatsapp-backup <folder or database> --library <folder> [--key <hex>] [--me <name>]
                     The whole WhatsApp history: Android's WhatsApp folder and the 64-digit key of
                     the encrypted backup, or an unencrypted iPhone backup. Merges with exports.
  allod messages import telegram <export folder or .zip> --library <folder> [--only <name>]
                     Telegram Desktop's export as JSON (all chats or one).
  allod messages import signal [<Signal folder>] --library <folder> [--key <hex>] [--only <name>]
                     Signal Desktop's data; the folder defaults to where Signal keeps it.
  allod messages import signal-backup <SignalBackups folder> --library <folder> [--only <name>]
                     Signal's on-device backup (Android or iPhone: Settings → Chats → Chat
                     backups). The recovery key is asked for (or ALLOD_SIGNAL_KEY).
  --only <name>      Telegram and Signal: import only chats whose names contain this.
  allod messages import threema <backup.zip> --library <folder> --password <p> [--me <name>]
                     A Threema data backup from Android.

${pc.bold("Photos as they are")}
  allod photos import files <file, folder or zip>... --library <folder>
                     Plain photos and videos; folders become albums.
  allod photos scan --library <folder> [--folder <your photos> [--write]]
                     Reads a folder of yours in place: nothing in it is renamed, moved or
                     written; imports go to its Imports/ subfolder; its folders are the albums.
                     Allod's own data stays in --library. With --write, deleting and keeping the
                     better copy change files there; without, they only hide them. Run it again
                     (without --folder) to pick up what changed.

${pc.bold("Mail")}
  allod mail import mbox <file, folder or Takeout .zip>... --library <folder> [--account <name>]
                     .mbox files: Google Takeout's Mail (Gmail's labels decide the folder and are
                     kept), Thunderbird or Apple Mail. Each message is stored once, as a file in a
                     Maildir. The account is found in the mail if not given.
  allod mail sync --library <folder> --account <name>
                     Copies new mail from the account's IMAP server (as account.toml says) and
                     follows flags. The password comes from ALLOD_MAIL_PASSWORD or a prompt; it is
                     not stored. Gmail and others need an app password.
                     To set up the account first: --host imap.example.org [--port 993]
                     [--user <name>] [--starttls] (port 143 and STARTTLS instead of TLS).
  allod mail reindex --library <folder>
                     Reads the Maildirs again and rebuilds .allod/index.sqlite.

${pc.bold("Rebuild the index")}
  allod photos reindex --library <folder>
                     Rebuilds .allod/index.sqlite from the sidecars.
`;

const isTTY = process.stdout.isTTY === true;

/** pnpm runs scripts in the workspace root; paths are meant relative to where the user is. */
const cwd = process.env.INIT_CWD ?? process.cwd();
const fromCwd = (path: string) => resolve(cwd, path);

function fail(message: string): never {
  process.stderr.write(`${pc.red("error")} ${message}\n`);
  process.exit(1);
}

function number(n: number): string {
  return n.toLocaleString("en-US");
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${number(n)} ${n === 1 ? one : many}`;
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function bar(fraction: number, width = 24): string {
  const filled = Math.round(Math.max(0, Math.min(1, fraction)) * width);
  return pc.green("█".repeat(filled)) + pc.dim("░".repeat(width - filled));
}

class Status {
  private last = 0;
  private visible = false;

  update(line: string, force = false): void {
    if (!isTTY) return;
    const now = Date.now();
    if (!force && now - this.last < 100) return;
    this.last = now;
    const width = process.stdout.columns ?? 100;
    process.stdout.write(`\r\x1b[2K${truncate(line, width - 1)}`);
    this.visible = true;
  }

  print(line: string): void {
    this.clear();
    process.stdout.write(`${line}\n`);
  }

  clear(): void {
    if (this.visible) process.stdout.write("\r\x1b[2K");
    this.visible = false;
  }
}

function truncate(text: string, width: number): string {
  // Count visible characters only (colour codes take no space).
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI colour codes
  const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
  return plain.length <= width ? text : `${plain.slice(0, Math.max(0, width - 1))}…`;
}

async function importGoogleTakeout(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      library: { type: "string" },
      "album-prefix": { type: "string" },
      "source-id": { type: "string" },
    },
  });
  if (!values.library) fail("--library <folder> is missing");
  if (positionals.length === 0) fail("give the Takeout parts to import (.zip, .tgz or folders)");

  const root = fromCwd(values.library);
  const status = new Status();
  const warned = new Set<string>();
  const onWarning = (w: LibraryWarning) => {
    if (warned.has(w.message)) return;
    warned.add(w.message);
    status.print(`${pc.yellow("warning")} ${w.message}${w.path ? pc.dim(` (${w.path})`) : ""}`);
  };

  const isNew = !existsSync(join(root, "allod.toml"));
  const library = await PhotoLibrary.open(root, { onWarning, thumbnails: thumbnailBytes });
  const started = Date.now();
  process.stdout.write(`${pc.bold("Importing Google Photos Takeout")} into ${pc.cyan(root)}\n`);
  if (isNew) {
    process.stdout.write(
      pc.dim(
        `New library: settings in allod.toml. Times without a zone are read as ${library.config.layout.defaultTimezone}.\n`,
      ),
    );
  }
  process.stdout.write("\n");

  const onProgress = (event: ProgressEvent) => {
    switch (event.phase) {
      case "scan":
        status.update(
          `${pc.dim("Reading")} ${event.part} ${pc.dim(`(${event.partIndex + 1}/${event.parts})`)}  ${number(event.files)} files`,
        );
        if (!isTTY && event.files > 0) {
          process.stdout.write(`Read ${event.part}: ${number(event.files)} files\n`);
        }
        break;
      case "plan":
        status.print(
          `Found ${pc.bold(number(event.mediaFiles))} photos and videos, ${plural(event.albums, "album")}` +
            (event.alreadyDone > 0
              ? pc.dim(` (${number(event.alreadyDone)} imported before)`)
              : ""),
        );
        break;
      case "import": {
        const fraction = event.total === 0 ? 1 : event.done / event.total;
        const name = event.path.split("/").at(-1) ?? "";
        status.update(
          `${bar(fraction)} ${String(Math.floor(fraction * 100)).padStart(3)}%  ${number(event.done)}/${number(event.total)}  ${pc.dim(name)}`,
        );
        if (!isTTY && event.done % 1000 === 0) {
          process.stdout.write(`${number(event.done)}/${number(event.total)}\n`);
        }
        break;
      }
      case "error":
        status.print(`${pc.red("error")} ${event.path}: ${event.message}`);
        break;
    }
  };

  let summary: TakeoutSummary;
  try {
    const options: Parameters<typeof importTakeout>[2] = { onProgress };
    if (values["album-prefix"]) options.albumPrefix = values["album-prefix"];
    if (values["source-id"]) options.sourceId = values["source-id"];
    summary = await importTakeout(library, expandParts(positionals.map(fromCwd)), options);
  } finally {
    status.clear();
    await library.close();
  }
  printSummary(summary, Date.now() - started);
}

function printSummary(s: TakeoutSummary, ms: number): void {
  const row = (label: string, value: number, note: string, highlight?: (t: string) => string) => {
    const v = number(value).padStart(9);
    return `  ${label.padEnd(12)}${highlight && value > 0 ? highlight(v) : v}  ${pc.dim(note)}`;
  };
  const lines = [
    "",
    `${pc.green("✔")} ${pc.bold("Done")} in ${duration(ms)}.` +
      (s.added > 0
        ? ` ${plural(s.added, "photo and video", "photos and videos")} ${s.added === 1 ? "is" : "are"} now yours.`
        : ""),
    "",
    row("Added", s.added, "photos and videos in library/ and received/", pc.green),
    row("Duplicates", s.duplicates, "already there; albums linked, details merged"),
    row("Undated", s.undated, "no trustworthy date: library/undated/, to fix later", pc.yellow),
    row("Received", s.received, "messenger media and downloads: received/, outside the timeline"),
    row("Albums", s.albums.length, "folders of hard links in albums/"),
  ];
  if (s.skipped > 0) lines.push(row("Skipped", s.skipped, "by the origin rules in allod.toml"));
  if (s.trashed > 0) lines.push(row("Trash", s.trashed, "in Google's trash, not imported"));
  if (s.deleted > 0) lines.push(row("Deleted", s.deleted, "you deleted these before; kept out"));
  if (s.replaced > 0)
    lines.push(row("Replaced", s.replaced, "better copies took a worse one's place"));
  if (s.worse > 0)
    lines.push(row("Worse copy", s.worse, "the library has these in better quality"));
  if (s.alreadyDone > 0) lines.push(row("Before", s.alreadyDone, "imported in an earlier run"));
  if (s.withoutSidecar > 0) {
    lines.push(row("No sidecar", s.withoutSidecar, "Google's JSON not found; file metadata used"));
  }
  lines.push(row("Errors", s.errors.length, s.errors.length > 0 ? "see above" : "", pc.red), "");
  process.stdout.write(`${lines.join("\n")}\n`);
  if (s.errors.length > 0) process.exitCode = 1;
}

/**
 * A folder of downloaded parts (takeout-…-001.zip, -002.zip) stands for its archives, so one
 * argument is enough, also where no shell expands a glob (docker run). An unpacked Takeout
 * folder stays as it is.
 */
function expandParts(paths: string[]): string[] {
  return paths.flatMap((path) => {
    if (!existsSync(path) || !statSync(path).isDirectory()) return [path];
    const entries = readdirSync(path);
    if (entries.includes("Takeout")) return [path];
    const archives = entries
      .filter((name) => /\.(zip|tgz|tar\.gz|tar)$/i.test(name))
      .sort()
      .map((name) => join(path, name));
    return archives.length > 0 ? archives : [path];
  });
}

function serverDirs(values: {
  data?: string | undefined;
  config?: string | undefined;
  import?: string[] | undefined;
}) {
  const data = fromCwd(values.data ?? process.env.ALLOD_DATA ?? "data");
  const config = values.config ?? process.env.ALLOD_CONFIG;
  const roots =
    values.import && values.import.length > 0
      ? values.import
      : (process.env.ALLOD_IMPORT ?? (existsSync("/import") ? "/import" : ""))
          .split(":")
          .filter(Boolean);
  return {
    dataDir: data,
    ...(config ? { configDir: fromCwd(config) } : {}),
    importRoots: roots.map(fromCwd),
  };
}

async function serveCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      port: { type: "string" },
      host: { type: "string" },
      data: { type: "string" },
      config: { type: "string" },
      import: { type: "string", multiple: true },
      "trust-proxy": { type: "boolean" },
      "public-port": { type: "string" },
      "public-url": { type: "string" },
    },
  });
  const portOf = (given: string) => {
    const port = Number(given);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) fail(`not a port: ${given}`);
    return port;
  };
  const port = portOf(values.port ?? process.env.PORT ?? "8080");
  const publicGiven = values["public-port"] ?? process.env.ALLOD_PUBLIC_PORT;
  const publicPort = publicGiven ? portOf(publicGiven) : undefined;
  if (publicPort === port) fail("the public port must be another than --port");
  const publicUrl = values["public-url"] ?? process.env.ALLOD_PUBLIC_URL;
  if (publicUrl && !/^https?:\/\/[^/?#\s]+\/?$/.test(publicUrl))
    fail(`--public-url: an address like https://share.example.org, not ${publicUrl}`);
  const host = values.host ?? process.env.HOST ?? "0.0.0.0";
  const server = await serve({
    port,
    host,
    ...(publicPort === undefined
      ? {}
      : { publicPort, publicHost: process.env.ALLOD_PUBLIC_HOST || host }),
    ...(publicUrl ? { publicUrl } : {}),
    ...serverDirs(values),
    trustProxy:
      values["trust-proxy"] === true || /^(1|true|yes)$/i.test(process.env.ALLOD_TRUST_PROXY ?? ""),
  });
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    process.stdout.write(`${signal}: stopping\n`);
    server.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

/** `allod users add|list`: the password comes from ALLOD_PASSWORD or a prompt. */
async function usersCommand(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      data: { type: "string" },
      config: { type: "string" },
      admin: { type: "boolean" },
      name: { type: "string" },
      quota: { type: "string" },
    },
  });
  // Jobs are the server's: this may run beside it.
  const context = new Context({ ...serverDirs(values), runJobs: false });
  try {
    if (command === "list") {
      for (const u of context.state.users()) {
        process.stdout.write(
          `${u.username.padEnd(20)} ${u.isAdmin ? "admin" : "user "} ${u.disabled ? pc.red("disabled") : ""}\n`,
        );
      }
      return;
    }
    if (command !== "add" || !positionals[0])
      fail("usage: allod users add <username> [--admin] [--name <name>] [--quota 50GB]");
    const password =
      process.env.ALLOD_PASSWORD ?? (await prompt(`Password for ${positionals[0]}: `));
    const user = await context.createUser({
      username: positionals[0].toLowerCase(),
      password,
      displayName: values.name ?? "",
      isAdmin: values.admin === true,
      quotaBytes: values.quota ? parseBytes(values.quota) : null,
    });
    process.stdout.write(
      `${pc.green("✔")} Created ${pc.bold(user.username)}${user.isAdmin ? " (admin)" : ""}\n`,
    );
  } finally {
    await context.close();
  }
}

function parseBytes(text: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?$/i.exec(text.trim());
  if (!m) fail(`not a size: ${text} (e.g. 50GB)`);
  const unit = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12 }[(m[2] ?? "b").toLowerCase() as "b"];
  return Math.round(Number(m[1]) * unit);
}

/** Asks for a password without showing what is typed. */
async function prompt(question: string): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const { Writable } = await import("node:stream");
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!muted) process.stdout.write(chunk, encoding);
      done();
    },
  });
  const rl = createInterface({
    input: process.stdin,
    output,
    terminal: process.stdin.isTTY === true,
  });
  try {
    const answer = rl.question(question);
    muted = true;
    return await answer;
  } finally {
    muted = false;
    process.stdout.write("\n");
    rl.close();
  }
}

/**
 * Asks for a key without showing it, line after line until it has `length` letters and digits:
 * a key copied over several lines (as Signal shows it) arrives whole.
 */
async function promptKey(question: string, length: number): Promise<string> {
  const { createInterface } = await import("node:readline");
  const { Writable } = await import("node:stream");
  // One reader for all lines: a pasted key's further lines are already in its buffer.
  const output = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  process.stdout.write(question);
  const rl = createInterface({
    input: process.stdin,
    output,
    terminal: process.stdin.isTTY === true,
  });
  let key = "";
  const count = () => key.replace(/[^0-9a-z]/gi, "").length;
  try {
    return await new Promise<string>((resolve) => {
      rl.on("line", (line) => {
        key += line;
        if (count() >= length || !line.trim()) resolve(key);
        else process.stdout.write(`\n  ${count()} of ${length} so far, go on: `);
      });
      rl.on("close", () => resolve(key));
    });
  } finally {
    process.stdout.write("\n");
    rl.close();
  }
}

/** `allod seal open`: a plain copy of a folder with encrypted things in it. */
async function sealOpen(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      out: { type: "string" },
      identity: { type: "string" },
      locked: { type: "string" },
    },
  });
  const from = positionals[0];
  if (!from || !values.out) fail("allod seal open <folder> --out <new folder>");
  if (existsSync(values.out) && readdirSync(values.out).length)
    fail(`${values.out} isn't empty; give a new folder`);
  const { keyPairFromWords, unlockIdentity } = await import("@allod/seal");
  let identity: string;
  try {
    if (values.identity) {
      identity =
        /AGE-SECRET-KEY-PQ-1[0-9A-Z]+/.exec(readFileSync(values.identity, "utf8"))?.[0] ??
        fail(`no AGE-SECRET-KEY-PQ-1… in ${values.identity}`);
    } else if (values.locked) {
      const passphrase = process.env.ALLOD_PASSPHRASE ?? (await prompt("Passphrase: "));
      identity = await unlockIdentity(new Uint8Array(readFileSync(values.locked)), passphrase);
    } else {
      const words = process.env.ALLOD_RECOVERY_WORDS ?? (await prompt("Your 24 recovery words: "));
      identity = (await keyPairFromWords(words)).identity;
    }
  } catch (error) {
    fail((error as Error).message);
  }
  const { openSealedTree } = await import("./seal-open.ts");
  const started = Date.now();
  const summary = await openSealedTree(from, values.out, identity);
  process.stdout.write(
    `${pc.green("✓")} ${plural(summary.decrypted, "file")} decrypted, ${plural(summary.copied, "plain file")} copied into ${pc.cyan(values.out)} in ${duration(Date.now() - started)}\n`,
  );
  if (summary.failed.length) {
    process.stdout.write(
      `${pc.yellow("!")} ${plural(summary.failed.length, "thing")} didn't open with this key:\n`,
    );
    for (const f of summary.failed.slice(0, 20)) process.stdout.write(`  ${f}\n`);
    process.exitCode = 1;
  }
}

/** A folder of chat exports (.zip) stands for each of them; an unpacked export stays as it is. */
function expandChatExports(paths: string[]): string[] {
  return paths.flatMap((path) => {
    if (!existsSync(path) || !statSync(path).isDirectory()) return [path];
    const entries = readdirSync(path);
    if (entries.some((n) => n === "_chat.txt" || /^whatsapp.*\.txt$/i.test(n))) return [path];
    const zips = entries.filter((n) => /\.zip$/i.test(n)).sort();
    return zips.length > 0 ? zips.map((n) => join(path, n)) : [path];
  });
}

async function importWhatsApp(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      library: { type: "string" },
      me: { type: "string" },
      title: { type: "string" },
      "date-order": { type: "string" },
    },
  });
  if (!values.library) fail("--library <folder> is missing");
  if (positionals.length === 0) fail("give the chat exports to import (.zip, folder or .txt)");
  const order = values["date-order"];
  if (order && order !== "dmy" && order !== "mdy" && order !== "ymd") {
    fail("--date-order: dmy, mdy or ymd");
  }
  const exports = expandChatExports(positionals.map(fromCwd));
  if (values.title && exports.length > 1) fail("--title works with one export at a time");

  const root = fromCwd(values.library);
  const library = await MessageLibrary.open(root);
  process.stdout.write(`${pc.bold("Importing WhatsApp chats")} into ${pc.cyan(root)}\n\n`);
  let failed = 0;
  let added = 0;
  for (const path of exports) {
    const options: Parameters<typeof importWhatsAppExport>[2] = {};
    if (values.me) options.me = values.me;
    if (values.title) options.title = values.title;
    if (order) options.dateOrder = order as DateOrder;
    try {
      const r = await importWhatsAppExport(library, path, options);
      added += r.added;
      const media = r.media > 0 ? `, ${plural(r.media, "file")}` : "";
      const before = r.existing > 0 ? pc.dim(` (${number(r.existing)} known)`) : "";
      process.stdout.write(
        `${pc.green("✔")} ${pc.bold(r.title)}  ${plural(r.added, "new message")}${media}${before}\n`,
      );
      if (r.omitted > 0) {
        process.stdout.write(
          pc.dim(
            `  ${plural(r.omitted, "message")} without their media (left out of the export)\n`,
          ),
        );
      }
      if (r.dateOrderGuessed) {
        process.stdout.write(
          `  ${pc.yellow("note")} dates could be day/month or month/day; read as ${r.dateOrder}. Use --date-order if wrong.\n`,
        );
      }
    } catch (error) {
      failed++;
      process.stdout.write(`${pc.red("✘")} ${path}: ${(error as Error).message}\n`);
    }
  }
  process.stdout.write(
    `\n${pc.green("✔")} ${pc.bold("Done.")} ${plural(added, "message")} from ${plural(exports.length - failed, "chat")} ${added === 1 ? "is" : "are"} now yours.\n`,
  );
  if (failed > 0) process.exitCode = 1;
}

async function importMessenger(
  service: "telegram" | "signal" | "signal-backup" | "threema" | "whatsapp-backup",
  args: string[],
): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      library: { type: "string" },
      key: { type: "string" },
      password: { type: "string" },
      me: { type: "string" },
      only: { type: "string" },
    },
  });
  if (!values.library) fail("--library <folder> is missing");
  const input =
    positionals[0] !== undefined
      ? fromCwd(positionals[0])
      : service === "signal"
        ? defaultSignalFolder()
        : fail(`give the ${service} export to import`);
  const root = fromCwd(values.library);
  const library = await MessageLibrary.open(root);
  const names = {
    telegram: "Telegram",
    signal: "Signal",
    "signal-backup": "a Signal backup",
    threema: "Threema",
    "whatsapp-backup": "a WhatsApp backup",
  };
  process.stdout.write(
    `${pc.bold(`Importing ${names[service]}`)} from ${pc.cyan(input)} into ${pc.cyan(root)}\n\n`,
  );
  const status = new Status();
  const onProgress = (done: number, total: number, title: string) =>
    status.update(
      `${bar(total ? done / total : 1)} ${number(done)}/${number(total)}  ${pc.dim(title)}`,
    );
  const common = { onProgress, ...(values.only ? { only: values.only } : {}) };
  let summary: {
    chats: { title: string; added: number; existing: number; media: number; omitted: number }[];
    added: number;
  };
  try {
    if (service === "telegram") summary = await importTelegramExport(library, input, common);
    else if (service === "whatsapp-backup") {
      summary = await importWhatsAppBackup(library, input, {
        onProgress,
        ...(values.key ? { key: values.key } : {}),
        ...(values.me ? { me: values.me } : {}),
      });
    } else if (service === "signal-backup") {
      // The recovery key opens the account: asked for, not shown, unless it is in the environment.
      const key =
        values.key ??
        process.env.ALLOD_SIGNAL_KEY ??
        (await promptKey("Signal recovery key (64 letters and digits, not shown): ", 64));
      summary = await importSignalBackup(library, input, { ...common, key });
    } else if (service === "signal") {
      summary = await importSignalDesktop(library, input, {
        ...common,
        ...(values.key ? { key: values.key } : {}),
      });
    } else {
      summary = await importThreemaBackup(library, input, {
        onProgress,
        ...(values.password ? { password: values.password } : {}),
        ...(values.me ? { me: values.me } : {}),
      });
    }
  } finally {
    status.clear();
  }
  for (const c of summary.chats) {
    const media = c.media > 0 ? `, ${plural(c.media, "file")}` : "";
    const before = c.existing > 0 ? pc.dim(` (${number(c.existing)} known)`) : "";
    process.stdout.write(
      `${pc.green("✔")} ${pc.bold(c.title)}  ${plural(c.added, "new message")}${media}${before}\n`,
    );
  }
  process.stdout.write(
    `\n${pc.green("✔")} ${pc.bold("Done.")} ${plural(summary.added, "message")} from ${plural(summary.chats.length, "chat")} ${summary.added === 1 ? "is" : "are"} now yours.\n`,
  );
}

async function importPlainFiles(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { library: { type: "string" } },
  });
  if (!values.library) fail("--library <folder> is missing");
  if (positionals.length === 0) fail("give the photos, folders or zips to import");
  const library = await PhotoLibrary.open(fromCwd(values.library));
  const status = new Status();
  try {
    const s = await importFiles(library, positionals.map(fromCwd), {
      onProgress: (done, total, name) =>
        status.update(
          `${bar(total ? done / total : 1)} ${number(done)}/${number(total)}  ${pc.dim(name)}`,
        ),
    });
    status.clear();
    process.stdout.write(
      `${pc.green("✔")} ${number(s.added)} added, ${number(s.duplicates)} already there, ${number(s.albums)} albums` +
        `${s.ignored ? pc.dim(`, ${number(s.ignored)} other files left out`) : ""}\n`,
    );
  } finally {
    status.clear();
    await library.close();
  }
}

async function scanFolder(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      library: { type: "string" },
      folder: { type: "string" },
      write: { type: "boolean" },
    },
  });
  if (!values.library) fail("--library <folder> is missing");
  const root = fromCwd(values.library);
  if (values.folder) {
    const folder = fromCwd(values.folder);
    if (!existsSync(folder) || !statSync(folder).isDirectory()) fail(`${folder} is not a folder`);
    mkdirSync(root, { recursive: true });
    const config = await loadOrCreateConfig(root);
    config.inPlace = {
      folder,
      imports: config.inPlace?.imports ?? "Imports",
      write: values.write === true,
    };
    await saveConfig(root, config);
  }
  const library = await PhotoLibrary.open(root);
  if (!library.folder) {
    await library.close();
    fail("this library reads no folder in place yet: give it one with --folder");
  }
  process.stdout.write(`${pc.bold("Reading")} ${pc.cyan(library.folder as string)}\n\n`);
  const status = new Status();
  try {
    const s = await library.scanFolder((done, total, name) =>
      status.update(
        `${bar(total ? done / total : 1)} ${number(done)}/${number(total)}  ${pc.dim(name)}`,
      ),
    );
    status.clear();
    const rows: [string, number][] = [
      ["Photos and videos", s.files],
      ["New", s.added],
      ["Changed", s.changed],
      ["Moved", s.moved],
      ["Gone", s.gone],
      ["Hidden", s.hidden],
      ["Second copies", s.copies],
    ];
    for (const [label, n] of rows)
      if (n || label === "Photos and videos")
        process.stdout.write(`  ${label.padEnd(18)} ${number(n).padStart(7)}\n`);
  } finally {
    status.clear();
    await library.close();
  }
}

async function reindex(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { library: { type: "string" } } });
  if (!values.library) fail("--library <folder> is missing");
  const library = await PhotoLibrary.open(fromCwd(values.library));
  try {
    const count = await library.rebuildIndex();
    process.stdout.write(`${pc.green("✔")} Indexed ${number(count)} files\n`);
  } finally {
    await library.close();
  }
}

async function mailCommand(command: string | undefined, args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      library: { type: "string" },
      account: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      user: { type: "string" },
      starttls: { type: "boolean" },
    },
  });
  if (!values.library) fail("--library <folder> is missing");
  const root = fromCwd(values.library);
  const library = await MailLibrary.open(root);
  const status = new Status();
  try {
    if (command === "reindex") {
      const count = await library.rebuild((done, total) =>
        status.update(`${bar(total ? done / total : 1)} ${number(done)}/${number(total)}`),
      );
      status.clear();
      process.stdout.write(`${pc.green("✔")} Indexed ${plural(count, "message")}\n`);
      return;
    }
    if (command === "import") {
      if (positionals[0] !== "mbox")
        fail("usage: allod mail import mbox <file or folder>... --library <folder>");
      const inputs = positionals.slice(1).map(fromCwd);
      if (inputs.length === 0) fail("give the .mbox files (or the Takeout) to import");
      process.stdout.write(`${pc.bold("Importing mail")} into ${pc.cyan(root)}\n\n`);
      const s = await importMbox(library, inputs, {
        ...(values.account ? { account: values.account } : {}),
        onProgress: (p) =>
          status.update(
            `${bar(p.total ? p.done / p.total : 0)} ${number(p.messages)} messages  ${pc.dim(p.file.split("/").at(-1) ?? "")}`,
          ),
      });
      status.clear();
      process.stdout.write(
        `${pc.green("✔")} ${pc.bold(s.account)}: ${plural(s.added, "new message")}` +
          (s.duplicates ? pc.dim(`, ${number(s.duplicates)} already there`) : "") +
          (s.deleted ? pc.dim(`, ${number(s.deleted)} deleted before`) : "") +
          "\n",
      );
      for (const [folder, n] of Object.entries(s.folders))
        process.stdout.write(`  ${folder.padEnd(24)} ${number(n).padStart(7)}\n`);
      if (s.damaged > 0)
        process.stdout.write(
          `${pc.yellow("note")} ${plural(s.damaged, "message")} couldn't be read and were skipped\n`,
        );
      return;
    }
    if (command === "sync") {
      if (!values.account) fail("--account <name> is missing");
      const name = accountFolder(values.account);
      let account = await library.account(name);
      if (values.host) {
        const tls = values.starttls !== true;
        account = {
          ...(account ?? { name }),
          name,
          source: "imap",
          imap: {
            host: values.host,
            port: Number(values.port ?? (tls ? 993 : 143)),
            tls,
            user: values.user ?? values.account,
            every: account?.imap?.every ?? 15,
          },
        };
        if (values.account.includes("@")) account.address = values.account;
        await library.saveAccount(account);
      }
      if (!account?.imap) fail(`${name} has no IMAP server yet: give --host (and --user)`);
      const password =
        process.env.ALLOD_MAIL_PASSWORD ??
        (await prompt(`App password for ${account.imap.user} at ${account.imap.host}: `));
      const s = await syncAccount(library, account, password, {
        onProgress: (p) =>
          status.update(
            p.total
              ? `${bar((p.done ?? 0) / p.total)} ${number(p.done ?? 0)}/${number(p.total)}  ${pc.dim(p.message ?? "")}`
              : `${pc.dim(p.phase)} ${p.message ?? ""}`,
          ),
      });
      status.clear();
      process.stdout.write(
        `${pc.green("✔")} ${pc.bold(s.account)}: ${plural(s.added, "new message")} from ${plural(s.folders, "folder")}` +
          (s.updated ? `, ${plural(s.updated, "change")} of flags` : "") +
          (s.duplicates ? pc.dim(`, ${number(s.duplicates)} already there`) : "") +
          "\n",
      );
      return;
    }
    fail("usage: allod mail import mbox|sync|reindex … --library <folder>");
  } finally {
    status.clear();
    library.close();
  }
}

async function main(argv: string[]): Promise<void> {
  const [app, command, ...rest] = argv;
  if (!app || app === "help" || app === "--help" || app === "-h") {
    process.stdout.write(HELP);
    return;
  }
  if (app === "photos" && command === "import" && rest[0] === "google-takeout") {
    return importGoogleTakeout(rest.slice(1));
  }
  if (app === "photos" && command === "reindex") return reindex(rest);
  if (app === "photos" && command === "scan") return scanFolder(rest);
  if (app === "photos" && command === "import" && rest[0] === "files") {
    return importPlainFiles(rest.slice(1));
  }
  if (app === "serve") return serveCommand(argv.slice(1));
  if (app === "seal" && command === "open") return sealOpen(rest);
  if (app === "mail") return mailCommand(command, rest);
  if (app === "users") return usersCommand(argv.slice(1));
  if (app === "messages" && command === "import" && rest[0] === "whatsapp") {
    return importWhatsApp(rest.slice(1));
  }
  if (
    app === "messages" &&
    command === "import" &&
    ["telegram", "signal", "signal-backup", "threema", "whatsapp-backup"].includes(rest[0] ?? "")
  ) {
    return importMessenger(
      rest[0] as "telegram" | "signal" | "signal-backup" | "threema" | "whatsapp-backup",
      rest.slice(1),
    );
  }
  process.stderr.write(HELP);
  fail(`unknown command: ${argv.join(" ")}`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  fail(error instanceof Error ? error.message : String(error));
});
