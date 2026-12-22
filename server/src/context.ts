// What the running server holds: its folders, the state database, the open libraries (one
// instance per library, shared by the web app and import jobs), usage, and the import queue.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CalendarLibrary } from "@allod/calendar-server";
import { ContactsLibrary, PhoneBook } from "@allod/contacts-server";
import { DocumentRenderer } from "@allod/documents-server";
import { FileBin, FileSpace } from "@allod/files-server";
import { MailLibrary } from "@allod/mail-server";
import { MessageLibrary } from "@allod/messages-server";
import { NotesLibrary } from "@allod/notes-server";
import {
  CONFIG_FILE,
  type LinkedFile,
  loadOrCreateConfig,
  PhotoLibrary,
  parseConfig,
  saveConfig,
} from "@allod/photos-server";
import { ArrivalSealer, encryptionRule } from "@allod/seal/node";
import { readAccounts as readDavAccounts } from "@allod/source-dav";
import type { ImapConnect } from "@allod/source-imap";
import { Arrivals } from "./arrivals.ts";
import { forgetDecrypted } from "./decrypt.ts";
import { sealArrival } from "./files-encryption.ts";
import { Imported } from "./imported.ts";
import { type ImportKind, importKinds, type Progress } from "./imports.ts";
import { Keys } from "./keys.ts";
import { directLink, LinkError, openLink, pull, safeName, withExtension } from "./links.ts";
import { LiveDocs } from "./live-docs.ts";
import { closeFileIndexes, dropFileIndex, freshIndex, placesOf, staleFileIndex } from "./search.ts";
import { Secrets } from "./secrets.ts";
import {
  type App,
  type Job,
  type Library,
  type LibraryAccess,
  type Share,
  State,
  StateError,
  type Upload,
  type User,
  uploadComplete,
} from "./state.ts";
import { closeThumbnails, thumbnailBytes } from "./thumbs.ts";
import { diskSpace, folderBytes, UsageCache } from "./usage.ts";
import { clipVision, type Vision } from "./vision.ts";
import { TreeWatch } from "./watch.ts";

export interface ContextOptions {
  /** Where user data lives: <data>/users/<name>/<app> by default. */
  dataDir: string;
  /**
   * The server's own configuration and state: accounts, sessions, jobs, settings (default: a
   * folder "config" next to the data folder). Kept apart from the data, which users copy freely.
   */
  configDir?: string;
  /** Folders admins may import from on the server (default: /import if it exists). */
  importRoots?: string[];
  /**
   * Behind a reverse proxy: take the client's address from the last X-Forwarded-For entry (the
   * one the proxy added), for the login throttle. Only set it when a proxy is in front.
   */
  trustProxy?: boolean;
  /**
   * The address share links are opened at from outside (https://share.example.org), when it
   * isn't the one the app is used at: new links are given with it.
   */
  publicUrl?: string;
  /** Scores pictures for automatic tags (default: CLIP, downloaded into the config folder). */
  /** The model that looks at pictures (tags, search); CLIP on this server by default. */
  vision?: Vision;
  /** Run import jobs (default true; the command line's `users` doesn't, the server does). */
  runJobs?: boolean;
  /** How mail accounts reach their IMAP servers (default imapflow; tests give a fake). */
  imap?: ImapConnect;
  /** Links to import may lead to this machine and its network (tests; never by default). */
  localLinks?: boolean;
  /** How soon a document people write in is written to its file (tests make it short). */
  liveSaveMs?: number;
  log?: (line: string) => void;
}

/** A folder in Files: a Files library, a Photos library's folder, or what someone shares. */
export interface Place {
  id: number;
  name: string;
  kind: PlaceKind;
  writable: boolean;
  /** Someone else's, or nobody's (an admin's mapped folder). */
  shared: boolean;
  /** Who shares it (kind "shared"). */
  by?: string;
}

export type PlaceKind = "files" | "photos" | "shared";

/** A place as a folder to browse and change (see `Context.space`). */
export interface OpenPlace {
  space: FileSpace;
  kind: PlaceKind;
  /** What to do after a change. */
  changed: () => void;
  /** Whose quota what is added counts against. */
  owner?: User;
  /** The library it is in, and where in it: for shared things not its top. */
  home: { libraryId: number; space: FileSpace; path: string };
  /** A single shared file: it can be edited (if writable), nothing else. */
  single?: true;
}

/** Ids of places that are shares, apart from the libraries' ids. */
const SHARE_PLACES = 1_000_000_000;
/** Names of encrypted things (ids, see packages/seal): those they are shared with can't open them. */
const ENCRYPTED_NAMES = /^[a-z2-7]{26}(\.age)?$/;

/** How often a job the server stopped during is started again before it counts as failed. */
const RESUME_LIMIT = 2;

export class Context {
  readonly dataDir: string;
  readonly configDir: string;
  readonly trustProxy: boolean;
  readonly publicUrl: string | undefined;
  readonly vision: Vision;
  /** Office files and PDFs as pages (OpenDocument.core). */
  readonly documents = new DocumentRenderer();
  /** Documents people write in together. */
  readonly live: LiveDocs;
  readonly state: State;
  readonly usage: UsageCache;
  readonly log: (line: string) => void;
  private readonly photos = new Map<string, Promise<PhotoLibrary>>();
  private readonly notes = new Map<string, NotesLibrary>();
  private readonly calendars = new Map<string, CalendarLibrary>();
  private readonly contactBooks = new Map<string, ContactsLibrary>();
  /** Per user: names for phone numbers from their contacts, read again after a while. */
  private readonly phoneBooks = new Map<number, { at: number; book: Promise<PhoneBook> }>();
  /** Encrypting on arrival, per place (its entry key in memory, at most an hour). */
  private readonly sealers = new Map<string, ArrivalSealer>();
  private readonly messages = new Map<string, Promise<MessageLibrary>>();
  private readonly mails = new Map<string, Promise<MailLibrary>>();
  /** Secrets the server keeps to work alone (mail passwords), encrypted; see secrets.ts. */
  readonly vault: Secrets;
  /**
   * Users' encryption keys: public keys and passphrase-locked identities on disk, identities
   * given for "Decrypt on the server" in memory only. See keys.ts.
   */
  readonly keys: Keys;
  readonly imap: ImapConnect | undefined;
  /** Mail jobs run apart from the others: a first sync can take hours. */
  private mailQueue: Promise<void> = Promise.resolve();
  private mailTimer: NodeJS.Timeout | undefined;
  private readonly defaultImportRoots: string[];
  private queue: Promise<void> = Promise.resolve();
  /** Live progress of running jobs, kept in memory and saved now and then. */
  readonly progress = new Map<number, Progress>();
  /** Secret options of queued jobs (a backup's password): only in memory, never saved. */
  private readonly secrets = new Map<number, Record<string, unknown>>();
  private readonly runJobs: boolean;
  private readonly localLinks: boolean;
  /** Links being fetched, by upload: stopped when the upload is removed. */
  private readonly fetches = new Map<string, { stop: AbortController; done: Promise<void> }>();

