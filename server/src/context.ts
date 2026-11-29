// What the running server holds: its folders, the state database, the open libraries (one
// instance per library, shared by the web app and import jobs), usage, and the import queue.

import { copyFile, link, mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { MessageLibrary } from "@allod/messages-server";
import { PhotoLibrary } from "@allod/photos-server";
import { type ImportKind, importKinds, type Progress } from "./imports.ts";
import {
  type App,
  type Job,
  type Library,
  type LibraryAccess,
  State,
  StateError,
  type User,
} from "./state.ts";
import { closeThumbnails } from "./thumbs.ts";
import { folderBytes, UsageCache } from "./usage.ts";
import { clipTagger, type Tagger } from "./vision.ts";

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
  /** Scores pictures for automatic tags (default: CLIP, downloaded into the config folder). */
  tagger?: Tagger;
  /** Run import jobs (default true; the command line's `users` doesn't, the server does). */
  runJobs?: boolean;
  log?: (line: string) => void;
}

export class Context {
  readonly dataDir: string;
  readonly configDir: string;
  readonly trustProxy: boolean;
  readonly tagger: Tagger;
  readonly state: State;
  readonly usage = new UsageCache();
  readonly log: (line: string) => void;
  private readonly photos = new Map<string, Promise<PhotoLibrary>>();
  private readonly messages = new Map<string, Promise<MessageLibrary>>();
  private readonly defaultImportRoots: string[];
  private queue: Promise<void> = Promise.resolve();
  /** Live progress of running jobs, kept in memory and saved now and then. */
  readonly progress = new Map<number, Progress>();
  /** Secret options of queued jobs (a backup's password): only in memory, never saved. */
  private readonly secrets = new Map<number, Record<string, unknown>>();
  private readonly runJobs: boolean;

  constructor(options: ContextOptions) {
    this.dataDir = resolve(options.dataDir);
    this.configDir = resolve(options.configDir ?? join(dirname(this.dataDir), "config"));
    this.state = new State(join(this.configDir, "state.sqlite"), this.dataDir);
    this.trustProxy = options.trustProxy ?? false;
    this.tagger = options.tagger ?? clipTagger(this.configDir);
    this.defaultImportRoots = (options.importRoots ?? []).map((p) => resolve(p));
    this.log = options.log ?? ((line) => process.stdout.write(`${line}\n`));
    this.runJobs = options.runJobs ?? true;
    if (!this.runJobs) return;
    // Jobs that were running when the server stopped did not finish.
    for (const job of this.state.jobs({ status: "running", limit: 1000 })) {
      this.state.updateJob(job.id, {
        status: "failed",
        error: "the server stopped during the import; start it again (imports are safe to repeat)",
        finishedAt: new Date().toISOString(),
      });
    }
    // Oldest first, as they were queued.
    for (const job of this.state.jobs({ status: "queued", limit: 1000 }).reverse()) {
      this.enqueue(job.id);
    }
  }

  async close(): Promise<void> {
    await this.queue.catch(() => {});
    for (const lib of this.photos.values()) await (await lib).close();
    await closeThumbnails();
    this.state.close();
  }

  // ---------- users and their libraries ----------

