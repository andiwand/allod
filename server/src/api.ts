// The server's HTTP API, used by the web app. JSON in and out; files with byte ranges.
//
// Security: sessions are random tokens in an HttpOnly, SameSite=Strict cookie (only their hash
// is stored). Every request that changes something must carry the header "X-Allod: 1", which a
// cross-site form can't send. Logins are slowed down after failures.

import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, stat, truncate } from "node:fs/promises";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Message } from "@allod/messages-server";
import type { GalleryItem } from "@allod/photos-server";
import { AccessError, type Context, QuotaError } from "./context.ts";
import {
  HttpError,
  intParam,
  parseCookies,
  type Request,
  Router,
  readJson,
  sendFile,
  sendJson,
} from "./http.ts";
import { type App, type Role, StateError, type User, verifyPassword } from "./state.ts";
import { BROWSER_IMAGE, previewTools, thumbnail } from "./thumbs.ts";
import { diskSpace } from "./usage.ts";

export const SESSION_COOKIE = "allod_session";
const MAX_CHUNK = 64 * 1024 * 1024;

interface Auth {
  user?: User;
}

function publicUser(u: User) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    isAdmin: u.isAdmin,
    quotaBytes: u.quotaBytes,
    disabled: u.disabled,
    createdAt: u.createdAt,
  };
}

/** Slows down guessing: after 5 failures per user or address, wait a while. */
class LoginGuard {
  private readonly failures = new Map<string, { count: number; until: number }>();
  check(keys: string[]): void {
    for (const key of keys) {
      const f = this.failures.get(key);
      if (f && f.until > Date.now()) {
        throw new HttpError(
          429,
          `too many attempts; try again in ${Math.ceil((f.until - Date.now()) / 1000)} s`,
        );
      }
    }
  }
  fail(keys: string[]): void {
    for (const key of keys) {
      const f = this.failures.get(key) ?? { count: 0, until: 0 };
      f.count++;
      if (f.count >= 5) f.until = Date.now() + Math.min(15 * 60_000, 2 ** (f.count - 5) * 30_000);
      this.failures.set(key, f);
    }
  }
  succeed(keys: string[]): void {
    for (const key of keys) this.failures.delete(key);
  }
}