  constructor(options: ContextOptions) {
    this.dataDir = resolve(options.dataDir);
    this.configDir = resolve(options.configDir ?? join(dirname(this.dataDir), "config"));
    this.state = new State(join(this.configDir, "state.sqlite"), this.dataDir);
    // The last usage lives with the state (the config disk): showing it after a restart doesn't
    // walk the data disks.
    this.usage = new UsageCache({
      store: {
        load: () => this.state.setting("usage", {}),
        save: (all) => this.state.setSetting("usage", all),
      },
      // Changes tell when to walk again, not a timer: idle data disks may sleep.
      watch: (folders, onChange, onFail) =>
        new TreeWatch(folders, {
          onChange,
          onFail: (error) => {
            this.log(`usage: watching stopped (${error.message}); walked again after an hour`);
            onFail(error);
          },
          skip: (name) => name === ".allod",
          // Only below the data folder: a library elsewhere may be on a disk not mounted now.
          create: (folder) => folder.startsWith(this.dataDir + sep),
        }),
    });
    this.trustProxy = options.trustProxy ?? false;
    this.publicUrl = options.publicUrl?.replace(/\/+$/, "") || undefined;
    this.vision = options.vision ?? clipVision(this.configDir);
    this.defaultImportRoots = (options.importRoots ?? []).map((p) => resolve(p));
    this.log = options.log ?? ((line) => process.stdout.write(`${line}\n`));
    this.live = new LiveDocs(
      this.documents,
      this.log,
      options.liveSaveMs === undefined ? {} : { saveMs: options.liveSaveMs },
    );
    this.runJobs = options.runJobs ?? true;
    this.localLinks = options.localLinks ?? false;
    this.vault = new Secrets(this.configDir, this.state);
    this.keys = new Keys(this.dataDir);
    this.keys.onForget = () => {
      forgetDecrypted();
      // Mail opened with a key: the index in memory goes (made again for a key still held).
      for (const open of this.mails.values()) open.then((m) => m.lock()).catch(() => {});
      for (const open of this.messages.values()) open.then((m) => m.lock()).catch(() => {});
    };
    this.imap = options.imap;
    if (!this.runJobs) return;
    // Jobs that were running when the server stopped (an update, a restart) start again: imports
    // are safe to repeat. Not one that needs a password (the server keeps none), nor one that
    // was started again twice already: it may be what stops the server.
    for (const job of this.state.jobs({ status: "running", limit: 1000 })) {
      const needsSecret = ((job.options.secrets as string[] | undefined) ?? []).length > 0;
      const resumed = Number(job.options.resumed ?? 0);
      if (needsSecret || resumed >= RESUME_LIMIT) {
        this.state.updateJob(job.id, {
          status: "failed",
          error: needsSecret
            ? "the server stopped during the import; start it again (imports are safe to repeat)"
            : "the server stopped during this import again and again; start it again to try once more",
          finishedAt: new Date().toISOString(),
        });
        continue;
      }
      this.state.updateJob(job.id, {
        status: "queued",
        startedAt: null,
        progress: null,
        options: { ...job.options, resumed: resumed + 1 },
      });
      this.log(`import #${job.id} ${job.kind}: the server stopped during it; starting it again`);
    }
    // Oldest first, as they were queued; scratch space left by a stop is cleared before.
    const queued = this.state.jobs({ status: "queued", limit: 1000 }).reverse();
    const keep = queued.flatMap((j) =>
      typeof j.options.dropDir === "string" ? [j.options.dropDir] : [],
    );
    this.queue = this.clearTmp(new Set(keep));
    for (const job of queued) this.enqueue(job.id);
    // Links that were coming in go on from where they were.
    for (const upload of this.state.unfinishedLinks()) this.fetchUpload(upload);
  }

  async close(): Promise<void> {
    if (this.mailTimer) clearInterval(this.mailTimer);
    await this.live.close();
    // Links stop; they go on when the server starts again.
    const fetching = [...this.fetches.values()];
    for (const f of fetching) f.stop.abort();
    await Promise.all(fetching.map((f) => f.done));
    this.keys.close();
    await closeFileIndexes();
    for (const sealer of this.sealers.values()) sealer.forget();
    this.sealers.clear();
    await this.queue.catch(() => {});
    await this.mailQueue.catch(() => {});
    for (const lib of this.photos.values()) await (await lib).close();
    for (const lib of this.mails.values()) (await lib.catch(() => undefined))?.close();
    await closeThumbnails();
    this.arrivalsDb?.close();
    this.importedDb?.close();
    this.usage.close();
    this.state.close();
  }

  // ---------- users and their libraries ----------

  /** Creates a user with their own Photos, Messages, Files and Mail libraries below the data folder. */
  async createUser(input: Parameters<State["createUser"]>[0]): Promise<User> {
    // A deleted user's libraries stay (shared, without owner): don't hand them to a newcomer.
    const folder = join(this.dataDir, "users", input.username);
    const used = this.state.libraries().find((l) => !relative(folder, l.path).startsWith(".."));
    if (used) {
      throw new StateError(
        `the library "${used.name}" still uses ${used.path}; move or remove it first`,
      );
    }
    const user = await this.state.createUser(input);
    const names: Record<App, string> = {
      photos: "Photos",
      messages: "Messages",
      files: "My files",
      mail: "Mail",
      notes: "Notes",
      calendar: "Calendar",
      contacts: "Contacts",
    };
    for (const app of [
      "photos",
      "messages",
      "files",
      "mail",
      "notes",
      "calendar",
      "contacts",
    ] as App[]) {
      const path = join(folder, app);
      await mkdir(path, { recursive: true });
      this.state.createLibrary({ app, name: names[app], path, ownerId: user.id });
    }
    return user;
  }

  /** Every user has a Files folder of their own; accounts from before Files get theirs here. */
  async ensureOwnFiles(): Promise<void> {
    const libraries = this.state.libraries();
    for (const user of this.state.users()) {
      if (libraries.some((l) => l.app === "files" && l.ownerId === user.id)) continue;
      const path = join(this.dataDir, "users", user.username, "files");
      if (libraries.some((l) => l.path === path)) continue;
      await mkdir(path, { recursive: true });
      this.state.createLibrary({ app: "files", name: "My files", path, ownerId: user.id });
    }
  }

  /** Every user has a library of `app` of their own; accounts from before it get theirs here. */
  async ensureOwn(app: App, name: string): Promise<void> {
    const libraries = this.state.libraries();
    for (const user of this.state.users()) {
      if (libraries.some((l) => l.app === app && l.ownerId === user.id)) continue;
      const path = join(this.dataDir, "users", user.username, app);
      if (libraries.some((l) => l.path === path)) continue;
      await mkdir(path, { recursive: true });
      this.state.createLibrary({ app, name, path, ownerId: user.id });
    }
  }

  /** A Notes library (a folder of Markdown notes). */
  notesLibrary(lib: Library): NotesLibrary {
    if (lib.app !== "notes") throw new StateError("not a Notes library");
    let open = this.notes.get(lib.path);
    if (!open) {
      open = new NotesLibrary(lib.path);
      this.notes.set(lib.path, open);
    }
    return open;
  }

  /** A user's calendars (a folder of calendars, an .ics file per event). */
  calendarLibrary(lib: Library): CalendarLibrary {
    if (lib.app !== "calendar") throw new StateError("not a Calendar library");
    let open = this.calendars.get(lib.path);
    if (!open) {
      open = new CalendarLibrary(lib.path);
      this.calendars.set(lib.path, open);
    }
    return open;
  }

  /**
   * A file in `<config>/cache` a library keeps what its list was made of in (chats' summaries,
   * contacts as read), with what made it: a list for another folder starts empty.
   */
  listCache<T>(
    app: string,
    lib: Library,
  ): {
    load(): Record<string, T>;
    save(all: Record<string, T>): void;
  } {
    const path = join(this.configDir, "cache", `${app}-${lib.id}.json`);
    return {
      load: () => {
        const saved = JSON.parse(readFileSync(path, "utf8")) as {
          path?: string;
          items?: Record<string, T>;
        };
        return saved.path === lib.path ? (saved.items ?? {}) : {};
      },
      save: (items) => {
        mkdirSync(dirname(path), { recursive: true });
        const tmp = `${path}.tmp`;
        writeFileSync(tmp, JSON.stringify({ path: lib.path, items }));
        renameSync(tmp, path);
      },
    };
  }