  /** Creates a user with their own Photos and Messages libraries below the data folder. */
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
    for (const app of ["photos", "messages"] as App[]) {
      const path = join(folder, app);
      await mkdir(path, { recursive: true });
      this.state.createLibrary({
        app,
        name: app === "photos" ? "Photos" : "Messages",
        path,
        ownerId: user.id,
      });
    }
    return user;
  }

  /** Removes the account and its uploads; its libraries stay. */
  async deleteUser(id: number): Promise<void> {
    const user = this.state.userById(id);
    this.state.deleteUser(id);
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
        });
      })();
      open.catch(() => this.photos.delete(lib.path));
      this.photos.set(lib.path, open);
    }
    return open;
  }

  async messageLibrary(lib: Library): Promise<MessageLibrary> {
    if (lib.app !== "messages") throw new StateError("not a Messages library");
    let open = this.messages.get(lib.path);
    if (!open) {
      open = (async () => {
        await mkdir(lib.path, { recursive: true });
        return MessageLibrary.open(lib.path);
      })();
      open.catch(() => this.messages.delete(lib.path));
      this.messages.set(lib.path, open);
    }
    return open;
  }

  /** Bytes a user uses: their own libraries and their uploads. */
  async usedBytes(user: User): Promise<number> {
    const folders = this.state
      .libraries()
      .filter((l) => l.ownerId === user.id)
      .map((l) => l.path);
    folders.push(this.uploadDir(user));
    return this.usage.get(`user:${user.id}`, folders);
  }

  /** Throws if adding `bytes` would go over the user's quota, counting what open uploads still add. */
  async checkQuota(user: User, bytes: number): Promise<void> {
    if (user.quotaBytes === null) return;
    const pending = this.state
      .uploadsFor(user.id)
      .reduce((n, upload) => n + upload.size - upload.received, 0);
    const used = (await this.usedBytes(user)) + pending;
    if (used + bytes > user.quotaBytes) {
      throw new QuotaError(
        `this needs ${formatBytes(bytes)}, but only ${formatBytes(Math.max(0, user.quotaBytes - used))} of the quota of ${formatBytes(user.quotaBytes)} is left`,
      );
    }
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
    const waiting = this.state
      .jobs({ status: "queued", limit: 1000 })
      .find((j) => j.kind === "tag-photos" && j.libraryId === libraryId);
    if (waiting) return waiting;
    const job = this.state.createJob({ userId, libraryId, kind: "tag-photos", inputs: [] });
    this.enqueue(job.id);
    return job;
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
    for (const id of input.uploads ?? []) {
      const upload = this.state.upload(id);
      if (!upload || upload.userId !== user.id) throw new AccessError("no such upload");
      if (upload.received < upload.size)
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
      const roots = new Set<string>();
      for (const file of dropped) {
        const target = join(dropDir, ...file.rel.split("/"));
        await mkdir(dirname(target), { recursive: true });
        await link(file.path, target).catch(() => copyFile(file.path, target));
        roots.add(file.rel.split("/")[0] as string);
      }
      for (const root of roots) paths.push(join(dropDir, root));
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
    this.enqueue(job.id);
    return job;
  }

  /** Runs jobs one after the other: imports are heavy, and libraries are written one at a time. */
  private enqueue(jobId: number): void {
    if (!this.runJobs) return;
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
      const target =
        lib.app === "photos" ? await this.photoLibrary(lib) : await this.messageLibrary(lib);
      const summary = await kind.run({
        library: target,
        inputs: job.inputs,
        options: { ...job.options, ...secrets },
        tmpDir: this.tmpDir(),
        tagger: this.tagger,
        onProgress,
      });
      this.state.updateJob(jobId, {
        status: "done",
        summary,
        progress: (this.progress.get(jobId) ?? null) as Record<string, unknown> | null,
        finishedAt: new Date().toISOString(),
      });
      this.log(`import #${jobId}: done`);
      // Uploads that were imported are not needed any more.
      for (const id of (job.options.uploads as string[] | undefined) ?? [])
        await this.deleteUpload(id);
      // New photos get their tags right after, when automatic tags are on.
      if (lib.app === "photos" && kind.id !== "tag-photos" && this.autoTags()) {
        this.queueTagging(job.userId, lib.id);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(message);
      this.log(`import #${jobId}: failed: ${message}`);
    } finally {
      const dropDir = job.options.dropDir;
      if (typeof dropDir === "string") await rm(dropDir, { recursive: true, force: true });
      this.progress.delete(jobId);
      this.usage.invalidate();
    }
  }

  async deleteUpload(id: string): Promise<void> {
    const upload = this.state.upload(id);
    if (!upload) return;
    await rm(this.uploadRoot(upload), { recursive: true, force: true });
    this.state.deleteUpload(id);
    this.usage.invalidate(`user:${upload.userId}`);
  }

  /** Waits until queued jobs have run (for tests). */
  async idle(): Promise<void> {
    await this.queue;
  }
}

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
