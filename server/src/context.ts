// What the running server holds: its folders, the state database, the open libraries (one
// instance per library, shared by the web app and import jobs), usage, and the import queue.

import { mkdir, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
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

export interface ContextOptions {
  /** Where user data lives: <data>/users/<name>/<app> by default. */
  dataDir: string;
  /** The state database's folder (default <data>/.allod-server). */
  stateDir?: string;
  /** Folders admins may import from on the server (default: /import if it exists). */
  importRoots?: string[];
  log?: (line: string) => void;
}

export class Context {
  readonly dataDir: string;
  readonly stateDir: string;
  readonly state: State;
  readonly usage = new UsageCache();
  readonly log: (line: string) => void;
  private readonly photos = new Map<string, Promise<PhotoLibrary>>();
  private readonly messages = new Map<string, Promise<MessageLibrary>>();
  private readonly defaultImportRoots: string[];
  private queue: Promise<void> = Promise.resolve();
  /** Live progress of running jobs, kept in memory and saved now and then. */
  readonly progress = new Map<number, Progress>();

  constructor(options: ContextOptions) {
    this.dataDir = resolve(options.dataDir);
    this.stateDir = resolve(options.stateDir ?? join(this.dataDir, ".allod-server"));
    this.state = new State(join(this.stateDir, "state.sqlite"), this.dataDir);
    this.defaultImportRoots = (options.importRoots ?? []).map((p) => resolve(p));
    this.log = options.log ?? ((line) => process.stdout.write(`${line}\n`));
    // Jobs that were running when the server stopped did not finish.
    for (const job of this.state.jobs({ status: "running", limit: 1000 })) {
      this.state.updateJob(job.id, {
        status: "failed",
        error: "the server stopped during the import; start it again (imports are safe to repeat)",
        finishedAt: new Date().toISOString(),
      });
    }
    for (const job of this.state.jobs({ status: "queued", limit: 1000 })) this.enqueue(job.id);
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
    const user = await this.state.createUser(input);
    for (const app of ["photos", "messages"] as App[]) {
      const path = join(this.dataDir, "users", user.username, app);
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

  /** Throws if adding `bytes` would go over the user's quota. */
  async checkQuota(user: User, bytes: number): Promise<void> {
    if (user.quotaBytes === null) return;
    const used = await this.usedBytes(user);
    if (used + bytes > user.quotaBytes) {
      throw new QuotaError(
        `this needs ${formatBytes(bytes)}, but only ${formatBytes(Math.max(0, user.quotaBytes - used))} of the quota of ${formatBytes(user.quotaBytes)} is left`,
      );
    }
  }

  uploadDir(user: User): string {
    return join(this.stateDir, "uploads", String(user.id));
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
    const paths: string[] = [];
    let bytes = 0;
    for (const id of input.uploads ?? []) {
      const upload = this.state.upload(id);
      if (!upload || upload.userId !== user.id) throw new AccessError("no such upload");
      if (upload.received < upload.size)
        throw new StateError(`${upload.name} is not fully uploaded`);
      paths.push(upload.path);
    }
    if ((input.paths ?? []).length > 0 && !user.isAdmin) {
      throw new AccessError("only admins can import from the server's folders");
    }
    for (const path of input.paths ?? []) {
      const real = await this.serverPath(path);
      paths.push(real);
      bytes += await folderBytes([real]).catch(() => 0);
    }
    if (paths.length === 0) throw new StateError("choose something to import");
    // Uploads already count against the quota; files from the server will be added.
    const owner = lib.ownerId === null ? undefined : this.state.userById(lib.ownerId);
    if (owner && bytes > 0) await this.checkQuota(owner, bytes);
    const job = this.state.createJob({
      userId: user.id,
      libraryId: lib.id,
      kind: kind.id,
      inputs: paths,
      options: { ...(input.options ?? {}), uploads: input.uploads ?? [] },
    });
    this.enqueue(job.id);
    return job;
  }

  /** Runs jobs one after the other: imports are heavy, and libraries are written one at a time. */
  private enqueue(jobId: number): void {
    this.queue = this.queue.then(() => this.run(jobId)).catch(() => {});
  }

  private async run(jobId: number): Promise<void> {
    const job = this.state.job(jobId);
    if (!job || job.status !== "queued") return;
    const kind = importKinds.find((k) => k.id === job.kind);
    const lib = this.state.libraryById(job.libraryId);
    if (!kind || !lib) {
      this.state.updateJob(jobId, { status: "failed", error: "unknown import or library" });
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
        options: job.options,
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
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.state.updateJob(jobId, {
        status: "failed",
        error: message,
        finishedAt: new Date().toISOString(),
      });
      this.log(`import #${jobId}: failed: ${message}`);
    } finally {
      this.progress.delete(jobId);
      this.usage.invalidate();
    }
  }

  async deleteUpload(id: string): Promise<void> {
    const upload = this.state.upload(id);
    if (!upload) return;
    await rm(join(upload.path, ".."), { recursive: true, force: true });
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