  /** A user's address books (a folder of books, a vCard file per contact). */
  contactsLibrary(lib: Library): ContactsLibrary {
    if (lib.app !== "contacts") throw new StateError("not a Contacts library");
    let open = this.contactBooks.get(lib.path);
    if (!open) {
      // Contacts as read are kept on the config disk: the list needs no reading of every card.
      open = new ContactsLibrary(lib.path, { cards: this.listCache("contacts", lib) });
      this.contactBooks.set(lib.path, open);
    }
    return open;
  }

  /** Every user has a Mail archive of their own; accounts from before Mail get theirs here. */
  async ensureOwnMail(): Promise<void> {
    const libraries = this.state.libraries();
    for (const user of this.state.users()) {
      if (libraries.some((l) => l.app === "mail" && l.ownerId === user.id)) continue;
      const path = join(this.dataDir, "users", user.username, "mail");
      if (libraries.some((l) => l.path === path)) continue;
      await mkdir(path, { recursive: true });
      this.state.createLibrary({ app: "mail", name: "Mail", path, ownerId: user.id });
    }
  }

  /**
   * The places a user sees in Files: Files libraries (their own, and folders an admin gave them),
   * and the folders of their Photos libraries — to change when Allod reads them in place.
   */
  /** Files encrypted on arrival over WebDAV, with the names they came under; see arrivals.ts. */
  private arrivalsDb: Arrivals | undefined;
  get arrivals(): Arrivals {
    this.arrivalsDb ??= new Arrivals(this.configDir, this.vault.derive("webdav-arrivals"));
    return this.arrivalsDb;
  }

  /** What imports into Files brought in; see imported.ts. */
  private importedDb: Imported | undefined;
  get imported(): Imported {
    this.importedDb ??= new Imported(this.configDir, this.vault.derive("files-imported"));
    return this.importedDb;
  }

  /** What was kept about a Files library besides its folder goes with it. */
  forgetFiles(lib: Library): void {
    dropFileIndex(this, lib.id);
    this.imported.forget(lib.id);
  }

  /** Encrypts what arrives in a place (its root) for the place's recipients; see seal/node. */
  sealerFor(root: string): ArrivalSealer {
    let sealer = this.sealers.get(root);
    if (!sealer) {
      sealer = new ArrivalSealer(root);
      this.sealers.set(root, sealer);
    }
    return sealer;
  }

  /**
   * Names for phone numbers, from every Contacts library the user can open: chats from a
   * backup know people only by number. Read again after half a minute, so a contact added or
   * changed (here, over CardDAV or by a sync) shows soon.
   */
  phoneBook(user: User): Promise<PhoneBook> {
    const cached = this.phoneBooks.get(user.id);
    if (cached && Date.now() - cached.at < 30_000) return cached.book;
    const book = (async () => {
      const contacts = [];
      for (const lib of this.state.librariesFor(user.id)) {
        if (lib.app !== "contacts") continue;
        contacts.push(
          ...(await this.contactsLibrary(lib)
            .contacts()
            .catch(() => [])),
        );
      }
      return new PhoneBook(contacts);
    })();
    this.phoneBooks.set(user.id, { at: Date.now(), book });
    book.catch(() => this.phoneBooks.delete(user.id));
    return book;
  }

  /** Contacts changed (on the web, by an import): names for numbers are read again. */
  contactsChanged() {
    this.phoneBooks.clear();
  }

  async places(user: User): Promise<Place[]> {
    const places: Place[] = [];
    for (const lib of this.state.librariesFor(user.id)) {
      if (lib.app === "files") {
        places.push({
          id: lib.id,
          name: lib.name,
          kind: "files",
          writable: lib.role !== "read",
          shared: lib.ownerId !== user.id,
        });
      } else if (lib.app === "photos") {
        const inPlace = await this.inPlaceOf(lib);
        places.push({
          id: lib.id,
          name: lib.name,
          kind: "photos",
          writable: !!inPlace && lib.role !== "read",
          shared: lib.ownerId !== user.id,
        });
      }
    }
    for (const share of this.state.sharesWith(user.id)) {
      const open = await this.sharedPlace(share).catch(() => undefined);
      const by = this.state.userById(share.userId);
      if (open && by)
        places.push({
          id: SHARE_PLACES + share.id,
          name: share.title,
          kind: "shared",
          writable: open.space.writable,
          shared: true,
          by: by.displayName || by.username,
        });
    }
    return places;
  }

  /**
   * What a share of Files shows, with the rights its owner gave and still has. Throws if it is
   * gone, was encrypted since, or its owner may no longer read it.
   */
  async sharedPlace(share: Share): Promise<OpenPlace> {
    const gone = () => new AccessError("this isn't shared any more");
    const by = this.state.userById(share.userId);
    if (share.kind !== "files" || !by || by.disabled) throw gone();
    if (share.expiresAt && Date.parse(share.expiresAt) <= Date.now()) throw gone();
    const from = await this.space(by, share.libraryId);
    if (from.kind !== "files") throw gone();
    const info = await from.space.info(share.path).catch(() => {
      throw gone();
    });
    const abs = await from.space.resolve(share.path);
    const folder = info.dir ? abs : dirname(abs);
    if (share.path.split("/").some((p) => ENCRYPTED_NAMES.test(p))) throw gone();
    if (await encryptionRule(from.space.root, folder)) throw gone();
    const writable = share.role === "write" && from.space.writable;
    return {
      ...from,
      kind: "shared",
      space: new FileSpace(folder, {
        writable,
        hide: ENCRYPTED_NAMES,
        ...(info.dir ? {} : { only: basename(abs) }),
      }),
      home: {
        ...from.home,
        path: info.dir ? share.path : share.path.split("/").slice(0, -1).join("/"),
      },
      ...(info.dir ? {} : { single: true as const }),
    };
  }

  /**
   * A place as a folder to browse and change, with what to do after a change, and whose quota
   * what is added counts against (someone's own Files folder).
   */
  async space(user: User, libraryId: number): Promise<OpenPlace> {
    if (libraryId > SHARE_PLACES) {
      const share = this.state.shareById(libraryId - SHARE_PLACES);
      if (share?.toUserId !== user.id) throw new AccessError("no such folder");
      return this.sharedPlace(share);
    }
    const lib = this.access(user, libraryId);
    const writable = lib.role !== "read";
    if (lib.app === "files") {
      const owner = lib.ownerId === null ? undefined : this.state.userById(lib.ownerId);
      const space = new FileSpace(lib.path, { writable, places: placesOf(this, lib) });
      return {
        space,
        home: { libraryId, space, path: "" },
        kind: "files",
        ...(owner ? { owner } : {}),
        changed: () => {
          this.usage.invalidate(lib.ownerId === null ? undefined : `user:${lib.ownerId}`);
          staleFileIndex(lib.id);
        },
      };
    }
    if (lib.app !== "photos") throw new AccessError("no such folder");
    const inPlace = await this.inPlaceOf(lib);
    if (inPlace) {
      const space = new FileSpace(inPlace.folder, { writable });
      return {
        space,
        home: { libraryId, space, path: "" },
        kind: "photos",
        // Photos follows what changed in its folder.
        changed: () => {
          this.queueJob("scan-folder", user.id, lib.id);
        },
      };
    }
    // A library Allod lays out: to look at; changes go through Photos.
    const space = new FileSpace(lib.path, {
      writable: false,
      hide: /\.xmp$|^(allod\.toml|deleted\.jsonl|albums\.toml|sidecars|encrypted)$/i,
    });
    return {
      space,
      home: { libraryId, space, path: "" },
      kind: "photos",
      changed: () => {},
    };
  }