export function buildApi(ctx: Context, setupCode: () => string | undefined) {
  const router = new Router();
  const guard = new LoginGuard();
  const auth = new WeakMap<Request, Auth>();

  const userOf = (req: Request): User => {
    const user = auth.get(req)?.user;
    if (!user) throw new HttpError(401, "please sign in");
    return user;
  };
  const adminOf = (req: Request): User => {
    const user = userOf(req);
    if (!user.isAdmin) throw new HttpError(403, "admins only");
    return user;
  };
  const libraryId = (req: Request) => intParam(req.params.id, "library");

  const setCookie = (req: Request, token: string, maxAge: number) => {
    const secure =
      req.raw.headers["x-forwarded-proto"] === "https" ||
      (req.raw.socket as { encrypted?: boolean }).encrypted === true;
    req.res.setHeader(
      "set-cookie",
      `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`,
    );
  };

  // ---------- session ----------

  router.get("/api/session", (req) => {
    const user = auth.get(req)?.user;
    return {
      user: user ? publicUser(user) : null,
      setupNeeded: ctx.state.countUsers() === 0,
    };
  });

  router.post("/api/setup", async (req) => {
    if (ctx.state.countUsers() > 0) throw new HttpError(409, "already set up");
    const body = await readJson<{
      code?: string;
      username?: string;
      password?: string;
      displayName?: string;
    }>(req);
    const code = setupCode();
    if (!code || body.code?.trim() !== code) {
      throw new HttpError(403, "wrong setup code (it is in the server's log)");
    }
    const user = await ctx.createUser({
      username: (body.username ?? "").trim().toLowerCase(),
      password: body.password ?? "",
      displayName: body.displayName ?? "",
      isAdmin: true,
    });
    setCookie(req, ctx.state.createSession(user.id), 30 * 86400);
    return { user: publicUser(user) };
  });

  router.post("/api/login", async (req) => {
    const body = await readJson<{ username?: string; password?: string }>(req);
    const username = (body.username ?? "").trim().toLowerCase();
    const keys = [`u:${username}`, `a:${req.raw.socket.remoteAddress ?? ""}`];
    guard.check(keys);
    const found = ctx.state.userByName(username);
    // Always hash, so timing doesn't tell whether the user exists.
    const ok = await verifyPassword(
      body.password ?? "",
      found?.passwordHash ??
        "scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    );
    if (!found || !ok || found.disabled) {
      guard.fail(keys);
      throw new HttpError(401, "wrong username or password");
    }
    guard.succeed(keys);
    setCookie(req, ctx.state.createSession(found.id), 30 * 86400);
    return { user: publicUser(found) };
  });

  router.post("/api/logout", (req) => {
    const token = parseCookies(req.raw.headers.cookie)[SESSION_COOKIE];
    if (token) ctx.state.deleteSession(token);
    setCookie(req, "", 0);
    return { ok: true };
  });

  router.post("/api/me/password", async (req) => {
    const user = userOf(req);
    const body = await readJson<{ current?: string; next?: string }>(req);
    const stored = ctx.state.userByName(user.username);
    if (!stored || !(await verifyPassword(body.current ?? "", stored.passwordHash))) {
      throw new HttpError(403, "the current password is wrong");
    }
    await ctx.state.updateUser(user.id, { password: body.next ?? "" });
    setCookie(req, ctx.state.createSession(user.id), 30 * 86400);
    return { ok: true };
  });

  router.get("/api/me", async (req) => {
    const user = userOf(req);
    return {
      user: publicUser(user),
      libraries: ctx.state.librariesFor(user.id),
      usedBytes: await ctx.usedBytes(user),
    };
  });

  // ---------- photos ----------

  const photos = async (req: Request) => {
    const lib = ctx.access(userOf(req), libraryId(req));
    return { lib, photos: await ctx.photoLibrary(lib) };
  };
  const pathParam = (req: Request) => {
    const path = req.query.get("path");
    if (!path) throw new HttpError(400, "path is missing");
    return path;
  };
  const itemOrThrow = (
    library: Awaited<ReturnType<typeof photos>>["photos"],
    path: string,
  ): GalleryItem => {
    const item = library.item(path);
    if (!item) throw new HttpError(404, "no such photo");
    return item;
  };

  router.get("/api/photos/:id/summary", async (req) => {
    const { photos: library } = await photos(req);
    return library.summary();
  });

  router.get("/api/photos/:id/items", async (req) => {
    const { photos: library } = await photos(req);
    const area = req.query.get("area");
    const album = req.query.get("album");
    const after = req.query.get("after");
    const query: Parameters<typeof library.items>[0] = {
      primaryOnly: true,
      limit: Math.min(Number(req.query.get("limit") ?? 300) || 300, 1000),
    };
    if (area === "library" || area === "undated" || area === "received") query.area = area;
    if (album !== null) query.album = album;
    if (after) {
      const colon = after.indexOf(":");
      query.after = { sortMs: Number(after.slice(0, colon)), path: after.slice(colon + 1) };
    }
    return { items: library.items(query) };
  });

  router.get("/api/photos/:id/item", async (req) => {
    const { photos: library } = await photos(req);
    const item = itemOrThrow(library, pathParam(req));
    return { item, record: await library.record(item.path), pair: library.pairOf(item) };
  });

  router.get("/api/photos/:id/thumb", async (req) => {
    const { photos: library } = await photos(req);
    const item = itemOrThrow(library, pathParam(req));
    const size = req.query.get("size") === "l" ? "l" : "s";
    const thumb = await thumbnail(library.root, library.resolve(item.path), item.sha256, size);
    if (!thumb) throw new HttpError(404, "no preview for this file");
    await sendFile(req, thumb, {
      cache: "private, max-age=31536000, immutable",
      type: "image/webp",
    });
  });

  router.get("/api/photos/:id/file", async (req) => {
    const { photos: library } = await photos(req);
    const item = itemOrThrow(library, pathParam(req));
    const download = req.query.get("download") === "1" ? basename(item.path) : undefined;
    await sendFile(req, library.resolve(item.path), {
      cache: "private, max-age=86400",
      ...(download ? { download } : {}),
    });
  });

  router.delete("/api/photos/:id/item", async (req) => {
    const user = userOf(req);
    const lib = ctx.access(user, libraryId(req), true);
    const library = await ctx.photoLibrary(lib);
    const path = pathParam(req);
    itemOrThrow(library, path);
    const deleted = await library.delete(path, {
      withPair: req.query.get("pair") !== "0",
      by: user.username,
    });
    ctx.usage.invalidate();
    return { deleted };
  });

  router.get("/api/photos/:id/view", async (req) => {
    // What the viewer shows: the original if browsers can show it, else the large preview.
    const { photos: library } = await photos(req);
    const item = itemOrThrow(library, pathParam(req));
    if (item.kind === "video" || BROWSER_IMAGE.test(item.path)) {
      await sendFile(req, library.resolve(item.path), { cache: "private, max-age=86400" });
      return;
    }
    const preview = await thumbnail(library.root, library.resolve(item.path), item.sha256, "l");
    if (!preview) throw new HttpError(404, "no preview for this file");
    await sendFile(req, preview, {
      cache: "private, max-age=31536000, immutable",
      type: "image/webp",
    });
  });

  // ---------- messages ----------

  const messages = async (req: Request) => {
    const lib = ctx.access(userOf(req), libraryId(req));
    return ctx.messageLibrary(lib);
  };

  const writableMessages = async (req: Request) => {
    const lib = ctx.access(userOf(req), libraryId(req), true);
    return ctx.messageLibrary(lib);
  };

  router.get("/api/messages/:id/chats", async (req) => {
    const archive = await messages(req);
    const chats = await archive.chats();
    return { chats, conversations: await archive.conversations(chats) };
  });

  router.get("/api/messages/:id/blend", async (req) => {
    const archive = await messages(req);
    const folders = req.query.getAll("c");
    if (folders.length === 0) throw new HttpError(400, "choose chats (c=…)");
    const options: { before?: string; around?: string; limit?: number } = {
      limit: Number(req.query.get("limit") ?? 200) || 200,
    };
    const before = req.query.get("before");
    const around = req.query.get("around");
    if (before) options.before = before;
    if (around) options.around = around;
    try {
      return await archive.blend(folders, options);
    } catch {
      throw new HttpError(404, "no such chat");
    }
  });

  router.put("/api/messages/:id/conversations", async (req) => {
    const archive = await writableMessages(req);
    const body = await readJson<{ chats?: string[]; title?: string }>(req);
    const chats = (body.chats ?? []).map(String);
    if (chats.length < 2) throw new HttpError(400, "link at least two chats");
    await archive.linkChats(chats, body.title ? String(body.title) : undefined);
    return { conversations: await archive.conversations() };
  });

  router.post("/api/messages/:id/separate", async (req) => {
    const archive = await writableMessages(req);
    const body = await readJson<{ folder?: string }>(req);
    await archive.separateChat(String(body.folder ?? ""));
    return { conversations: await archive.conversations() };
  });

  router.get("/api/messages/:id/chat", async (req) => {
    const archive = await messages(req);
    const folder = req.query.get("folder") ?? "";
    let all: Message[];
    try {
      all = await archive.chatMessages(folder);
    } catch {
      throw new HttpError(404, "no such chat");
    }
    // Pages from the end: before = index of the first message the client has.
    const before = req.query.has("before")
      ? intParam(req.query.get("before"), "before")
      : all.length;
    const around = req.query.get("around");
    const limit = Math.min(Number(req.query.get("limit") ?? 200) || 200, 1000);
    let start = Math.max(0, before - limit);
    let end = before;
    if (around !== null) {
      const at = intParam(around, "around");
      start = Math.max(0, at - Math.floor(limit / 2));
      end = Math.min(all.length, start + limit);
    }
    return { total: all.length, start, messages: all.slice(start, end) };
  });

  router.put("/api/messages/:id/me", async (req) => {
    const archive = await writableMessages(req);
    const body = await readJson<{ folder?: string; me?: string | null }>(req);
    await archive.setMe(String(body.folder ?? ""), body.me ? String(body.me) : null);
    return { ok: true };
  });

  router.post("/api/messages/:id/delete", async (req) => {
    const archive = await writableMessages(req);
    const body = await readJson<{ folder?: string; ids?: string[] }>(req);
    const deleted = await archive.deleteMessages(
      String(body.folder ?? ""),
      (body.ids ?? []).map(String),
    );
    ctx.usage.invalidate();
    return { deleted };
  });

  router.delete("/api/messages/:id/chat", async (req) => {
    const archive = await writableMessages(req);
    const deleted = await archive.deleteChat(req.query.get("folder") ?? "");
    ctx.usage.invalidate();
    return { deleted };
  });

  router.get("/api/messages/:id/search", async (req) => {
    const archive = await messages(req);
    return { hits: await archive.search(req.query.get("q") ?? "", 100) };
  });

  router.get("/api/messages/:id/media", async (req) => {
    const archive = await messages(req);
    const folder = req.query.get("folder") ?? "";
    const file = req.query.get("file") ?? "";
    if (!file.startsWith("media/") || file.includes("..") || file.includes("\0")) {
      throw new HttpError(400, "not a media file");
    }
    let dir: string;
    try {
      dir = archive.resolve(folder);
    } catch {
      throw new HttpError(404, "no such chat");
    }
    await sendFile(req, join(dir, file), { cache: "private, max-age=86400" });
  });

  // ---------- uploads ----------

  router.get("/api/uploads", (req) => ({ uploads: ctx.state.uploadsFor(userOf(req).id) }));

  router.post("/api/uploads", async (req) => {
    const user = userOf(req);
    const body = await readJson<{ name?: string; size?: number }>(req);
    const name = basename(String(body.name ?? ""))
      .replace(/[\\/\0]/g, "_")
      .slice(0, 200);
    const size = Number(body.size);
    if (!name || !Number.isInteger(size) || size <= 0)
      throw new HttpError(400, "name and size, please");
    await ctx.checkQuota(user, size);
    const id = randomBytes(12).toString("base64url");
    const dir = join(ctx.uploadDir(user), id);
    await mkdir(dir, { recursive: true });
    return {
      upload: ctx.state.createUpload({ id, userId: user.id, name, size, path: join(dir, name) }),
    };
  });

  router.put("/api/uploads/:upload", async (req) => {
    const user = userOf(req);
    const upload = ctx.state.upload(req.params.upload ?? "");
    if (!upload || upload.userId !== user.id) throw new HttpError(404, "no such upload");
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.raw.headers["content-range"] ?? "");
    if (!range) throw new HttpError(400, "Content-Range: bytes start-end/total");
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (Number(range[3]) !== upload.size || end < start || end >= upload.size) {
      throw new HttpError(400, "range doesn't fit the upload");
    }
    if (end - start + 1 > MAX_CHUNK) throw new HttpError(413, "chunk too large");
    if (start !== upload.received) {
      // The client lost track (a retry after a dropped connection): tell it where to go on.
      throw new HttpError(409, `expected offset ${upload.received}`);
    }
    let written = 0;
    const counter = async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        written += chunk.length;
        if (written > end - start + 1) throw new HttpError(400, "more data than the range says");
        yield chunk;
      }
    };
    await pipeline(
      req.raw,
      counter,
      createWriteStream(upload.path, { flags: start === 0 ? "w" : "a" }),
    );
    if (written !== end - start + 1) {
      // Keep only complete chunks: cut the file back.
      await truncate(upload.path, start);
      throw new HttpError(400, "the chunk was cut short; send it again");
    }
    ctx.state.setUploadReceived(upload.id, end + 1);
    ctx.usage.invalidate(`user:${user.id}`);
    return { upload: ctx.state.upload(upload.id) };
  });

  router.delete("/api/uploads/:upload", async (req) => {
    const user = userOf(req);
    const upload = ctx.state.upload(req.params.upload ?? "");
    if (!upload || upload.userId !== user.id) throw new HttpError(404, "no such upload");
    await ctx.deleteUpload(upload.id);
    return { ok: true };
  });

  // ---------- imports ----------

  router.get("/api/imports/kinds", (req) => {
    userOf(req);
    return {
      kinds: ctx.kinds().map(({ run: _run, ...k }) => k),
      canBrowse: auth.get(req)?.user?.isAdmin === true && ctx.importRoots().length > 0,
    };
  });

  const jobView = (job: ReturnType<typeof ctx.state.jobs>[number]) => ({
    ...job,
    inputs: job.inputs.map((p) => basename(p)),
    progress: ctx.progress.get(job.id) ?? job.progress,
  });

  router.get("/api/jobs", (req) => {
    const user = userOf(req);
    const jobs =
      user.isAdmin && req.query.get("all") === "1"
        ? ctx.state.jobs()
        : ctx.state.jobs({ userId: user.id });
    return { jobs: jobs.map(jobView) };
  });

  router.post("/api/jobs", async (req) => {
    const user = userOf(req);
    const body = await readJson<{
      libraryId?: number;
      kind?: string;
      uploads?: string[];
      paths?: string[];
      options?: Record<string, unknown>;
    }>(req);
    const job = await ctx.startImport(user, {
      libraryId: Number(body.libraryId),
      kind: String(body.kind ?? ""),
      uploads: Array.isArray(body.uploads) ? body.uploads.map(String) : [],
      paths: Array.isArray(body.paths) ? body.paths.map(String) : [],
      options: typeof body.options === "object" && body.options ? body.options : {},
    });
    return { job: jobView(job) };
  });

  // ---------- admin ----------

  router.get("/api/admin/users", async (req) => {
    adminOf(req);
    const users = ctx.state.users();
    return {
      users: await Promise.all(
        users.map(async (u) => ({ ...publicUser(u), usedBytes: await ctx.usedBytes(u) })),
      ),
    };
  });

  const quota = (value: unknown): number | null | undefined => {
    if (value === undefined) return undefined;
    if (value === null || value === "" || value === 0) return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0)
      throw new HttpError(400, "quota: a number of bytes, or empty");
    return Math.round(n);
  };

  router.post("/api/admin/users", async (req) => {
    adminOf(req);
    const body = await readJson<{
      username?: string;
      displayName?: string;
      password?: string;
      isAdmin?: boolean;
      quotaBytes?: number | null;
      photosPath?: string;
      messagesPath?: string;
    }>(req);
    const user = await ctx.createUser({
      username: String(body.username ?? "")
        .trim()
        .toLowerCase(),
      displayName: String(body.displayName ?? ""),
      password: String(body.password ?? ""),
      isAdmin: body.isAdmin === true,
      quotaBytes: quota(body.quotaBytes) ?? null,
    });
    // Special folders: put the user's libraries somewhere else than the default.
    for (const [app, path] of [
      ["photos", body.photosPath],
      ["messages", body.messagesPath],
    ] as [App, string | undefined][]) {
      if (!path?.trim()) continue;
      const lib = ctx.state.libraries().find((l) => l.ownerId === user.id && l.app === app);
      if (lib) ctx.state.updateLibrary(lib.id, { path: path.trim() });
    }
    return { user: publicUser(user) };
  });

  router.patch("/api/admin/users/:id", async (req) => {
    const admin = adminOf(req);
    const id = intParam(req.params.id, "user");
    const body = await readJson<{
      displayName?: string;
      password?: string;
      isAdmin?: boolean;
      quotaBytes?: number | null;
      disabled?: boolean;
    }>(req);
    if (id === admin.id && (body.disabled === true || body.isAdmin === false)) {
      throw new HttpError(400, "you can't lock yourself out");
    }
    const patch: Parameters<typeof ctx.state.updateUser>[1] = {};
    if (body.displayName !== undefined) patch.displayName = String(body.displayName);
    if (body.password) patch.password = String(body.password);
    if (body.isAdmin !== undefined) patch.isAdmin = body.isAdmin === true;
    const q = quota(body.quotaBytes);
    if (q !== undefined) patch.quotaBytes = q;
    if (body.disabled !== undefined) patch.disabled = body.disabled === true;
    const user = await ctx.state.updateUser(id, patch);
    ctx.usage.invalidate(`user:${id}`);
    return { user: publicUser(user) };
  });

  router.delete("/api/admin/users/:id", (req) => {
    const admin = adminOf(req);
    const id = intParam(req.params.id, "user");
    if (id === admin.id) throw new HttpError(400, "you can't delete yourself");
    ctx.state.deleteUser(id);
    return { ok: true };
  });

  router.get("/api/admin/libraries", (req) => {
    adminOf(req);
    return {
      libraries: ctx.state.libraries().map((l) => ({ ...l, members: ctx.state.members(l.id) })),
    };
  });

  router.post("/api/admin/libraries", async (req) => {
    adminOf(req);
    const body = await readJson<{ app?: App; name?: string; path?: string }>(req);
    const path = String(body.path ?? "").trim();
    if (!path.startsWith("/")) throw new HttpError(400, "path: an absolute folder on the server");
    await mkdir(path, { recursive: true });
    return {
      library: ctx.state.createLibrary({
        app: body.app as App,
        name: String(body.name ?? ""),
        path,
      }),
    };
  });

  router.patch("/api/admin/libraries/:id", async (req) => {
    adminOf(req);
    const body = await readJson<{ name?: string; path?: string }>(req);
    const patch: { name?: string; path?: string } = {};
    if (body.name !== undefined) patch.name = String(body.name);
    if (body.path !== undefined) {
      const path = String(body.path).trim();
      if (!path.startsWith("/")) throw new HttpError(400, "path: an absolute folder on the server");
      await mkdir(path, { recursive: true });
      patch.path = path;
    }
    return { library: ctx.state.updateLibrary(intParam(req.params.id, "library"), patch) };
  });

  router.delete("/api/admin/libraries/:id", (req) => {
    adminOf(req);
    ctx.state.deleteLibrary(intParam(req.params.id, "library"));
    return { ok: true };
  });

  router.put("/api/admin/libraries/:id/members", async (req) => {
    adminOf(req);
    const body = await readJson<{ userId?: number; role?: Role | null }>(req);
    ctx.state.setMember(intParam(req.params.id, "library"), Number(body.userId), body.role ?? null);
    return { members: ctx.state.members(intParam(req.params.id, "library")) };
  });

  router.get("/api/admin/settings", (req) => {
    adminOf(req);
    return { importRoots: ctx.importRoots() };
  });

  router.put("/api/admin/settings", async (req) => {
    adminOf(req);
    const body = await readJson<{ importRoots?: string[] }>(req);
    if (body.importRoots !== undefined) {
      const roots = body.importRoots.map((r) => String(r).trim()).filter(Boolean);
      if (roots.some((r) => !r.startsWith("/")))
        throw new HttpError(400, "import folders must be absolute paths");
      ctx.state.setSetting("importRoots", roots);
    }
    return { importRoots: ctx.importRoots() };
  });

  router.get("/api/admin/browse", async (req) => {
    adminOf(req);
    const roots = ctx.importRoots();
    const path = req.query.get("path");
    if (!path) return { path: null, roots, entries: [] };
    let real: string;
    try {
      real = await ctx.serverPath(path);
    } catch (error) {
      throw new HttpError(403, (error as Error).message);
    }
    const entries = await readdir(real, { withFileTypes: true }).catch(() => {
      throw new HttpError(400, "not a folder");
    });
    const list = await Promise.all(
      entries
        .filter((e) => !e.name.startsWith("."))
        .map(async (e) => {
          const info = await stat(join(real, e.name)).catch(() => undefined);
          return {
            name: e.name,
            path: join(real, e.name),
            dir: e.isDirectory(),
            size: info?.size ?? 0,
            modified: info?.mtime.toISOString() ?? null,
          };
        }),
    );
    list.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    return { path: real, roots, entries: list };
  });

  router.get("/api/admin/server", async (req) => {
    adminOf(req);
    return {
      dataDir: ctx.dataDir,
      stateDir: ctx.stateDir,
      disk: await diskSpace(ctx.dataDir),
      tools: await previewTools(),
    };
  });

  /** Handles one request; returns false if no API route matches. */
  return async function handle(req: Request): Promise<boolean> {
    const found = router.match(req.method, req.path);
    if (!found) return false;
    req.params = found.params;
    const token = parseCookies(req.raw.headers.cookie)[SESSION_COOKIE];
    const user = token ? ctx.state.sessionUser(token) : undefined;
    auth.set(req, user ? { user } : {});
    if (req.method !== "GET" && req.method !== "HEAD" && req.raw.headers["x-allod"] !== "1") {
      throw new HttpError(403, "missing X-Allod header");
    }
    try {
      const result = await found.handler(req);
      if (!req.res.headersSent && result !== undefined) sendJson(req.res, 200, result);
    } catch (error) {
      if (error instanceof AccessError) throw new HttpError(404, error.message);
      if (error instanceof QuotaError) throw new HttpError(507, error.message);
      if (error instanceof StateError) throw new HttpError(400, error.message);
      throw error;
    }
    return true;
  };
}