  /**
   * Removes for good what has been in a bin for more than 30 days, in every place: Files
   * libraries and folders read in place. Run on start and once a day.
   */
  async purgeBins(now?: () => Date): Promise<number> {
    let removed = 0;
    for (const lib of this.state.libraries()) {
      const folder =
        lib.app === "files" || lib.app === "notes"
          ? lib.path
          : lib.app === "photos"
            ? (await this.inPlaceOf(lib))?.folder
            : undefined;
      if (!folder) continue;
      const bin = new FileBin(new FileSpace(folder, { writable: true }), now ? { now } : {});
      try {
        removed += await bin.purgeOld();
      } catch (error) {
        this.log(`bin of ${folder}: ${(error as Error).message}`);
      }
    }
    if (removed) this.usage.invalidate();
    return removed;
  }

  /** Removes the account and its uploads; its libraries stay. */
  async deleteUser(id: number): Promise<void> {
    const user = this.state.userById(id);
    this.state.deleteUser(id);
    this.keys.forgetUser(id);
    if (user) await rm(this.uploadDir(user), { recursive: true, force: true });
  }

  /** The library if the user may use it (and write to it, if asked); otherwise a 404-like error. */
  access(user: User, libraryId: number, write = false): LibraryAccess {
    const lib = this.state.librariesFor(user.id).find((l) => l.id === libraryId);
    if (!lib) throw new AccessError("no such library");
    if (write && lib.role === "read") throw new AccessError("read-only library");
    return lib;
  }

  async photoLibrary(lib: Library): Promise<PhotoLibrary> {
    if (lib.app !== "photos") throw new StateError("not a Photos library");
    let open = this.photos.get(lib.path);
    if (!open) {
      open = (async () => {
        await mkdir(lib.path, { recursive: true });
        return PhotoLibrary.open(lib.path, {
          onWarning: (w) =>
            this.log(`photos ${lib.path}: ${w.message}${w.path ? ` (${w.path})` : ""}`),
          thumbnails: thumbnailBytes,
          linked: this.linkedRoots(lib),
        });
      })();
      open.catch(() => this.photos.delete(lib.path));
      this.photos.set(lib.path, open);
    }
    return open;
  }

  /**
   * The Messages archives whose chats' pictures a Photos library shows: its owner's own, by
   * source id ("messages-7"). A shared library shows none, nor one with members: they would see
   * the owner's chats.
   */
  linkedRoots(lib: Library): Record<string, string> {
    if (lib.ownerId === null || this.state.members(lib.id).length > 0) return {};
    // Only in their first Photos library, not in every other folder they have.
    if (lib.id !== this.firstPhotos(lib.ownerId)?.id) return {};
    return Object.fromEntries(
      this.state
        .libraries()
        .filter((l) => l.app === "messages" && l.ownerId === lib.ownerId)
        .map((l) => [`messages-${l.id}`, l.path]),
    );
  }

  /** A Photos library's linked pictures: every plain chat's pictures and videos, by archive. */
  async linkedFiles(lib: Library): Promise<{ source: string; files: LinkedFile[] }[]> {
    const roots = this.linkedRoots(lib);
    (await this.photoLibrary(lib)).setLinkedSources(roots);
    const out: { source: string; files: LinkedFile[] }[] = [];
    for (const [source, path] of Object.entries(roots)) {
      const messages = this.state.libraries().find((l) => l.path === path && l.app === "messages");
      if (!messages) continue;
      out.push({ source, files: await chatPictures(await this.messageLibrary(messages)) });
    }
    return out;
  }

  /** A library's members changed: a Photos library shows its owner's chats only to them. */
  async membersChanged(lib: Library): Promise<void> {
    if (lib.app !== "photos" || lib.ownerId === null) return;
    // At once: nothing linked is shown to the new members.
    const photos = await this.photoLibrary(lib);
    photos.setLinkedSources(this.linkedRoots(lib));
    await photos.pruneLinked();
    this.queueJob("link-chats", lib.ownerId, lib.id);
  }

  /** After chats changed: the owner's Photos library shows their pictures again. */
  queueLinkChats(messages: Library): void {
    if (messages.ownerId === null) return;
    const lib = this.firstPhotos(messages.ownerId);
    if (lib) this.queueJob("link-chats", messages.ownerId, lib.id);
  }

  /** A user's first Photos library of their own: the one their chats' pictures show in. */
  private firstPhotos(ownerId: number): Library | undefined {
    return this.state
      .libraries()
      .filter((l) => l.app === "photos" && l.ownerId === ownerId)
      .sort((a, b) => a.id - b.id)[0];
  }

  async messageLibrary(lib: Library): Promise<MessageLibrary> {
    if (lib.app !== "messages") throw new StateError("not a Messages library");
    let open = this.messages.get(lib.path);
    if (!open) {
      open = (async () => {
        await mkdir(lib.path, { recursive: true });
        // Encrypted chats' folders are named with a key of the server's, per library.
        return MessageLibrary.open(lib.path, {
          lookupKey: this.vault.derive(`messages-chat-names:${lib.id}`),
          // The list of chats as made last, on the config disk: a restart doesn't read every chat.
          summaries: this.listCache("messages", lib),
        });
      })();
      open.catch(() => this.messages.delete(lib.path));
      this.messages.set(lib.path, open);
    }
    return open;
  }

  async mailLibrary(lib: Library): Promise<MailLibrary> {
    if (lib.app !== "mail") throw new StateError("not a Mail library");
    let open = this.mails.get(lib.path);
    if (!open) {
      open = (async () => {
        await mkdir(lib.path, { recursive: true });
        return MailLibrary.open(lib.path);
      })();
      open.catch(() => this.mails.delete(lib.path));
      this.mails.set(lib.path, open);
    }
    return open;
  }

  /** Where a mail account's password is kept (encrypted, in the config folder's state). */
  mailSecret(libraryId: number, account: string): string {
    return `mail:${libraryId}:${account}`;
  }

  /** Where a CalDAV or CardDAV account's password is kept (encrypted, like mail's). */
  davSecret(libraryId: number, account: string): string {
    return `dav:${libraryId}:${account}`;
  }

  /** The job kind that syncs accounts of a library's app. */
  davKind(app: App): string {
    return app === "contacts" ? "dav-sync-contacts" : "dav-sync";
  }

  /** Queues a sync of a calendar or contacts account; one waiting per account is enough. */
  queueDavSync(userId: number, lib: Library, account: string): Job {
    const kind = this.davKind(lib.app);
    const waiting = this.state
      .jobs({ status: "queued", limit: 1000 })
      .find((j) => j.kind === kind && j.libraryId === lib.id && j.options.account === account);
    if (waiting) return waiting;
    const job = this.state.createJob({
      userId,
      libraryId: lib.id,
      kind,
      inputs: [],
      options: { account },
    });
    this.enqueue(job.id);
    return job;
  }

  /** The newest sync job of a calendar or contacts account. */
  davJob(lib: Library, account: string): Job | undefined {
    const kind = this.davKind(lib.app);
    return this.state
      .jobs({ limit: 200 })
      .find((j) => j.kind === kind && j.libraryId === lib.id && j.options.account === account);
  }

  /** Calendar and contacts accounts that are due, like mail's. */
  async syncDueDav(now = Date.now()): Promise<number> {
    let queued = 0;
    const admin = this.state.users().find((u) => u.isAdmin);
    for (const lib of this.state.libraries()) {
      if (lib.app !== "calendar" && lib.app !== "contacts") continue;
      const userId = lib.ownerId ?? admin?.id;
      if (userId === undefined) continue;
      const kind = lib.app === "contacts" ? "carddav" : "caldav";
      for (const account of await readDavAccounts(lib.path, kind).catch(() => [])) {
        if (account.every <= 0 || !this.vault.has(this.davSecret(lib.id, account.name))) continue;
        const last = this.davJob(lib, account.name);
        if (last && (last.status === "queued" || last.status === "running")) continue;
        const at = last ? Date.parse(last.finishedAt ?? last.createdAt) : 0;
        if (now - at < account.every * 60_000) continue;
        this.queueDavSync(userId, lib, account.name);
        queued++;
      }
    }
    return queued;
  }

  /** Queues a sync of one mail account; one waiting per account is enough. */
  queueMailSync(userId: number, libraryId: number, account: string): Job {
    const waiting = this.state
      .jobs({ status: "queued", limit: 1000 })
      .find(
        (j) => j.kind === "mail-sync" && j.libraryId === libraryId && j.options.account === account,
      );
    if (waiting) return waiting;
    const job = this.state.createJob({
      userId,
      libraryId,
      kind: "mail-sync",
      inputs: [],
      options: { account },
    });
    this.enqueue(job.id);
    return job;
  }

  /** The newest sync job of an account, if any (for "Syncing…" and errors). */
  mailJob(libraryId: number, account: string): Job | undefined {
    return this.state
      .jobs({ limit: 200 })
      .find(
        (j) => j.kind === "mail-sync" && j.libraryId === libraryId && j.options.account === account,
      );
  }

  /**
   * Syncs mail accounts on their schedule (every 15 minutes by default, per account): a look
   * once a minute at which are due. Nothing is queued twice.
   */
  startMailSchedule(everyMs = 60_000): void {
    if (!this.runJobs || this.mailTimer) return;
    const tick = () => {
      this.syncDueMail().catch((e: Error) => this.log(`mail: ${e.message}`));
      this.syncDueDav().catch((e: Error) => this.log(`calendar and contacts: ${e.message}`));
    };
    this.mailTimer = setInterval(tick, everyMs);
    this.mailTimer.unref();
    setTimeout(tick, 5_000).unref();
  }

  async syncDueMail(now = Date.now()): Promise<number> {
    let queued = 0;
    const admin = this.state.users().find((u) => u.isAdmin);
    for (const lib of this.state.libraries().filter((l) => l.app === "mail")) {
      const userId = lib.ownerId ?? admin?.id;
      if (userId === undefined) continue;
      const mail = await this.mailLibrary(lib).catch(() => undefined);
      if (!mail) continue;
      for (const account of await mail.accounts()) {
        if (!account.imap || account.imap.every <= 0) continue;
        if (!this.vault.has(this.mailSecret(lib.id, account.name))) continue;
        const last = this.mailJob(lib.id, account.name);
        if (last && (last.status === "queued" || last.status === "running")) continue;
        const at = last ? Date.parse(last.finishedAt ?? last.createdAt) : 0;
        if (now - at < account.imap.every * 60_000) continue;
        this.queueMailSync(userId, lib.id, account.name);
        queued++;
      }
    }
    return queued;
  }

  /**
   * Bytes a user uses: their own libraries wherever they are (a disk of their own too), the
   * folders their Photos libraries read in place, and their uploads. A file in two counts once.
   */
  async usedBytes(user: User, opts: { stale?: boolean } = {}): Promise<number> {
    const own = this.state.libraries().filter((l) => l.ownerId === user.id);
    const folders = own.map((l) => l.path);
    for (const l of own) {
      const inPlace = l.app === "photos" ? (await this.inPlaceOf(l))?.folder : undefined;
      if (inPlace) folders.push(inPlace);
    }
    folders.push(this.uploadDir(user));
    const key = `user:${user.id}`;
    // Showing it may use the last value: a walk of a big library takes seconds.
    return opts.stale ? this.usage.peek(key, folders) : this.usage.get(key, folders);
  }

  /** Throws if adding `bytes` to a library would go over its owner's quota (none: no limit). */
  async checkLibraryQuota(lib: Library, bytes: number): Promise<void> {
    const owner = lib.ownerId === null ? undefined : this.state.userById(lib.ownerId);
    if (owner) await this.checkQuota(owner, bytes);
    this.usage.invalidate(owner ? `user:${owner.id}` : undefined);
  }

  /** Throws if adding `bytes` would go over the user's quota, counting what open uploads still add. */
  async checkQuota(user: User, bytes: number): Promise<void> {
    if (user.quotaBytes === null) return;
    let left = (await this.quotaLeft(user)) as number;
    if (bytes > left) {
      await this.freeKeptUploads(user, bytes);
      left = (await this.quotaLeft(user)) as number;
    }
    if (bytes > left) {
      throw new QuotaError(
        `this needs ${formatBytes(bytes)}, but only ${formatBytes(left)} of the quota of ${formatBytes(user.quotaBytes)} is left`,
      );
    }
  }

  /** Bytes the user may still add (null: no quota), counting what open uploads still add. */
  async quotaLeft(user: User): Promise<number | null> {
    if (user.quotaBytes === null) return null;
    const pending = this.state
      .uploadsFor(user.id)
      .reduce((n, upload) => n + Math.max(0, upload.size - upload.received), 0);
    return Math.max(0, user.quotaBytes - (await this.usedBytes(user)) - pending);
  }

  // ---------- links ----------

  /**
   * An upload the server fetches from a link. The link is opened here, so what is wrong with it
   * (a web page, signing in, nothing there) is said right away; the file comes in the background.
   */
  async fetchLink(user: User, given: string): Promise<Upload> {
    const mine = this.state.uploadsFor(user.id).filter((u) => this.fetches.has(u.id));
    if (mine.length >= 10) throw new StateError("ten links are coming in already; wait for them");
    const url = directLink(given);
    const stop = new AbortController();
    const opened = await openLink(url, {
      ...(this.localLinks ? { localOk: true } : {}),
      signal: stop.signal,
    }).catch((error: Error & { code?: string }) => {
      if (error instanceof LinkError) throw error;
      throw new LinkError(`the link can't be reached (${error.code ?? error.message})`);
    });
    try {
      if (opened.size !== undefined) await this.checkQuota(user, opened.size);
      const name = safeName(opened.name);
      const id = randomBytes(12).toString("base64url");
      const path = join(this.uploadDir(user), id, name);
      await mkdir(dirname(path), { recursive: true });
      const upload = this.state.createUpload({
        id,
        userId: user.id,
        name,
        size: opened.size ?? 0,
        path,
        url: url.href,
      });
      this.fetchUpload(upload, opened, stop);
      return upload;
    } catch (error) {
      opened.res.destroy();
      throw error;
    }
  }

  /** Fetches a link that stopped (an error, a pause) again, from where it was. */
  retryLink(upload: Upload): void {
    if (!upload.url) throw new StateError("this upload came from the browser");
    if (this.fetches.has(upload.id) || uploadComplete(upload)) return;
    this.state.updateUpload(upload.id, { error: null, paused: false });
    this.fetchUpload({ ...upload, error: null, paused: false });
  }

  /** Stops fetching a link for now; what came stays, and it goes on from there. */
  async pauseLink(upload: Upload): Promise<void> {
    if (!upload.url) throw new StateError("this upload came from the browser");
    if (uploadComplete(upload)) return;
    this.state.updateUpload(upload.id, { paused: true });
    const fetching = this.fetches.get(upload.id);
    if (fetching) {
      fetching.stop.abort();
      await fetching.done;
    }
  }

  /** Whether the server is fetching this upload's link right now. */
  fetching(id: string): boolean {
    return this.fetches.has(id);
  }

  private fetchUpload(
    upload: Upload,
    opened?: Awaited<ReturnType<typeof openLink>>,
    stop = new AbortController(),
  ): void {
    const user = this.state.userById(upload.userId);
    if (!user || !upload.url) return;
    const url = new URL(upload.url);
    const done = (async () => {
      try {
        const quota = await this.quotaLeft(user);
        const disk = await diskSpace(this.dataDir).catch(() => undefined);
        // What this upload still adds was counted as pending: it may use that too.
        const own = Math.max(0, upload.size - upload.received);
        const limit = Math.min(
          quota === null ? Number.POSITIVE_INFINITY : upload.received + quota + own,
          disk ? upload.received + disk.free : Number.POSITIVE_INFINITY,
        );
        const received = await pull({
          path: upload.path,
          url,
          received: upload.received,
          size: upload.size,
          ...(opened ? { opened } : {}),
          limit,
          ...(this.localLinks ? { localOk: true } : {}),
          signal: stop.signal,
          onProgress: (received, size) => {
            if (this.state.upload(upload.id))
              this.state.updateUpload(upload.id, { received, size });
            this.usage.invalidate(`user:${user.id}`);
          },
        });
        if (!this.state.upload(upload.id)) return;
        // "download" that is a zip becomes "download.zip", so the import page can tell it.
        const path = await withExtension(upload.path);
        this.state.updateUpload(upload.id, {
          path,
          name: path.slice(path.lastIndexOf(sep) + 1),
          size: received,
          received,
        });
      } catch (error) {
        if (stop.signal.aborted || !this.state.upload(upload.id)) return;
        const message =
          error instanceof LinkError
            ? error.message
            : `fetching stopped: ${(error as Error).message}`;
        this.state.updateUpload(upload.id, { error: message });
        this.log(`link ${upload.id}: ${message}`);
      } finally {
        this.fetches.delete(upload.id);
        this.usage.invalidate(`user:${user.id}`);
      }
    })();
    this.fetches.set(upload.id, { stop, done });
  }

  uploadDir(user: Pick<User, "id">): string {
    return join(this.dataDir, ".uploads", String(user.id));
  }

  /** An upload's own folder; the file may sit in folders below it (from a dropped folder). */
  uploadRoot(upload: { id: string; userId: number }): string {
    return join(this.uploadDir({ id: upload.userId }), upload.id);
  }

  /** Scratch space on the data folder's disk (unpacking zipped imports), not the system's tmp. */
  tmpDir(): string {
    return join(this.dataDir, ".uploads", "tmp");
  }

  // ---------- importing from the server's disk ----------

  importRoots(): string[] {
    return this.state.setting<string[]>("importRoots", this.defaultImportRoots);
  }

  /** Resolves a path an admin picked; it must lie inside one of the import roots. */
  async serverPath(path: string): Promise<string> {
    if (!isAbsolute(path)) throw new AccessError("give an absolute path");
    const real = await realpath(path).catch(() => {
      throw new AccessError("no such file or folder");
    });
    for (const root of this.importRoots()) {
      const realRoot = await realpath(root).catch(() => undefined);
      if (!realRoot) continue;
      const rel = relative(realRoot, real);
      if (rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !isAbsolute(rel)))
        return real;
    }
    throw new AccessError("this path is outside the import folders");
  }

  // ---------- jobs ----------

  kinds(): ImportKind[] {
    return importKinds;
  }

  /** Automatic tags with the model: off until an admin turns them on (the model is a download). */
  autoTags(): boolean {
    return this.state.setting<boolean>("autoTags", false);
  }

  /** Queues tagging of a Photos library's untagged photos (the user needs write access). */
  startTagging(user: User, libraryId: number): Job {
    const lib = this.access(user, libraryId, true);
    if (lib.app !== "photos") throw new StateError("tags are for Photos libraries");
    return this.queueTagging(user.id, lib.id);
  }

  private queueTagging(userId: number, libraryId: number): Job {
    return this.queueJob("tag-photos", userId, libraryId);
  }

  /** A job without inputs (tagging, reading a folder); one waiting per library is enough. */
  /** Queues a job with options of its own (never joins a waiting one). */
  queueJobWith(
    kind: string,
    userId: number,
    libraryId: number,
    options: Record<string, unknown>,
  ): Job {
    const job = this.state.createJob({ userId, libraryId, kind, inputs: [], options });
    this.enqueue(job.id);
    return job;
  }

  queueJob(kind: string, userId: number, libraryId: number, reuse = true): Job {
    const waiting = this.state
      .jobs({ status: "queued", limit: 1000 })
      .find((j) => j.kind === kind && j.libraryId === libraryId);
    if (waiting && reuse) return waiting;
    const job = this.state.createJob({ userId, libraryId, kind, inputs: [] });
    this.enqueue(job.id);
    return job;
  }

  /** Looks for new, changed and moved files in a library's folder read in place. */
  async startScan(user: User, libraryId: number): Promise<Job> {
    const lib = this.access(user, libraryId, true);
    if (lib.app !== "photos" || !(await this.photoLibrary(lib)).folder)
      throw new StateError("this library reads no folder in place");
    return this.queueJob("scan-folder", user.id, lib.id);
  }

  /** On start: every folder read in place is read again, for what changed while Allod was off. */
  async scanFolders(): Promise<void> {
    const admin = this.state.users().find((u) => u.isAdmin);
    // Chats' pictures too (imported before Photos showed them, or changed while Allod was off).
    for (const lib of this.state.libraries())
      if (lib.app === "messages" && (await readdir(lib.path).catch(() => [])).length)
        this.queueLinkChats(lib);
    for (const lib of this.state.libraries().filter((l) => l.app === "photos")) {
      const config = await readFile(join(lib.path, CONFIG_FILE), "utf8").catch(() => "");
      if (!/^\[in_place\]/m.test(config)) continue;
      const userId = lib.ownerId ?? admin?.id;
      if (userId !== undefined) this.queueJob("scan-folder", userId, lib.id);
    }
  }

  /**
   * Sets (or with null, ends) a library's folder read in place. The library is opened again,
   * and the folder read.
   */
  async setInPlace(
    user: User,
    libraryId: number,
    inPlace: { folder: string; imports?: string; write?: boolean } | null,
  ): Promise<Job | undefined> {
    const lib = this.state.libraryById(libraryId);
    if (lib?.app !== "photos") throw new StateError("not a Photos library");
    await mkdir(lib.path, { recursive: true });
    if (inPlace) await this.checkInPlace(lib, inPlace.folder);
    const config = await loadOrCreateConfig(lib.path);
    if (inPlace) {
      config.inPlace = {
        folder: inPlace.folder,
        imports: inPlace.imports?.trim() || config.inPlace?.imports || "Imports",
        write: inPlace.write === true,
      };
    } else delete config.inPlace;
    await saveConfig(lib.path, config);
    // Jobs queued before use the library as it was; then it opens again, and the folder is read.
    this.queue = this.queue.then(() => this.closePhotoLibrary(lib.path)).catch(() => {});
    return inPlace ? this.queueJob("scan-folder", user.id, lib.id, false) : undefined;
  }

  /**
   * A folder to read in place must be a folder, apart from the library's own one and from the
   * folders Allod keeps (other Photos and Messages libraries, uploads, the data folder as a whole).
   */
  private async checkInPlace(lib: Library, folder: string): Promise<void> {
    const real = await realpath(folder).catch(() => undefined);
    if (!real || !(await stat(real)).isDirectory())
      throw new StateError(`${folder} is not a folder on the server`);
    const apart = async (path: string, message: string) => {
      const other = await realpath(path).catch(() => resolve(path));
      if (within(other, real) || within(real, other)) throw new StateError(message);
    };
    await apart(lib.path, "the folder and the library's own folder can't be inside each other");
    for (const other of this.state.libraries()) {
      if (other.id === lib.id || other.app === "files") continue;
      await apart(other.path, `the folder overlaps the library "${other.name}"; give another one`);
    }
    for (const path of [
      join(this.dataDir, ".uploads"),
      join(this.dataDir, ".cache"),
      this.configDir,
    ])
      await apart(path, "the folder overlaps Allod's own folders; give another one");
    const data = await realpath(this.dataDir).catch(() => this.dataDir);
    if (within(real, data)) throw new StateError("the folder can't hold the whole data folder");
  }

  /** What a library's allod.toml says about a folder read in place. */
  async inPlaceOf(
    lib: Library,
  ): Promise<{ folder: string; imports: string; write: boolean } | null> {
    if (lib.app !== "photos") return null;
    const text = await readFile(join(lib.path, CONFIG_FILE), "utf8").catch(() => "");
    if (!text) return null;
    try {
      const inPlace = parseConfig(text).inPlace;
      return inPlace ? { ...inPlace, folder: resolve(lib.path, inPlace.folder) } : null;
    } catch {
      return null;
    }
  }

  /** Closes a library (no job may use it, see setInPlace); the next use opens it again. */
  private async closePhotoLibrary(path: string): Promise<void> {
    const open = this.photos.get(path);
    if (!open) return;
    this.photos.delete(path);
    await (await open.catch(() => undefined))?.close();
  }

  /** Queues an import; inputs are uploads of the user or (for admins) paths on the server. */
  async startImport(
    user: User,
    input: {
      libraryId: number;
      kind: string;
      uploads?: string[];
      paths?: string[];
      options?: Record<string, unknown>;
      /** Queued, but not run yet (startImports runs them together). */
      later?: boolean;
    },
  ): Promise<Job> {
    const kind = importKinds.find((k) => k.id === input.kind);
    if (!kind) throw new StateError(`unknown import: ${input.kind}`);
    const lib = this.access(user, input.libraryId, true);
    if (lib.app !== kind.app)
      throw new StateError(`${kind.label} imports into a ${kind.app} library`);
    const owner = lib.ownerId === null ? undefined : this.state.userById(lib.ownerId);
    const paths: string[] = [];
    // Files from a dropped folder, by where they were in it ("Trips/Italy/a.jpg").
    const dropped: { path: string; rel: string }[] = [];
    let bytes = 0;
    for (const id of new Set(input.uploads)) {
      const upload = this.state.upload(id);
      if (!upload || upload.userId !== user.id) throw new AccessError("no such upload");
      if (!uploadComplete(upload) || this.fetches.has(upload.id))
        throw new StateError(`${upload.name} is not fully uploaded`);
      const rel = relative(this.uploadRoot(upload), upload.path).split(sep).join("/");
      if (rel.includes("/")) dropped.push({ path: upload.path, rel });
      else paths.push(upload.path);
      // Uploads count against the uploader's quota; into someone else's library, against theirs.
      if (owner && owner.id !== user.id) bytes += upload.size;
    }
    if ((input.paths ?? []).length > 0 && !user.isAdmin) {
      throw new AccessError("only admins can import from the server's folders");
    }
    for (const path of input.paths ?? []) {
      const real = await this.serverPath(path);
      paths.push(real);
      const info = await stat(real);
      bytes += info.isDirectory() ? await folderBytes([real]) : info.size;
    }
    if (paths.length === 0 && dropped.length === 0)
      throw new StateError("choose something to import");
    if (owner && bytes > 0) await this.checkQuota(owner, bytes);
    // A dropped folder is put together again (hard links, no copies), so a source sees it whole.
    let dropDir: string | undefined;
    if (dropped.length > 0) {
      await mkdir(this.tmpDir(), { recursive: true });
      dropDir = await mkdtemp(join(this.tmpDir(), "drop-"));
      try {
        const roots = new Set<string>();
        for (const file of dropped) {
          const target = join(dropDir, ...file.rel.split("/"));
          await mkdir(dirname(target), { recursive: true });
          await link(file.path, target).catch(() => copyFile(file.path, target));
          roots.add(file.rel.split("/")[0] as string);
        }
        for (const root of roots) paths.push(join(dropDir, root));
      } catch (error) {
        await rm(dropDir, { recursive: true, force: true });
        throw error;
      }
    }
    // Secret options stay in memory; the job only notes which ones it had.
    const options: Record<string, unknown> = { uploads: input.uploads ?? [], secrets: [] };
    if (dropDir) options.dropDir = dropDir;
    const secrets: Record<string, unknown> = {};
    const secret = new Set(kind.options?.filter((o) => o.secret).map((o) => o.id));
    for (const [key, value] of Object.entries(input.options ?? {})) {
      if (key === "uploads" || key === "secrets" || key === "dropDir") continue;
      if (secret.has(key)) secrets[key] = value;
      else options[key] = value;
    }
    options.secrets = Object.keys(secrets);
    const job = this.state.createJob({
      userId: user.id,
      libraryId: lib.id,
      kind: kind.id,
      inputs: paths,
      options,
    });
    this.secrets.set(job.id, secrets);
    if (!input.later) this.enqueue(job.id);
    return job;
  }

  /**
   * Several imports at once (what the import page found): all are queued before any runs, so
   * an upload two of them read (a Takeout part with Contacts and Calendar) stays until both ran.
   */
  async startImports(
    user: User,
    inputs: Omit<Parameters<Context["startImport"]>[1], "later">[],
  ): Promise<Job[]> {
    const jobs: Job[] = [];
    try {
      for (const input of inputs)
        jobs.push(await this.startImport(user, { ...input, later: true }));
    } catch (error) {
      // All or none: what was queued before the one that was refused goes again.
      for (const job of jobs) {
        this.secrets.delete(job.id);
        this.state.deleteJob(job.id);
        const dropDir = job.options.dropDir;
        if (typeof dropDir === "string") await rm(dropDir, { recursive: true, force: true });
      }
      throw error;
    }
    for (const job of jobs) this.enqueue(job.id);
    return jobs;
  }

  /** Runs jobs one after the other: imports are heavy, and libraries are written one at a time. */
  private enqueue(jobId: number): void {
    if (!this.runJobs) return;
    const kind = importKinds.find((k) => k.id === this.state.job(jobId)?.kind);
    if (kind?.app === "mail") {
      this.mailQueue = this.mailQueue.then(() => this.run(jobId)).catch(() => {});
      return;
    }
    this.queue = this.queue.then(() => this.run(jobId)).catch(() => {});
  }

  private async run(jobId: number): Promise<void> {
    const job = this.state.job(jobId);
    if (job?.status !== "queued") return;
    const kind = importKinds.find((k) => k.id === job.kind);
    const lib = this.state.libraryById(job.libraryId);
    const secrets = this.secrets.get(jobId) ?? {};
    this.secrets.delete(jobId);
    const fail = (error: string) =>
      this.state.updateJob(jobId, {
        status: "failed",
        error,
        finishedAt: new Date().toISOString(),
      });
    if (!kind || !lib) {
      fail("unknown import or library");
      return;
    }
    const needed = (job.options.secrets as string[] | undefined) ?? [];
    if (needed.some((key) => !(key in secrets))) {
      fail(
        "the server restarted before this import ran, and it keeps no passwords; start it again",
      );
      return;
    }
    this.state.updateJob(jobId, { status: "running", startedAt: new Date().toISOString() });

    this.log(`import #${jobId} ${kind.id} into ${lib.path}: started`);
    let saved = 0;
    const onProgress = (p: Progress) => {
      this.progress.set(jobId, p);
      if (Date.now() - saved > 2000) {
        saved = Date.now();
        this.state.updateJob(jobId, { progress: p as unknown as Record<string, unknown> });
      }
    };
    try {
      const space = lib.app === "files" ? new FileSpace(lib.path, { writable: true }) : undefined;
      const target = space
        ? space
        : lib.app === "photos"
          ? await this.photoLibrary(lib)
          : lib.app === "mail"
            ? await this.mailLibrary(lib)
            : lib.app === "notes"
              ? this.notesLibrary(lib)
              : lib.app === "calendar"
                ? this.calendarLibrary(lib)
                : lib.app === "contacts"
                  ? this.contactsLibrary(lib)
                  : await this.messageLibrary(lib);
      const summary = await kind.run({
        library: target,
        inputs: job.inputs,
        options: { ...job.options, ...secrets },
        tmpDir: this.tmpDir(),
        vision: this.vision,
        onProgress,
        dav: { password: (account) => this.vault.get(this.davSecret(lib.id, account)) },
        ...(space
          ? {
              files: {
                // Into a folder that encrypts: encrypted on arrival, like an upload there.
                put: async (source: string, into: string, rel: string) => {
                  const folder = await space.resolve(join(into, dirname(rel)));
                  return (await encryptionRule(space.root, folder))
                    ? sealArrival(this, space, into, rel, source)
                    : space.put(source, into, rel);
                },
                imported: {
                  where: (rel: string, sha: string) => this.imported.where(lib.id, rel, sha),
                  note: (rel: string, sha: string, at: string) =>
                    this.imported.note(lib.id, rel, sha, at),
                },
                index: async () => (await freshIndex(this, lib, { wait: "all" })).index,
              },
            }
          : {}),
        mail: {
          password: (account) => this.vault.get(this.mailSecret(lib.id, account)),
          ...(this.imap ? { connect: this.imap } : {}),
        },
        ...(lib.app === "photos" ? { linked: () => this.linkedFiles(lib) } : {}),
      });
      this.state.updateJob(jobId, {
        status: "done",
        summary,
        progress: (this.progress.get(jobId) ?? null) as Record<string, unknown> | null,
        finishedAt: new Date().toISOString(),
      });
      this.log(`import #${jobId}: done`);
      if (lib.app === "files") staleFileIndex(lib.id);
      // New chats' pictures show in Photos.
      if (lib.app === "messages") this.queueLinkChats(lib);
      // New contacts name chats' numbers.
      if (lib.app === "contacts") this.contactsChanged();
      // New photos get their tags right after, when automatic tags are on.
      if (lib.app === "photos" && kind.id !== "tag-photos" && this.autoTags()) {
        this.queueTagging(job.userId, lib.id);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(message);
      this.log(`import #${jobId}: failed: ${message}`);
    } finally {
      this.uploadsDone(jobId, (job.options.uploads as string[] | undefined) ?? []);
      const dropDir = job.options.dropDir;
      if (typeof dropDir === "string") await rm(dropDir, { recursive: true, force: true });
      this.progress.delete(jobId);
      this.usage.invalidate();
      // Syncs run every few minutes: only the newest of an account is kept in the job list.
      if (kind.id === "mail-sync" || kind.id === "dav-sync" || kind.id === "dav-sync-contacts") {
        for (const old of this.state.jobs({ limit: 1000 }))
          if (
            old.id !== jobId &&
            old.kind === kind.id &&
            old.libraryId === job.libraryId &&
            old.options.account === job.options.account &&
            (old.status === "done" || old.status === "failed")
          )
            this.state.deleteJob(old.id);
      }
    }
  }

  /** Empties the scratch space, but for the dropped folders of jobs still to run. */
  private async clearTmp(keep: Set<string>): Promise<void> {
    const names = await readdir(this.tmpDir()).catch(() => []);
    for (const name of names) {
      const path = join(this.tmpDir(), name);
      if (!keep.has(path)) await rm(path, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Uploads an import has read (done or failed) leave the batch, and are kept a week to import
   * again without sending them again; unless another import still reads them (a Takeout part
   * with Contacts and Calendar goes into two).
   */
  private uploadsDone(jobId: number, ids: string[]): void {
    const pendingUse = this.uploadsInUse(jobId);
    const now = new Date();
    const expires = new Date(now.getTime() + UPLOAD_DAYS * 86_400_000).toISOString();
    for (const id of ids) {
      const upload = this.state.upload(id);
      // Kept until removed (set aside by hand) stays so.
      if (!upload || pendingUse.has(id) || (upload.doneAt && !upload.expiresAt)) continue;
      this.state.setUploadDone(id, now.toISOString(), expires);
    }
  }

  /** Uploads that imports still to run (or running) read, but for `except`. */
  private uploadsInUse(except?: number): Set<string> {
    return new Set(
      [
        ...this.state.jobs({ status: "queued", limit: 1000 }),
        ...this.state.jobs({ status: "running", limit: 1000 }),
      ]
        .filter((j) => j.id !== except)
        .flatMap((j) => (j.options.uploads as string[] | undefined) ?? []),
    );
  }

  /** Removes uploads whose time is up (not ones an import is about to read); once a day. */
  async purgeUploads(now = new Date()): Promise<number> {
    const inUse = this.uploadsInUse();
    const expired = this.state.expiredUploads(now).filter((u) => !inUse.has(u.id));
    for (const upload of expired) await this.deleteUpload(upload.id);
    return expired.length;
  }

  /**
   * Makes room for `bytes` of the user's quota by letting kept uploads go before their time,
   * the oldest first (only imported ones, kept to import again; never what is set aside).
   */
  private async freeKeptUploads(user: User, bytes: number): Promise<void> {
    const inUse = this.uploadsInUse();
    const kept = this.state
      .uploadsFor(user.id)
      .filter((u) => u.expiresAt && !inUse.has(u.id))
      .sort((a, b) => (a.doneAt ?? "").localeCompare(b.doneAt ?? ""));
    let left = (await this.quotaLeft(user)) ?? Number.POSITIVE_INFINITY;
    for (const upload of kept) {
      if (bytes <= left) break;
      await this.deleteUpload(upload.id);
      left = (await this.quotaLeft(user)) ?? Number.POSITIVE_INFINITY;
    }
  }

  async deleteUpload(id: string): Promise<void> {
    const upload = this.state.upload(id);
    if (!upload) return;
    // A link coming in stops first, so nothing writes into what is removed.
    const fetching = this.fetches.get(id);
    if (fetching) {
      fetching.stop.abort();
      await fetching.done;
    }
    await rm(this.uploadRoot(upload), { recursive: true, force: true });
    this.state.deleteUpload(id);
    this.usage.invalidate(`user:${upload.userId}`);
  }

  /** Waits until queued jobs have run (for tests). */
  async idle(): Promise<void> {
    await this.queue;
    await this.mailQueue;
  }
}

/** True if `path` is `folder` or lies below it. */
function within(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Days an imported upload is kept, to import again without sending it again. */
export const UPLOAD_DAYS = 7;

export class AccessError extends Error {}
export class QuotaError extends Error {}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

/** The tag a chat app's pictures get in Photos. */
const SERVICE_TAGS: Record<string, string> = {
  whatsapp: "whatsapp",
  telegram: "telegram",
  signal: "signal",
  threema: "threema",
};

/**
 * The pictures and videos of an archive's plain chats (stickers left out), as Photos shows them:
 * dated when sent, tagged by app, with who sent them where. Encrypted chats stay in Messages.
 */
async function chatPictures(archive: MessageLibrary): Promise<LinkedFile[]> {
  const files: LinkedFile[] = [];
  for (const chat of await archive.chats()) {
    if (chat.encrypted) continue;
    const tag = SERVICE_TAGS[chat.service.toLowerCase()] ?? "chat";
    for (const m of await archive.chatMessages(chat.folder)) {
      for (const a of m.attachments ?? []) {
        if (a.kind !== "image" && a.kind !== "video") continue;
        const epochMs = Date.parse(m.time);
        const who = m.fromMe ? undefined : (m.sender ?? undefined);
        const description = m.fromMe
          ? `Sent to ${chat.title}`
          : chat.kind === "group" || !who
            ? `${who ? `From ${who} in ` : "In "}${chat.title}`
            : `From ${who}`;
        files.push({
          rel: `${chat.folder}/${a.file}`,
          ...(Number.isFinite(epochMs)
            ? { time: { epochMs, source: "source", confidence: "medium" } }
            : {}),
          tags: [tag],
          description,
        });
      }
    }
  }
  return files;
}
