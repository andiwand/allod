// The server's HTTP API, used by the web app. JSON in and out; files with byte ranges.
//
// Security: sessions are random tokens in an HttpOnly, SameSite=Strict cookie (only their hash
// is stored). Every request that changes something must carry the header "X-Allod: 1", which a
// cross-site form can't send. Logins are slowed down after failures.

import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, readdir, readFile, rm, stat, truncate, utimes } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DocumentError, isDocument } from "@allod/documents-server";
import {
  type AllSort,
  BIN_DAYS,
  type Entry,
  FileBin,
  type FileKind,
  FileSpaceError,
  LOOSE_FOLDER,
  type Moved,
  nameLine,
} from "@allod/files-server";
import { type Message, MessagesLocked } from "@allod/messages-server";
import type { GalleryItem } from "@allod/photos-server";
import { encryptBytes, type NameLine, openName, sealName } from "@allod/seal";
import {
  appendName as appendNameLine,
  EntryKeys,
  encryptedNameOf,
  encryptionRule,
  readRecipients,
  writeAtomic,
} from "@allod/seal/node";
import { appPasswordRoutes } from "./app-passwords.ts";
import { connectRoutes } from "./connect.ts";
import { AccessError, type Context, QuotaError } from "./context.ts";
import { davAccountRoutes } from "./dav-accounts.ts";
import {
  decryptedStream,
  decryptedThumb,
  decryptToMemory,
  sendBytes,
  sendDecrypted,
  serverKey,
} from "./decrypt.ts";
import { detect, detectNames, type Finding } from "./detect.ts";
import { notice, sendPage } from "./doc-pages.ts";
import {
  crumbsOf,
  ensureRecipients,
  filesEncryptionRoutes,
  folderEncryption,
  sealArrival,
} from "./files-encryption.ts";
import { groupwareRoutes } from "./groupware.ts";
import {
  contentType,
  HttpError,
  intParam,
  limitParam,
  parseCookies,
  type Request,
  Router,
  readJson,
  sendFile,
  sendJson,
} from "./http.ts";
import { keyRoutes, sessionIdOf } from "./keys.ts";
import { LinkError } from "./links.ts";
import { liveRoutes } from "./live-docs.ts";
import { mailRoutes } from "./mail.ts";
import { notesRoutes } from "./notes.ts";
import { photosEncryptionRoutes } from "./photos-encryption.ts";
import { freshIndex, searchRoutes } from "./search.ts";
import { shareRoutes } from "./shares.ts";
import { sharingRoutes } from "./sharing.ts";
import {
  type App,
  type Job,
  type Role,
  StateError,
  type Upload,
  type User,
  uploadComplete,
  verifyPassword,
  withPiece,
} from "./state.ts";
import { filledOf, spareFolder, survey, writable } from "./survey.ts";
import { BROWSER_IMAGE, previewTools, thumbnail } from "./thumbs.ts";
import { diskSpace } from "./usage.ts";
import { offerZip, uniqueNames, type ZipEntry, zipName, zipRoutes } from "./zip.ts";

export const SESSION_COOKIE = "allod_session";
const MAX_CHUNK = 64 * 1024 * 1024;
/** How far past the contiguous start pieces may arrive (the browser sends a few at once). */
const UPLOAD_AHEAD = 256 * 1024 * 1024;
const QUIET = 15 * 60_000;

interface Auth {
  user?: User;
  /** The sign-in session (a hash of its token), for what is bound to it. */
  session?: string;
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

/**
 * Slows down guessing: after 5 failures per user or address, wait a while. Failures are
 * forgotten after a quiet quarter of an hour.
 */
export class LoginGuard {
  private readonly failures = new Map<string, { count: number; until: number; at: number }>();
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
    const now = Date.now();
    for (const [key, f] of this.failures) {
      if (now - f.at > QUIET && f.until < now) this.failures.delete(key);
    }
    for (const key of keys) {
      const f = this.failures.get(key) ?? { count: 0, until: 0, at: now };
      f.count++;
      f.at = now;
      if (f.count >= 5) f.until = now + Math.min(QUIET, 2 ** (f.count - 5) * 30_000);
      this.failures.set(key, f);
    }
  }
  succeed(keys: string[]): void {
    for (const key of keys) this.failures.delete(key);
  }
}

/** The client's address: the socket's, or behind a trusted proxy the last X-Forwarded-For entry. */
export function clientAddressOf(req: Request, trustProxy: boolean): string {
  const socket = req.raw.socket.remoteAddress ?? "";
  if (!trustProxy) return socket;
  const forwarded = String(req.raw.headers["x-forwarded-for"] ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return forwarded.at(-1) ?? socket;
}

export function buildApi(ctx: Context, setupCode: () => string | undefined) {
  const clientAddress = (req: Request) => clientAddressOf(req, ctx.trustProxy);
  const router = new Router();
  const guard = new LoginGuard();
  /** The pieces on their way, by upload: a piece already being written isn't taken twice. */
  const writing = new Map<string, [number, number][]>();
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
  const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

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
    // Six digits are few: guessing is slowed down like passwords.
    const keys = [`a:${clientAddress(req)}`];
    guard.check(keys);
    const code = setupCode();
    if (!code || String(body.code ?? "").trim() !== code) {
      guard.fail(keys);
      throw new HttpError(403, "wrong setup code (it is in the server's log)");
    }
    const user = await ctx.createUser({
      username: String(body.username ?? "")
        .trim()
        .toLowerCase(),
      password: String(body.password ?? ""),
      displayName: String(body.displayName ?? ""),
      isAdmin: true,
    });
    setCookie(req, ctx.state.createSession(user.id), 30 * 86400);
    return { user: publicUser(user) };
  });

  router.post("/api/login", async (req) => {
    const body = await readJson<{ username?: string; password?: string }>(req);
    const username = String(body.username ?? "")
      .trim()
      .toLowerCase();
    const keys = [`u:${username}`, `a:${clientAddress(req)}`];
    guard.check(keys);
    const found = ctx.state.userByName(username);
    // Always hash, so timing doesn't tell whether the user exists.
    const ok = await verifyPassword(
      String(body.password ?? ""),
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
    if (token) {
      ctx.state.deleteSession(token);
      ctx.keys.forgetSession(sessionIdOf(token));
    }
    setCookie(req, "", 0);
    return { ok: true };
  });

  router.post("/api/me/password", async (req) => {
    const user = userOf(req);
    const body = await readJson<{ current?: string; next?: string }>(req);
    const keys = [`u:${user.username}`];
    guard.check(keys);
    const stored = ctx.state.userByName(user.username);
    if (!stored || !(await verifyPassword(String(body.current ?? ""), stored.passwordHash))) {
      guard.fail(keys);
      throw new HttpError(403, "the current password is wrong");
    }
    await ctx.state.updateUser(user.id, { password: String(body.next ?? "") });
    ctx.keys.forgetUser(user.id);
    setCookie(req, ctx.state.createSession(user.id), 30 * 86400);
    return { ok: true };
  });

  router.get("/api/me", async (req) => {
    const user = userOf(req);
    return {
      user: publicUser(user),
      // Each with whether it holds anything yet: the apps with nothing come last.
      libraries: await Promise.all(
        ctx.state.librariesFor(user.id).map(async (l) => ({
          ...l,
          filled: await filledOf((await ctx.inPlaceOf(l))?.folder ?? l.path),
        })),
      ),
      usedBytes: await ctx.usedBytes(user, { stale: true }),
    };
  });

  appPasswordRoutes(router, ctx, userOf);
  connectRoutes(router, ctx, userOf);
  keyRoutes(router, ctx, userOf, (req) => auth.get(req)?.session);
  mailRoutes(router, ctx, userOf, (req) => auth.get(req)?.session);
  shareRoutes(router, ctx, userOf, (req) => auth.get(req)?.user);
  liveRoutes(router, ctx.live);
  davAccountRoutes(router, ctx, userOf);
  zipRoutes(router, userOf);
  searchRoutes(router, ctx, userOf, (req) => auth.get(req)?.session);
  notesRoutes(router, ctx, userOf);
  groupwareRoutes(router, ctx, userOf);
  sharingRoutes(router, ctx, userOf, (req) => auth.get(req)?.session);
  filesEncryptionRoutes(router, ctx, userOf);
  photosEncryptionRoutes(router, ctx, userOf, (req) => auth.get(req)?.session);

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
    const tag = req.query.get("tag");
    const after = req.query.get("after");
    const before = req.query.get("before");
    const query: Parameters<typeof library.items>[0] = {
      primaryOnly: true,
      limit: limitParam(req.query.get("limit"), 300, 1000),
    };
    if (area === "library" || area === "undated" || area === "received") query.area = area;
    if (album !== null) query.album = album;
    if (tag) query.tag = tag;
    if (after) {
      // The cursor: sortMs:path of the last item the client has.
      const m = /^(-?\d+):(.+)$/s.exec(after);
      if (!m) throw new HttpError(400, "after: sortMs:path");
      query.after = { sortMs: Number(m[1]), path: m[2] as string };
    }
    if (before) {
      // The other way: the newer items next to the first one the client has.
      if (after) throw new HttpError(400, "after or before, not both");
      const m = /^(-?\d+):(.+)$/s.exec(before);
      if (!m) throw new HttpError(400, "before: sortMs:path");
      query.before = { sortMs: Number(m[1]), path: m[2] as string };
    }
    return { items: library.items(query) };
  });

  router.get("/api/photos/:id/item", async (req) => {
    const { photos: library } = await photos(req);
    const item = itemOrThrow(library, pathParam(req));
    const record = await library.record(item.path);
    return {
      item,
      record,
      pair: library.pairOf(item),
      stack: library.stackOf(item),
      // False in a folder read in place where Allod may not change files: deleting only hides.
      writable: library.writable(item.path, record),
    };
  });

  /** Versions of one picture: stack two or more, take one out, or show another on top. */
  router.post("/api/photos/:id/stack", async (req) => {
    const lib = ctx.access(userOf(req), libraryId(req), true);
    const library = await ctx.photoLibrary(lib);
    const body = await readJson<{ action?: string; path?: string; paths?: string[] }>(req);
    const path = String(body.path ?? "");
    itemOrThrow(library, path);
    if (body.action === "stack") {
      const paths = strings(body.paths);
      for (const p of paths) itemOrThrow(library, p);
      await library.stack(paths, path);
    } else if (body.action === "unstack") await library.unstack(path);
    else if (body.action === "cover") {
      if (!library.item(path)?.stack) throw new HttpError(400, "not in a stack");
      await library.setCover(path);
    } else throw new HttpError(400, "action: stack, unstack or cover");
    return { stack: library.stackOf(itemOrThrow(library, path)) };
  });

  router.get("/api/photos/:id/thumb", async (req) => {
    const { photos: library } = await photos(req);
    const item = itemOrThrow(library, pathParam(req));
    const size = req.query.get("size") === "l" ? "l" : "s";
    const thumb = await thumbnail(
      library.root,
      library.resolve(item.path),
      item.sha256,
      size,
      item.rotation,
    );
    if (!thumb) throw new HttpError(404, "no preview for this file");
    await sendFile(req, thumb, {
      cache: "private, max-age=31536000, immutable",
      type: "image/webp",
    });
  });

  /**
   * Chosen photos as one zip, each with its pair (Live Photo video, RAW, edit), by its name in
   * the library. Encrypted ones go in decrypted while the server holds the session's key; else
   * they are left out (the browser zips them itself when it decrypts them).
   */
  router.post("/api/photos/:id/zip", async (req) => {
    const user = userOf(req);
    const { photos: library } = await photos(req);
    const body = await readJson<{ paths?: unknown[]; name?: string }>(req, 4 * 1024 * 1024);
    const paths = strings(body.paths);
    if (!paths.length) throw new HttpError(400, "which photos?");
    const identity = ctx.keys.sessionIdentity(user, auth.get(req)?.session);
    const unique = uniqueNames();
    const seen = new Set<string>();
    const entries: ZipEntry[] = [];
    for (const path of paths) {
      const sealed = /^encrypted\/([a-z2-7]{26})$/.exec(path);
      if (sealed) {
        if (!identity) continue;
        const id = sealed[1] as string;
        const details = JSON.parse(
          new TextDecoder().decode(
            await decryptToMemory(library.encrypted.path(id, "json"), identity, 4 << 20),
          ),
        ) as { name?: string; record?: { taken?: string } };
        const file = library.encrypted.path(id, "file");
        entries.push({
          name: unique(details.name || `${id}`),
          ...(details.record?.taken ? { modified: new Date(details.record.taken) } : {}),
          stream: () => decryptedStream(file, identity),
        });
        continue;
      }
      const item = itemOrThrow(library, path);
      for (const one of [item, ...library.pairOf(item)]) {
        if (seen.has(one.path)) continue;
        seen.add(one.path);
        entries.push({
          name: unique(basename(one.path)),
          ...(one.taken ? { modified: new Date(one.taken) } : {}),
          file: library.resolve(one.path),
        });
      }
    }
    return offerZip(user, zipName(String(body.name ?? "") || "Photos"), async function* () {
      yield* entries;
    });
  });

  router.get("/api/photos/:id/file", async (req) => {
    const { photos: library } = await photos(req);
    const item = itemOrThrow(library, pathParam(req));
    const download = req.query.get("download") === "1" ? basename(item.path) : undefined;
    await sendFile(req, library.resolve(item.path), {
      cache: "private, max-age=86400",
      untrusted: true,
      ...(download ? { download } : {}),
    });
  });

  /** What Allod isn't sure of: possible copies (with what tells them apart) and unsure tags. */
  router.get("/api/photos/:id/questions", async (req) => {
    const { photos: library } = await photos(req);
    const tag = req.query.get("tag") ?? undefined;
    const { duplicates, tags, tagCounts } = library.questions(tag);
    const side = async (path: string) => {
      const item = library.item(path);
      if (!item) return undefined;
      const record = await library.record(path).catch(() => undefined);
      const info = await stat(library.resolve(path)).catch(() => undefined);
      return {
        item,
        bytes: info?.size ?? 0,
        device: record?.device ?? null,
        originalName: record?.originalName ?? null,
        sources: [...new Set((record?.provenance ?? []).map((p) => p.source))],
      };
    };
    const pairs = [];
    for (const q of duplicates.slice(0, 100)) {
      const a = await side(q.a);
      const b = await side(q.b);
      if (a && b) pairs.push({ key: q.key, suggest: q.suggest, a, b });
    }
    // About one tag: how sure the model was, so that the likely ones can be ticked already.
    const scored = await Promise.all(
      tags.map(async (item) => {
        const score = tag
          ? (await library.record(item.path).catch(() => undefined))?.tagScores?.[tag]
          : undefined;
        return { item, asks: item.asks, ...(score !== undefined ? { score } : {}) };
      }),
    );
    return {
      duplicates: pairs,
      duplicateCount: duplicates.length,
      suggested: duplicates.filter((q) => q.suggest !== "unsure").length,
      tags: scored,
      tagCounts,
    };
  });

  router.post("/api/photos/:id/answer", async (req) => {
    const user = userOf(req);
    const lib = ctx.access(user, libraryId(req), true);
    const library = await ctx.photoLibrary(lib);
    const body = await readJson<{
      duplicate?: string;
      keep?: "a" | "b" | "stack" | "both";
      /** All copy questions at once: keep both as versions, or Allod's pick where it has one. */
      duplicates?: "stack" | "suggested";
      path?: string;
      tag?: string;
      fits?: boolean;
      /** One tag for many photos: these fit, those don't. */
      yes?: string[];
      no?: string[];
    }>(req);
    try {
      if (body.duplicates !== undefined) {
        if (body.duplicates !== "stack" && body.duplicates !== "suggested") {
          throw new HttpError(400, "duplicates: stack or suggested");
        }
        const answered = await library.answerAllDuplicates(body.duplicates, user.username);
        ctx.usage.invalidate();
        return { ok: true, answered };
      }
      if (body.tag !== undefined && (Array.isArray(body.yes) || Array.isArray(body.no))) {
        const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
        const answers = [
          ...list(body.yes).map((path) => ({ path, fits: true })),
          ...list(body.no).map((path) => ({ path, fits: false })),
        ];
        if (answers.length > 1000) throw new HttpError(400, "at most 1000 photos at once");
        await library.answerTags(String(body.tag), answers);
      } else if (body.duplicate !== undefined) {
        if (!["a", "b", "stack", "both"].includes(String(body.keep))) {
          throw new HttpError(400, "keep: a, b, stack or both");
        }
        await library.answerDuplicate(
          String(body.duplicate),
          body.keep as "a" | "b" | "stack" | "both",
          user.username,
        );
      } else if (body.path !== undefined && body.tag !== undefined) {
        itemOrThrow(library, String(body.path));
        await library.answerTag(String(body.path), String(body.tag), body.fits === true);
      } else {
        throw new HttpError(400, "answer a duplicate (duplicate, keep) or a tag (path, tag, fits)");
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(404, (error as Error).message);
    }
    ctx.usage.invalidate();
    return { ok: true };
  });

  /**
   * Search by text: the photos that look like the phrase ("a dog on the beach"), best first,
   * with how far search can see (photos the model has looked at, of all).
   */
  router.get("/api/photos/:id/search", async (req) => {
    const { photos: library } = await photos(req);
    const q = (req.query.get("q") ?? "").trim().slice(0, 200);
    const coverage = library.searchable(ctx.vision.model);
    if (!q) return { items: [], coverage };
    // Encrypted photos that were looked at carry their vector in their encrypted details: the
    // browser compares them with the words' vector, which is sent along (it says only the words).
    const encrypted = (await library.encrypted.count()) > 0;
    if (coverage.vectors === 0 && !encrypted) return { items: [], coverage };
    const query = await ctx.vision.text(q);
    const hits = coverage.vectors ? library.search(query, ctx.vision.model) : [];
    return {
      items: hits.map((h) => h.item),
      coverage,
      ...(encrypted
        ? {
            query: {
              model: ctx.vision.model,
              vector: Buffer.from(query.buffer, query.byteOffset, query.byteLength).toString(
                "base64",
              ),
            },
          }
        : {}),
    };
  });

  /** The date the user knows for photos ("2016-07-12" or "2016-07-12T14:30", local time). */
  router.post("/api/photos/:id/date", async (req) => {
    const lib = ctx.access(userOf(req), libraryId(req), true);
    const library = await ctx.photoLibrary(lib);
    const body = await readJson<{ paths?: string[]; local?: string; zone?: string }>(req);
    const paths = strings(body.paths).slice(0, 5000);
    for (const p of paths) itemOrThrow(library, p);
    const local = String(body.local ?? "");
    if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/.test(local))
      throw new HttpError(400, "local: a date like 2016-07-12, maybe with a time like T14:30");
    try {
      return {
        paths: await library.setDate(paths, local, body.zone ? String(body.zone) : undefined),
      };
    } catch (error) {
      throw new HttpError(400, (error as Error).message);
    }
  });

  /** Reads a folder read in place again, for new, changed and moved files. */
  router.post("/api/photos/:id/scan", async (req) => ({
    job: jobView(await ctx.startScan(userOf(req), libraryId(req))),
  }));

  /** Names an album in the app; its folder keeps its own name. */
  router.put("/api/photos/:id/album-name", async (req) => {
    const lib = ctx.access(userOf(req), libraryId(req), true);
    const library = await ctx.photoLibrary(lib);
    const body = await readJson<{ path?: string; name?: string }>(req);
    const path = String(body.path ?? "");
    if (!library.summary().albums.some((a) => a.name === path))
      throw new HttpError(404, "no such album");
    await library.nameAlbum(path, String(body.name ?? "").slice(0, 200));
    return { ok: true };
  });

  /** Tags the library's untagged photos now (also without automatic tags turned on). */
  router.post("/api/photos/:id/tag", (req) => ({
    job: jobView(ctx.startTagging(userOf(req), libraryId(req))),
  }));

  /**
   * Gives photos a tag, or takes it away (fits: false): the user's word, written into each
   * sidecar; a tag taken away is never given again, by rules or a model.
   */
  router.post("/api/photos/:id/tags", async (req) => {
    const lib = ctx.access(userOf(req), libraryId(req), true);
    const library = await ctx.photoLibrary(lib);
    const body = await readJson<{ paths?: string[]; tag?: string; fits?: boolean }>(req);
    const tag = String(body.tag ?? "");
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(tag)) throw new HttpError(400, "tag: a tag like landscape");
    if (typeof body.fits !== "boolean") throw new HttpError(400, "fits: true or false");
    const paths = strings(body.paths).slice(0, 5000);
    for (const p of paths) itemOrThrow(library, p);
    for (const p of paths) await library.answerTag(p, tag, body.fits);
    return { paths };
  });

  /** Turns photos clockwise (by: 90, 180, 270, or -90 for back); the files stay as they are. */
  router.post("/api/photos/:id/rotate", async (req) => {
    const lib = ctx.access(userOf(req), libraryId(req), true);
    const library = await ctx.photoLibrary(lib);
    const body = await readJson<{ paths?: string[]; by?: number }>(req);
    if (![90, 180, 270, -90].includes(Number(body.by)))
      throw new HttpError(400, "by: 90, 180, 270 or -90");
    const paths = strings(body.paths).slice(0, 5000);
    for (const p of paths) itemOrThrow(library, p);
    return { rotation: await library.rotate(paths, Number(body.by)) };
  });

  /** Tags whose photos stay out of the timeline (found by their tag, albums and search). */
  router.put("/api/photos/:id/timeline", async (req) => {
    const lib = ctx.access(userOf(req), libraryId(req), true);
    const library = await ctx.photoLibrary(lib);
    const body = await readJson<{ hideTags?: string[] }>(req);
    const tags = strings(body.hideTags).slice(0, 100);
    if (tags.some((t) => !/^[a-z][a-z0-9-]{0,39}$/.test(t)))
      throw new HttpError(400, "hideTags: tags like whatsapp");
    await library.setHiddenTags(tags);
    return { hideTags: library.hiddenTags };
  });

  router.delete("/api/photos/:id/item", async (req) => {
    const user = userOf(req);
    const lib = ctx.access(user, libraryId(req), true);
    const library = await ctx.photoLibrary(lib);
    const path = pathParam(req);
    const sealed = /^encrypted\/([a-z2-7]{26})$/.exec(path);
    if (sealed) {
      // An encrypted photo: its files go (the server can't tell its pair; the app asks for each).
      await library.encrypted.remove(sealed[1] as string);
      ctx.usage.invalidate();
      return { deleted: [path] };
    }
    itemOrThrow(library, path);
    const deleted = await library.delete(path, {
      withPair: req.query.get("pair") !== "0",
      by: user.username,
    });
    ctx.usage.invalidate();
    return { deleted };
  });

  router.get("/api/photos/:id/view", async (req) => {
    // What the viewer shows: the original if browsers can show it (and it isn't turned), else
    // the large preview.
    const { photos: library } = await photos(req);
    const item = itemOrThrow(library, pathParam(req));
    if (item.kind === "video" || (BROWSER_IMAGE.test(item.path) && !item.rotation)) {
      await sendFile(req, library.resolve(item.path), {
        cache: "private, max-age=86400",
        untrusted: true,
      });
      return;
    }
    const preview = await thumbnail(
      library.root,
      library.resolve(item.path),
      item.sha256,
      "l",
      item.rotation,
    );
    if (!preview) throw new HttpError(404, "no preview for this file");
    await sendFile(req, preview, {
      cache: "private, max-age=31536000, immutable",
      type: "image/webp",
    });
  });

  // ---------- messages ----------

  const messages = async (req: Request, write = false) =>
    ctx.messageLibrary(ctx.access(userOf(req), libraryId(req), write));
  /** With names from the user's contacts for the phone numbers in it: { "+43…": "Anna" }. */
  const named = async <T extends object>(req: Request, body: T) => {
    const book = await ctx.phoneBook(userOf(req));
    return { ...body, names: book.names([JSON.stringify(body)]) };
  };
  /** The key the server holds for the session, which opens encrypted chats. */
  const chatKey = (req: Request) => ctx.keys.sessionIdentity(userOf(req), auth.get(req)?.session);
  /** An encrypted chat and no key: 423, so the app can ask to unlock. */
  const chatsOpen = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof MessagesLocked) throw new HttpError(423, error.message);
      throw error;
    }
  };
  /** A chat's folder, checked to be one: the library's own check, then that it is there. */
  const chatDir = async (archive: Awaited<ReturnType<typeof messages>>, folder: unknown) => {
    let dir: string;
    try {
      dir = archive.resolve(String(folder ?? ""));
    } catch {
      throw new HttpError(404, "no such chat");
    }
    if (!(await stat(dir).catch(() => undefined))?.isDirectory()) {
      throw new HttpError(404, "no such chat");
    }
    return dir;
  };

  router.get("/api/messages/:id/chats", async (req) => {
    const archive = await messages(req);
    const chats = await archive.chats(chatKey(req));
    return named(req, { chats, conversations: await archive.conversations(chats) });
  });

  router.get("/api/messages/:id/blend", async (req) => {
    const archive = await messages(req);
    const folders = req.query.getAll("c");
    if (folders.length === 0) throw new HttpError(400, "choose chats (c=…)");
    const options: { before?: string; after?: string; around?: string; limit?: number } = {
      limit: limitParam(req.query.get("limit"), 200, 1000),
    };
    const before = req.query.get("before");
    const around = req.query.get("around");
    const after = req.query.get("after");
    if (before) options.before = before;
    if (after) options.after = after;
    if (around) options.around = around;
    try {
      return await named(req, await archive.blend(folders, options, chatKey(req)));
    } catch (error) {
      if (error instanceof MessagesLocked) throw new HttpError(423, error.message);
      throw new HttpError(404, "no such chat");
    }
  });

  router.put("/api/messages/:id/conversations", async (req) => {
    const archive = await messages(req, true);
    const body = await readJson<{ chats?: string[]; title?: string }>(req);
    const chats = strings(body.chats);
    if (chats.length < 2) throw new HttpError(400, "link at least two chats");
    for (const chat of chats) await chatDir(archive, chat);
    await archive.linkChats(chats, body.title ? String(body.title) : undefined);
    return { conversations: await archive.conversations() };
  });

  router.post("/api/messages/:id/separate", async (req) => {
    const archive = await messages(req, true);
    const body = await readJson<{ folder?: string }>(req);
    await chatDir(archive, body.folder);
    await archive.separateChat(String(body.folder));
    return { conversations: await archive.conversations() };
  });

  router.get("/api/messages/:id/chat", async (req) => {
    const archive = await messages(req);
    const folder = req.query.get("folder") ?? "";
    let all: Message[];
    try {
      all = await archive.chatMessages(folder, chatKey(req));
    } catch (error) {
      if (error instanceof MessagesLocked) throw new HttpError(423, error.message);
      throw new HttpError(404, "no such chat");
    }
    // Pages from the end: before = index of the first message the client has.
    const before = req.query.has("before")
      ? intParam(req.query.get("before"), "before")
      : all.length;
    const around = req.query.get("around");
    const limit = limitParam(req.query.get("limit"), 200, 1000);
    let start = Math.max(0, before - limit);
    let end = before;
    if (around !== null) {
      const at = intParam(around, "around");
      start = Math.max(0, at - Math.floor(limit / 2));
      end = Math.min(all.length, start + limit);
    }
    return named(req, { total: all.length, start, messages: all.slice(start, end) });
  });

  router.put("/api/messages/:id/me", async (req) => {
    const archive = await messages(req, true);
    const body = await readJson<{ folder?: string; me?: string | null }>(req);
    await chatDir(archive, body.folder);
    await archive.setMe(String(body.folder), body.me ? String(body.me) : null);
    return { ok: true };
  });

  router.post("/api/messages/:id/delete", async (req) => {
    const archive = await messages(req, true);
    const body = await readJson<{ folder?: string; ids?: string[] }>(req);
    await chatDir(archive, body.folder);
    const deleted = await chatsOpen(() =>
      archive.deleteMessages(String(body.folder), strings(body.ids), chatKey(req)),
    );
    ctx.usage.invalidate();
    // Photos shows chats' pictures: a deleted one leaves it.
    ctx.queueLinkChats(ctx.access(userOf(req), libraryId(req), true));
    return { deleted };
  });

  router.delete("/api/messages/:id/chat", async (req) => {
    const archive = await messages(req, true);
    const folder = req.query.get("folder");
    await chatDir(archive, folder);
    const deleted = await archive.deleteChat(String(folder));
    ctx.usage.invalidate();
    ctx.queueLinkChats(ctx.access(userOf(req), libraryId(req), true));
    return { deleted };
  });

  router.get("/api/messages/:id/search", async (req) => {
    const archive = await messages(req);
    const book = await ctx.phoneBook(userOf(req));
    const q = req.query.get("q") ?? "";
    const hits = await archive.search(q, 100, chatKey(req), (s) => book.name(s));
    return named(req, { hits });
  });

  router.get("/api/messages/:id/media", async (req) => {
    const archive = await messages(req);
    const file = req.query.get("file") ?? "";
    if (!file.startsWith("media/") || file.includes("..") || file.includes("\0")) {
      throw new HttpError(400, "not a media file");
    }
    const folder = req.query.get("folder") ?? "";
    const dir = await chatDir(archive, folder);
    if (file.endsWith(".age")) {
      // An encrypted chat's media: decrypted on the way, with the session's key.
      const identity = serverKey(ctx, userOf(req), auth.get(req)?.session);
      const all = await chatsOpen(() => archive.chatMessages(folder, identity));
      const a = all.flatMap((m) => m.attachments ?? []).find((x) => x.file === file);
      if (!a) throw new HttpError(404, "no such media");
      const name = a.name ?? basename(file);
      await sendDecrypted(req, join(dir, file), identity, {
        name,
        type: contentType(name),
        download: req.query.get("download") === "1",
      });
      return;
    }
    await sendFile(req, join(dir, file), { cache: "private, max-age=86400", untrusted: true });
  });

  /**
   * The media of chats (a conversation) as one zip, under the names they came with, at the time
   * of their message. Encrypted chats' media decrypted on the way (with the session's key).
   */
  router.post("/api/messages/:id/zip", async (req) => {
    const user = userOf(req);
    const archive = await messages(req);
    const body = await readJson<{ folders?: unknown[]; name?: string }>(req);
    const folders = strings(body.folders).slice(0, 50);
    if (!folders.length) throw new HttpError(400, "which chats?");
    const identity = chatKey(req);
    const unique = uniqueNames();
    const seen = new Set<string>();
    const entries: ZipEntry[] = [];
    for (const folder of folders) {
      const dir = await chatDir(archive, folder);
      const all = await chatsOpen(() => archive.chatMessages(folder, identity));
      for (const m of all) {
        for (const a of m.attachments ?? []) {
          const file = join(dir, a.file);
          if (seen.has(file) || !a.file.startsWith("media/") || a.file.includes("..")) continue;
          seen.add(file);
          const name = unique(a.name ?? basename(a.file));
          const modified = new Date(m.time);
          if (a.file.endsWith(".age") && identity)
            entries.push({ name, modified, stream: () => decryptedStream(file, identity) });
          else if (!a.file.endsWith(".age")) entries.push({ name, modified, file });
        }
      }
    }
    if (!entries.length) throw new HttpError(404, "these chats have no media");
    return offerZip(user, zipName(String(body.name ?? "") || "Chat media"), async function* () {
      yield* entries;
    });
  });

  /** Whether the archive encrypts what comes in, for whom, and how many chats are encrypted. */
  router.get("/api/messages/:id/encryption", async (req) => {
    const lib = ctx.access(userOf(req), libraryId(req));
    const archive = await messages(req);
    return {
      everything: archive.encrypts,
      recipients: await archive.recipients(),
      ...(await archive.sealedCount()),
      open: !!chatKey(req),
      writable: lib.role !== "read",
      job:
        ctx.state
          .jobs({ limit: 50 })
          .find(
            (j) =>
              j.kind === "encrypt-messages" &&
              j.libraryId === lib.id &&
              (j.status === "queued" || j.status === "running"),
          ) ?? null,
    };
  });

  /** Turns "encrypt what comes in" on (and encrypts the plain chats, as a job) or off. */
  router.post("/api/messages/:id/encryption", async (req) => {
    const user = userOf(req);
    const lib = ctx.access(user, libraryId(req), true);
    const archive = await messages(req, true);
    const body = await readJson<{ everything?: boolean }>(req);
    let job: Job | undefined;
    if (body.everything === true) {
      const owner = lib.ownerId === null ? undefined : ctx.state.userById(lib.ownerId);
      await ensureRecipients(ctx, user, { root: archive.root, adopt: async () => {} }, owner);
      await archive.setEncryption(true);
      if ((await archive.sealedCount()).plain > 0)
        job = ctx.queueJob("encrypt-messages", user.id, lib.id);
    } else if (body.everything === false) await archive.setEncryption(false);
    return { everything: archive.encrypts, job: job ?? null };
  });

  // ---------- files ----------

  /** A Files place, its folder errors as HTTP errors. */
  const place = async (req: Request) => ctx.space(userOf(req), libraryId(req));
  /** A place to add to, rename and delete in: not a single file someone shares. */
  const placeToChange = async (req: Request) => {
    const p = await place(req);
    if (p.single) throw new HttpError(403, "only this file is shared with you");
    return p;
  };
  const files = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof FileSpaceError) throw new HttpError(error.status, error.message);
      throw error;
    }
  };
  const filePath = (req: Request) => req.query.get("path") ?? "";
  /** Decrypting on the server: the session's key, and an encrypted file's name and type. */
  const sealedFile = async (
    req: Request,
    space: { root: string; encryptedAt: (abs: string) => Promise<NameLine | undefined> },
    abs: string,
  ) => {
    const line = await space.encryptedAt(abs);
    if (!line) return undefined;
    const identity = serverKey(ctx, userOf(req), auth.get(req)?.session);
    const key = await new EntryKeys(space.root, identity).get(line.k).catch(() => {
      throw new HttpError(403, "this file isn't encrypted for your key");
    });
    return { identity, details: openName(key, line) };
  };

  router.get("/api/files", async (req) => ({ places: await ctx.places(userOf(req)) }));

  router.get("/api/files/:id/list", async (req) => {
    const { space, kind, single } = await place(req);
    return files(async () => ({
      entries: [
        ...(await space.list(filePath(req), { labels: kind !== "photos" })),
        ...(await space.extras(filePath(req))),
      ],
      writable: space.writable && !single,
      // What is in the files may be changed (also where only one file is shared).
      editable: space.writable,
      // At the top of a place: how many loose files and folders there are.
      ...(kind === "files" && !(await space.resolve(filePath(req))).slice(space.root.length)
        ? { loose: await space.countLoose() }
        : {}),
      encryption: await folderEncryption(space, kind, await space.resolve(filePath(req))),
      crumbs: await crumbsOf(space, filePath(req)),
    }));
  });

  /** A Files library with its index, for what shows it whatever the folders. */
  const wholePlace = async (req: Request) => {
    const p = await place(req);
    if (p.kind !== "files") throw new HttpError(400, "this place only shows its folders");
    const lib = ctx.access(userOf(req), libraryId(req));
    // Says so if the folder isn't there (an unmounted drive), not what was known of it.
    await files(async () => {
      if (!(await stat(await p.space.resolve("")).catch(() => undefined))?.isDirectory())
        throw new FileSpaceError("no such folder", 404);
    });
    return { ...p, ...(await freshIndex(ctx, lib)) };
  };

  /**
   * "All files": every file of the place but those in folders kept out, sorted and narrowed. The
   * encrypted ones come apart (`sealed`, with the first page): only the app can sort them.
   */
  router.get("/api/files/:id/all", async (req) => {
    const { space, kind, index, reading } = await wholePlace(req);
    const q = req.query;
    const number = (name: string, most: number, otherwise: number) => {
      const n = Number(q.get(name) ?? otherwise);
      return Number.isInteger(n) && n >= 0 ? Math.min(n, most) : otherwise;
    };
    const sorts: AllSort[] = ["modified", "added", "name", "size"];
    const kinds: FileKind[] = ["picture", "video", "audio", "document", "archive", "other"];
    const fileKind = kinds.find((k) => k === q.get("kind"));
    const offset = number("offset", Number.MAX_SAFE_INTEGER, 0);
    return {
      ...index.all({
        sort: sorts.find((s) => s === q.get("sort")) ?? "modified",
        reverse: q.get("reverse") === "1",
        labels: q.getAll("label").slice(0, 12),
        ...(fileKind ? { kind: fileKind } : {}),
        q: (q.get("q") ?? "").slice(0, 200),
        offset,
        limit: number("limit", 2000, 200),
      }),
      ...(offset === 0
        ? {
            sealed: index.sealed(),
            labels: index.labels(),
            writable: space.writable,
            encryption: await folderEncryption(space, kind, space.root),
          }
        : {}),
      reading,
    };
  });

  /** The labels in use in a place, to pick from. */
  router.get("/api/files/:id/labels", async (req) => {
    const { index } = await wholePlace(req);
    return { labels: index.labels() };
  });

  /** Adds and takes away labels of files and folders. */
  router.post("/api/files/:id/labels", async (req) => {
    const { space, changed, kind } = await placeToChange(req);
    if (kind === "photos") throw new HttpError(400, "photos have tags, in Photos");
    const body = await readJson<{ paths?: unknown; add?: unknown; remove?: unknown }>(
      req,
      4 * 1024 * 1024,
    );
    const paths = strings(body.paths);
    if (!paths.length) throw new HttpError(400, "which files?");
    await files(() => space.label(paths, { add: strings(body.add), remove: strings(body.remove) }));
    changed();
    // Read again now: WebDAV shows labels it knows, and doesn't look for new ones itself.
    if (kind === "files") freshIndex(ctx, ctx.access(userOf(req), libraryId(req))).catch(() => {});
    return { ok: true };
  });

  /** Keeps a folder out of "All files", or shows it there again. */
  router.post("/api/files/:id/hidden", async (req) => {
    const { space, changed, kind } = await placeToChange(req);
    if (kind !== "files") throw new HttpError(400, "not in this place");
    const body = await readJson<{ path?: string; hidden?: boolean }>(req);
    await files(() => space.hideFolder(String(body.path ?? ""), body.hidden === true));
    changed();
    return { ok: true };
  });

  // ---------- in several folders ----------

  /** Shows things in the folder `to` too; they stay where they are. */
  router.post("/api/files/:id/places", async (req) => {
    const { space, changed } = await placeToSort(req);
    const body = await readJson<{ paths?: unknown; to?: string }>(req, 4 * 1024 * 1024);
    const paths = strings(body.paths);
    if (!paths.length) throw new HttpError(400, "which files?");
    try {
      for (const path of paths) await files(() => space.addPlace(path, String(body.to ?? "")));
    } finally {
      changed();
    }
    return { ok: true };
  });

  /** How many things a folder, and those in it, only show: who it is shared with doesn't see them. */
  router.get("/api/files/:id/places", async (req) => {
    const { space } = await place(req);
    return { count: await files(() => space.countExtras(filePath(req))) };
  });

  /** Takes things out of a folder that only shows them; the things stay. */
  router.post("/api/files/:id/unplace", async (req) => {
    const { space, changed } = await placeToSort(req);
    const body = await readJson<{ folder?: string; ids?: unknown }>(req, 4 * 1024 * 1024);
    try {
      for (const id of strings(body.ids))
        await files(() => space.removePlace(String(body.folder ?? ""), id));
    } finally {
      changed();
    }
    return { ok: true };
  });

  // ---------- loose files: in no folder ----------

  /** A place of the user's own, or one an admin gives: not someone's photos or a share. */
  const placeToSort = async (req: Request) => {
    const p = await placeToChange(req);
    if (p.kind !== "files") throw new HttpError(400, "not in this place");
    return p;
  };
  /** What is shared of moved things goes along. */
  const movedShares = (libraryId: number, moved: readonly Moved[]) => {
    for (const m of moved) ctx.state.moveShares(libraryId, m.from, m.to);
  };

  router.get("/api/files/:id/loose", async (req) => {
    const { space, kind } = await place(req);
    if (kind !== "files") throw new HttpError(400, "this place only shows its folders");
    return files(async () => ({
      entries: await space.loose(),
      top: (await space.countLoose()).top,
      writable: space.writable,
      encryption: await folderEncryption(space, kind, join(space.root, LOOSE_FOLDER)),
    }));
  });

  /**
   * Releases things from their folders. Where people see them only by a folder that is shared,
   * it asks first (`shared`, what is shared) and does nothing without `sure`.
   */
  router.post("/api/files/:id/release", async (req) => {
    const { space, changed, home } = await placeToSort(req);
    const body = await readJson<{
      paths?: unknown;
      apart?: boolean;
      label?: string;
      sure?: boolean;
    }>(req, 4 * 1024 * 1024);
    const paths = strings(body.paths);
    if (!paths.length) throw new HttpError(400, "which files?");
    const apart = body.apart === true;
    if (!body.sure) {
      const shared = ctx.state
        .sharesOf(home.libraryId)
        .filter((s) =>
          paths.some(
            (p) =>
              p.startsWith(`${s.path}/`) || (apart && (s.path === p || s.path.startsWith(`${p}/`))),
          ),
        );
      if (shared.length) return { shared: [...new Set(shared.map((s) => s.title))], moved: [] };
    }
    const moved: Moved[] = [];
    try {
      for (const path of paths) {
        const some = await files(() =>
          space.release(path, { apart, ...(body.label ? { label: String(body.label) } : {}) }),
        );
        movedShares(home.libraryId, some);
        moved.push(...some);
      }
    } finally {
      changed();
    }
    return { moved };
  });

  /** Puts loose things back where they were released from: `paths`, or all from `folder`. */
  router.post("/api/files/:id/putback", async (req) => {
    const { space, changed, home } = await placeToSort(req);
    const body = await readJson<{ paths?: unknown; folder?: string }>(req, 4 * 1024 * 1024);
    const folder = String(body.folder ?? "");
    const paths = folder
      ? (await files(() => space.loose()))
          .filter((e) => e.from === folder || e.from?.startsWith(`${folder}/`))
          .map((e) => e.path)
      : strings(body.paths);
    if (!paths.length) throw new HttpError(400, "which files?");
    const moved: Moved[] = [];
    try {
      for (const path of paths) {
        const one = await files(() => space.putBack(path));
        movedShares(home.libraryId, [one]);
        moved.push(one);
      }
    } finally {
      changed();
    }
    return { moved };
  });

  /** Where a loose folder made now goes: what is dropped with its folders is put in there. */
  router.post("/api/files/:id/loose", async (req) => {
    const { space } = await placeToSort(req);
    return { path: await files(() => space.looseFolder(new Date())) };
  });

  /** Moves the files at the top of the place to where Allod keeps loose ones. */
  router.post("/api/files/:id/tidy", async (req) => {
    const { space, changed, home } = await placeToSort(req);
    try {
      const moved = await files(() => space.tidy());
      movedShares(home.libraryId, moved);
      return { moved };
    } finally {
      changed();
    }
  });

  router.get("/api/files/:id/file", async (req) => {
    const { space } = await place(req);
    const abs = await files(() => space.file(filePath(req)));
    if (req.query.get("decrypt") === "1") {
      // Decrypting on the server (the session chose it): on the fly, never on disk.
      const sealed = await sealedFile(req, space, abs);
      if (!sealed) throw new HttpError(400, "this file isn't encrypted");
      await sendDecrypted(req, abs, sealed.identity, {
        name: sealed.details.name,
        type: sealed.details.type,
        download: req.query.get("download") === "1",
      });
      return;
    }
    const download = req.query.get("download") === "1" ? basename(abs) : undefined;
    await sendFile(req, abs, {
      cache: "private, no-cache",
      untrusted: true,
      ...(download ? { download } : {}),
    });
  });

  // ---------- documents ----------

  /**
   * Passwords of locked documents, for a few minutes, behind a random key: the frame's address
   * carries the key, never the password. Bound to the user and the file.
   */
  const unlocked = new Map<
    string,
    { user: number; file: string; password: string; until: number }
  >();

  router.get("/api/files/:id/doc", async (req) => {
    const user = userOf(req);
    const { space } = await place(req);
    const abs = await files(() => space.file(filePath(req)));
    // An encrypted document opens while the server holds the session's key, in memory only.
    let sealedDoc: { name: string; bytes: Uint8Array } | undefined;
    if (encryptedNameOf(basename(abs))) {
      try {
        const sealed = await sealedFile(req, space, abs);
        if (!sealed || !isDocument(sealed.details.name)) throw new HttpError(415, "not a document");
        sealedDoc = {
          name: sealed.details.name,
          bytes: await decryptToMemory(abs, sealed.identity, 200 * 1024 * 1024),
        };
      } catch (error) {
        if (!(error instanceof HttpError) || error.status === 415) throw error;
        sendPage(
          req,
          notice(
            { type: "error", message: error.message },
            error.status === 423
              ? "Unlock again to open this encrypted document."
              : `Sorry: ${error.message}.`,
          ),
        );
        return;
      }
    } else if (!isDocument(abs)) throw new HttpError(415, "not a document");
    // The page is made in memory: a huge file is better downloaded.
    if (!sealedDoc && (await stat(abs)).size > 200 * 1024 * 1024) {
      sendPage(
        req,
        notice(
          { type: "error", message: "too big" },
          "This file is too big to show here; download it.",
        ),
      );
      return;
    }
    // To write in it, with whoever else does: the server keeps the document open. An encrypted
    // one is edited alone, as a page that is saved (doc/save).
    if (req.query.get("edit") === "1" && space.writable && !sealedDoc) {
      const { changed } = await place(req);
      const token = parseCookies(req.raw.headers.cookie)[SESSION_COOKIE] ?? "";
      const id = libraryId(req);
      const path = filePath(req);
      try {
        const page = await ctx.live.join(
          { space, path, name: basename(abs), changed },
          {
            name: user.displayName || user.username,
            allowed: async () => {
              const now = ctx.state.sessionUser(token);
              if (now?.id !== user.id) return false;
              return (await ctx.space(now, id)).space.writable;
            },
          },
        );
        sendPage(req, page);
      } catch (error) {
        if (!(error instanceof DocumentError)) throw error;
        sendPage(
          req,
          notice({ type: "edit-refused", message: error.message }, `Sorry: ${error.message}.`),
        );
      }
      return;
    }
    await ctx.live.flush(abs);
    const key = req.query.get("key");
    const lock = key ? unlocked.get(key) : undefined;
    const password =
      lock && lock.user === user.id && lock.file === abs && lock.until > Date.now()
        ? lock.password
        : undefined;
    try {
      const r = await ctx.documents.render(
        sealedDoc?.bytes ?? new Uint8Array(await readFile(abs)),
        sealedDoc?.name ?? basename(abs),
        password,
        // Editing only where the user may change the file.
        {
          edit: req.query.get("edit") === "1" && space.writable,
          // One page at a time, as the reader asked.
          paged: req.query.get("paged") === "1",
        },
      );
      if (r.kind === "locked") {
        sendPage(
          req,
          notice({ type: "locked", wrong: r.wrong }, "This document is locked with a password."),
        );
      } else sendPage(req, r.html);
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      sendPage(req, notice({ type: "error", message: error.message }, `Sorry: ${error.message}.`));
    }
  });

  /** A password for a locked document: answered with a key for the frame's address. */
  /**
   * Saves changes made in a document's page (the operations its editing collected): applied
   * and saved in the document's own format, then written in place. An encrypted document is
   * changed while the server holds the session's key, and written encrypted again.
   */
  router.post("/api/files/:id/doc/save", async (req) => {
    const { space, changed, owner } = await place(req);
    if (!space.writable) throw new HttpError(403, "you can only look at this folder");
    const body = await readJson<{ path?: string; operations?: string; annotations?: string }>(
      req,
      32 * 1024 * 1024,
    );
    const path = String(body.path ?? "");
    const operations = String(body.operations ?? "");
    // A pdf's marks, or the edits of a document edited alone.
    const annotations = String(body.annotations ?? "");
    if (!operations && !annotations) throw new HttpError(400, "no changes");
    const abs = await files(() => space.file(path));
    const sealed = encryptedNameOf(basename(abs)) ? await sealedFile(req, space, abs) : undefined;
    const name = sealed?.details.name ?? basename(abs);
    if (!isDocument(name)) throw new HttpError(415, "not a document");
    // Changed in memory, as it is shown: a huge file isn't.
    if (!sealed && (await stat(abs)).size > 200 * 1024 * 1024)
      throw new HttpError(413, "this file is too big to change here");
    const bytes = sealed
      ? await decryptToMemory(abs, sealed.identity, 200 * 1024 * 1024)
      : new Uint8Array(await readFile(abs));
    let saved: Uint8Array;
    try {
      saved = annotations
        ? await ctx.documents.annotate(bytes, name, annotations)
        : await ctx.documents.save(bytes, name, operations);
    } catch (error) {
      if (error instanceof DocumentError) throw new HttpError(400, error.message);
      throw error;
    }
    // What it grows by counts towards its owner's quota.
    if (owner && saved.length > bytes.length)
      await ctx.checkQuota(owner, saved.length - bytes.length);
    if (sealed) {
      const line = await space.encryptedAt(abs);
      const recipients = (await readRecipients(space.root)).map((r) => r.recipient);
      if (!line || !recipients.length)
        throw new HttpError(409, "this encrypted file can't be written here");
      await writeAtomic(abs, await encryptBytes(recipients, saved));
      // Its name line says the new size and time (sealed again with its entry key).
      const key = await new EntryKeys(space.root, sealed.identity).get(line.k);
      await appendNameLine(
        dirname(abs),
        sealName({ k: line.k, key }, line.id, {
          ...sealed.details,
          size: saved.length,
          modified: new Date().toISOString(),
        }),
      );
    } else {
      await files(() =>
        space.write(path, Readable.from([Buffer.from(saved)]), { overwrite: true }),
      );
    }
    changed();
    return { ok: true, size: saved.length };
  });

  router.post("/api/files/:id/doc/unlock", async (req) => {
    const user = userOf(req);
    const { space } = await place(req);
    const body = await readJson<{ path?: string; password?: string }>(req);
    const abs = await files(() => space.file(String(body.path ?? "")));
    const now = Date.now();
    for (const [k, v] of unlocked) if (v.until < now) unlocked.delete(k);
    const key = randomBytes(18).toString("base64url");
    unlocked.set(key, {
      user: user.id,
      file: abs,
      password: String(body.password ?? ""),
      until: now + 10 * 60_000,
    });
    return { key };
  });

  router.get("/api/files/:id/thumb", async (req) => {
    const { space } = await place(req);
    const abs = await files(() => space.file(filePath(req)));
    if (encryptedNameOf(basename(abs))) {
      // Made in memory while the server holds the session's key; else the browser makes its own.
      const sealed =
        req.query.get("decrypt") === "1" ? await sealedFile(req, space, abs) : undefined;
      const made =
        sealed && /^image\//.test(sealed.details.type)
          ? await decryptedThumb(abs, sealed.identity, req.query.get("size") === "l" ? "l" : "s")
          : undefined;
      if (!made) throw new HttpError(404, "no preview for this file");
      sendBytes(req, made, "image/webp");
      return;
    }
    const info = await stat(abs);
    const size = req.query.get("size") === "l" ? "l" : "s";
    // Cached outside the folder (it may be someone's, or read-only), by path and version.
    const key = createHash("sha256").update(`${abs}\0${info.size}\0${info.mtimeMs}`).digest("hex");
    const thumb = await thumbnail(join(ctx.dataDir, ".cache", "files"), abs, key, size);
    if (!thumb) throw new HttpError(404, "no preview for this file");
    await sendFile(req, thumb, { cache: "private, max-age=86400", type: "image/webp" });
  });

  router.post("/api/files/:id/folder", async (req) => {
    const { space, changed } = await placeToChange(req);
    const body = await readJson<{
      path?: string;
      name?: string;
      encrypted?: unknown;
      /** What it takes the place of (encrypted, or decrypted). */
      instead?: string;
    }>(req);
    const line = body.encrypted
      ? await files(async () => nameLine(body.encrypted, true))
      : undefined;
    const path = await files(() =>
      space.mkdir(String(body.path ?? ""), String(body.name ?? ""), line),
    );
    if (body.instead) await files(() => space.succeed(String(body.instead), path));
    changed();
    return { path };
  });

  router.post("/api/files/:id/move", async (req) => {
    const { space, changed, home } = await placeToChange(req);
    const body = await readJson<{ path?: string; to?: string; name?: string }>(req);
    const path = await files(() =>
      space.move(
        String(body.path ?? ""),
        body.to === undefined ? undefined : String(body.to),
        String(body.name ?? ""),
      ),
    );
    const inHome = (p: string) => join(home.path, p);
    ctx.state.moveShares(home.libraryId, inHome(String(body.path ?? "")), inHome(path));
    changed();
    return { path };
  });

  /**
   * Chosen files and folders (with what is in them) as one zip. Encrypted ones go in decrypted
   * while the server holds the session's key, else as they are on disk (the browser zips
   * encrypted ones itself when it decrypts them).
   */
  router.post("/api/files/:id/zip", async (req) => {
    const user = userOf(req);
    const { space } = await place(req);
    const body = await readJson<{ paths?: unknown[]; name?: string }>(req, 4 * 1024 * 1024);
    const paths = strings(body.paths);
    if (!paths.length) throw new HttpError(400, "which files?");
    const chosen: Entry[] = [];
    for (const p of paths) {
      const info = await files(() => space.info(p));
      const line = await space.encryptedAt(await space.resolve(p));
      chosen.push(line ? { ...info, encrypted: line } : info);
    }
    const identity = ctx.keys.sessionIdentity(user, auth.get(req)?.session);
    const keys = identity ? new EntryKeys(space.root, identity) : undefined;
    const unique = uniqueNames();
    const nameOf = async (e: Entry) => {
      if (!e.encrypted || !keys) return { name: e.name, open: !e.encrypted };
      try {
        return { name: openName(await keys.get(e.encrypted.k), e.encrypted).name, open: true };
      } catch {
        return { name: e.name, open: false };
      }
    };
    async function* one(e: Entry, prefix: string): AsyncGenerator<ZipEntry> {
      const { name, open } = await nameOf(e);
      const at = prefix ? `${prefix}/${name}` : name;
      const abs = await space.resolve(e.path);
      const modified = new Date(e.modified);
      if (e.dir) {
        const inside = await space.list(e.path);
        if (!inside.length) yield { name: unique(at), dir: true, modified };
        for (const child of inside) yield* one(child, at);
      } else if (e.encrypted && open && identity) {
        yield { name: unique(at), modified, stream: () => decryptedStream(abs, identity) };
      } else yield { name: unique(at), modified, file: abs };
    }
    const label =
      String(body.name ?? "") ||
      (chosen.length === 1 ? (await nameOf(chosen[0] as Entry)).name : "");
    return offerZip(user, zipName(label || "Files"), async function* () {
      for (const e of chosen) yield* one(e, "");
    });
  });

  /** Deleting moves to the place's bin; answers the item, to undo with a restore. */
  router.delete("/api/files/:id/item", async (req) => {
    const { space, changed, home, kind } = await placeToChange(req);
    if (req.query.get("forever") === "1" && kind === "shared")
      throw new HttpError(403, "what is shared with you is deleted to its owner's bin");
    if (req.query.get("forever") === "1") {
      // Once it is encrypted (or decrypted) elsewhere: the bin would keep the other copy.
      await files(() => space.remove(filePath(req)));
      changed();
      return { ok: true };
    }
    if (!space.writable) throw new HttpError(403, "you can only look at this folder");
    // Other folders that show it, or something in it, don't any more: said with the answer.
    const also = kind === "files" ? await files(() => space.shownIn(filePath(req))) : [];
    // To the bin of the place it really is in, also from a shared folder.
    const item = await files(async () => {
      const abs = await space.resolve(filePath(req));
      if (abs === space.root) throw new FileSpaceError("the folder itself can't be deleted");
      return new FileBin(home.space).trash(join(home.path, filePath(req)), userOf(req).username);
    });
    changed();
    return { ok: true, item, ...(also.length ? { also } : {}) };
  });

  // ---------- the bin of a place (for those who may change it) ----------

  const binOf = async (req: Request) => {
    const p = await placeToChange(req);
    if (!p.space.writable) throw new HttpError(403, "you can only look at this folder");
    if (p.kind === "shared") throw new HttpError(403, "the bin is its owner's");
    return { ...p, bin: new FileBin(p.space) };
  };
  const freed = (owner: { id: number } | undefined) =>
    ctx.usage.invalidate(owner ? `user:${owner.id}` : undefined);

  router.get("/api/files/:id/bin", async (req) => {
    const { bin, owner } = await binOf(req);
    const [items, bytes] = await files(() => Promise.all([bin.list(), bin.bytes()]));
    return {
      items,
      // Measured, not added up from what items say: leftovers count too.
      bytes,
      days: BIN_DAYS,
      // In someone's own folder the bin counts towards their quota: "yours" or the owner's.
      quota: owner ? (owner.id === userOf(req).id ? "yours" : owner.username) : null,
    };
  });

  router.post("/api/files/:id/bin/:item/restore", async (req) => {
    const { space, changed, home, kind } = await placeToChange(req);
    if (!space.writable) throw new HttpError(403, "you can only look at this folder");
    const bin = new FileBin(home.space);
    const id = req.params.item ?? "";
    const top = home.path ? `${home.path}/` : "";
    // From a shared folder: only what the user deleted there themselves (to undo it).
    if (kind === "shared") {
      const item = (await bin.list()).find((i) => i.id === id);
      if (item?.by !== userOf(req).username || !item.path.startsWith(top))
        throw new HttpError(404, "no such item in the bin");
    }
    const path = (await files(() => bin.restore(id))).slice(top.length);
    changed();
    return { path };
  });

  router.delete("/api/files/:id/bin/:item", async (req) => {
    const { bin, owner } = await binOf(req);
    await files(() => bin.purge(req.params.item ?? ""));
    freed(owner);
    return { ok: true };
  });

  router.delete("/api/files/:id/bin", async (req) => {
    const { bin, owner } = await binOf(req);
    const removed = await files(() => bin.empty());
    freed(owner);
    return { removed };
  });

  /** Finished uploads into a folder, keeping the folders they were dropped with. */
  router.post("/api/files/:id/upload", async (req) => {
    const user = userOf(req);
    const { space, changed, owner, kind, home } = await placeToChange(req);
    const body = await readJson<{
      path?: string;
      uploads?: string[];
      /** Encrypted in the browser: the names line of each upload (named `<id>.age`). */
      encrypted?: Record<string, unknown>;
      /** Kept plain even in a folder that encrypts (the user decrypted it on purpose). */
      plain?: boolean;
      /** With `path` "": into no folder, kept with the loose ones. */
      loose?: boolean;
      /** What it takes the place of (encrypted, or decrypted). */
      instead?: string;
      /** Labels for the plain files (encrypted ones have theirs in their names line). */
      labels?: unknown;
    }>(req);
    const uploads = [...new Set(strings(body.uploads))].map((id) => {
      const upload = ctx.state.upload(id);
      if (!upload || upload.userId !== user.id) throw new HttpError(404, "no such upload");
      if (!uploadComplete(upload) || ctx.fetching(upload.id))
        throw new HttpError(409, `${upload.name} is still uploading`);
      return upload;
    });
    // Into someone else's own folder, it counts against their quota.
    if (owner && owner.id !== user.id && space.writable)
      await ctx.checkQuota(
        owner,
        uploads.reduce((n, u) => n + u.size, 0),
      );
    const placed: string[] = [];
    try {
      const path = String(body.path ?? "");
      for (const upload of uploads) {
        const rel = relative(ctx.uploadRoot(upload), upload.path).split(sep).join("/");
        const into =
          body.loose === true && kind === "files" && !path
            ? await files(async () => space.looseFolder((await stat(upload.path)).mtime))
            : path;
        const sealed = body.encrypted?.[upload.id];
        if (kind === "shared") {
          const folder = await files(() => space.resolve(join(into, dirname(rel))));
          if (sealed !== undefined || (await encryptionRule(home.space.root, folder)))
            throw new HttpError(409, "this folder encrypts what comes in; only its owner can add");
        }
        if (sealed !== undefined) {
          // Encrypted in the browser: its names line goes in first (never a file without it).
          const line = await files(async () => nameLine(sealed, false));
          if (basename(rel) !== `${line.id}.age`)
            throw new HttpError(400, "an encrypted upload is named by its id");
          const folder = await files(() => space.resolve(join(into, dirname(rel))));
          await appendNameLine(folder, line);
          placed.push(await files(() => space.put(upload.path, into, rel)));
        } else {
          const folder = await files(() => space.resolve(join(into, dirname(rel))));
          const rule =
            kind === "files" && space.writable && body.plain !== true
              ? await encryptionRule(space.root, folder)
              : undefined;
          if (rule) {
            // A plain upload into a folder that encrypts: encrypted here, on arrival.
            placed.push(await files(() => sealArrival(ctx, space, into, rel, upload.path)));
          } else placed.push(await files(() => space.put(upload.path, into, rel)));
        }
        await ctx.deleteUpload(upload.id);
      }
      const labels = strings(body.labels);
      const plain = placed.filter((p) => !encryptedNameOf(basename(p)));
      if (labels.length && plain.length && kind !== "photos")
        await files(() => space.label(plain, { add: labels }));
      if (body.instead && placed[0])
        await files(() => space.succeed(String(body.instead), placed[0] as string));
    } finally {
      if (placed.length) changed();
    }
    return { paths: placed };
  });

  // ---------- uploads ----------

  /** An upload as the browser sees it: where it is on the server stays there. */
  const uploadView = ({ path, ...upload }: Upload) => {
    // A file of a dropped folder: the folders it was in ("Trips/Italy").
    const rel = relative(ctx.uploadRoot(upload), path).split(sep).join("/");
    return {
      ...upload,
      folder: rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "",
      fetching: ctx.fetching(upload.id),
    };
  };

  /** The user's own uploads among `ids`. */
  const ownUploads = (req: Request, ids: unknown): Upload[] => {
    const user = userOf(req);
    return strings(ids).map((id) => {
      const upload = ctx.state.upload(id);
      if (!upload || upload.userId !== user.id) throw new HttpError(404, "no such upload");
      return upload;
    });
  };

  // Out of the import page's batch, kept until removed (what Allod couldn't tell).
  router.post("/api/uploads/aside", async (req) => {
    const body = await readJson<{ uploads?: string[] }>(req);
    const now = new Date().toISOString();
    for (const upload of ownUploads(req, body.uploads))
      if (!upload.doneAt) ctx.state.setUploadDone(upload.id, now, null);
    return { ok: true };
  });

  // A file chosen again: is it this upload? Pieces of it by their SHA-256 (see samplesOf).
  router.post("/api/uploads/:upload/same", async (req) => {
    const [upload] = ownUploads(req, [req.params.upload]);
    const body = await readJson<{
      samples?: { offset?: number; length?: number; sha256?: string }[];
    }>(req);
    const samples = Array.isArray(body.samples) ? body.samples.slice(0, 8) : [];
    if (!upload || !uploadComplete(upload) || ctx.fetching(upload.id) || samples.length === 0)
      return { same: false };
    const file = await open(upload.path, "r").catch(() => undefined);
    if (!file) return { same: false };
    try {
      for (const s of samples) {
        const offset = Number(s.offset);
        const length = Number(s.length);
        if (
          !Number.isSafeInteger(offset) ||
          !Number.isSafeInteger(length) ||
          offset < 0 ||
          length < 0 ||
          length > 1024 * 1024 ||
          offset + length > upload.size
        )
          return { same: false };
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await file.read(buffer, 0, length, offset);
        const hash = createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("hex");
        if (bytesRead !== length || hash !== s.sha256) return { same: false };
      }
      return { same: true };
    } finally {
      await file.close();
    }
  });

  // Back into the batch, to import again without sending it again.
  router.post("/api/uploads/again", async (req) => {
    const body = await readJson<{ uploads?: string[] }>(req);
    const uploads = ownUploads(req, body.uploads);
    for (const upload of uploads) ctx.state.setUploadDone(upload.id, null, null);
    return { uploads: uploads.map((u) => uploadView(ctx.state.upload(u.id) as Upload)) };
  });

  router.get("/api/uploads", (req) => ({
    uploads: ctx.state.uploadsFor(userOf(req).id).map(uploadView),
  }));

  // A link the server fetches itself (a shared file, a backup on a web server): no detour
  // through the browser. It then is an upload like any other.
  router.post("/api/uploads/link", async (req) => {
    const user = userOf(req);
    const body = await readJson<{ url?: string }>(req);
    const upload = await ctx.fetchLink(user, String(body.url ?? ""));
    return { upload: uploadView(upload) };
  });

  router.post("/api/uploads/:upload/retry", (req) => {
    const user = userOf(req);
    const upload = ctx.state.upload(req.params.upload ?? "");
    if (!upload || upload.userId !== user.id) throw new HttpError(404, "no such upload");
    ctx.retryLink(upload);
    return { upload: uploadView(ctx.state.upload(upload.id) as Upload) };
  });

  router.post("/api/uploads/:upload/pause", async (req) => {
    const user = userOf(req);
    const upload = ctx.state.upload(req.params.upload ?? "");
    if (!upload || upload.userId !== user.id) throw new HttpError(404, "no such upload");
    await ctx.pauseLink(upload);
    return { upload: uploadView(ctx.state.upload(upload.id) as Upload) };
  });

  router.post("/api/uploads", async (req) => {
    const user = userOf(req);
    const body = await readJson<{ name?: string; size?: number; folder?: string }>(req);
    const name = basename(String(body.name ?? ""))
      .replace(/[\\/\0]/g, "_")
      .slice(0, 200);
    // A file from a dropped folder keeps the folders it was in (for albums), made safe.
    const folder = String(body.folder ?? "")
      .split(/[\\/]/)
      .map((s) => s.replace(/\0/g, "").trim().slice(0, 120))
      .filter((s) => s && s !== "." && s !== "..")
      .slice(0, 12);
    const size = Number(body.size);
    if (!name || name === "." || name === ".." || !Number.isSafeInteger(size) || size <= 0)
      throw new HttpError(400, "name and size, please");
    await ctx.checkQuota(user, size);
    const id = randomBytes(12).toString("base64url");
    const path = join(ctx.uploadDir(user), id, ...folder, name);
    await mkdir(dirname(path), { recursive: true });
    return {
      upload: uploadView(ctx.state.createUpload({ id, userId: user.id, name, size, path })),
    };
  });

  router.put("/api/uploads/:upload", async (req) => {
    const user = userOf(req);
    const upload = ctx.state.upload(req.params.upload ?? "");
    if (!upload || upload.userId !== user.id) throw new HttpError(404, "no such upload");
    if (upload.url) throw new HttpError(409, "the server fetches this one from its link");
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.raw.headers["content-range"] ?? "");
    if (!range) throw new HttpError(400, "Content-Range: bytes start-end/total");
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (Number(range[3]) !== upload.size || end < start || end >= upload.size) {
      throw new HttpError(400, "range doesn't fit the upload");
    }
    if (end - start + 1 > MAX_CHUNK) throw new HttpError(413, "chunk too large");
    const stop = end + 1;
    if (start < upload.received) {
      // The client lost track (a retry after a dropped connection): tell it where to go on.
      throw new HttpError(409, `expected offset ${upload.received}`);
    }
    // Arrived already (a retry whose answer got lost): nothing to write.
    if (upload.ahead.some(([a, b]) => a <= start && stop <= b))
      return { upload: uploadView(upload) };
    if (start > upload.received + UPLOAD_AHEAD) {
      throw new HttpError(409, `too far ahead: expected offset ${upload.received}`);
    }
    const busy = writing.get(upload.id) ?? [];
    if (busy.some(([a, b]) => start < b && a < stop)) {
      throw new HttpError(409, "this piece is being written already");
    }
    const piece: [number, number] = [start, stop];
    writing.set(upload.id, [...busy, piece]);
    try {
      const length = end - start + 1;
      let written = 0;
      const counter = async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          written += chunk.length;
          if (written > length) throw new HttpError(400, "more data than the range says");
          yield chunk;
        }
      };
      // Pieces come in any order, each written at its place; only complete ones count, so what a
      // broken one left behind is written over when it comes again.
      await (await open(upload.path, "a")).close();
      await pipeline(req.raw, counter, createWriteStream(upload.path, { flags: "r+", start }));
      if (written !== length) throw new HttpError(400, "the piece was cut short; send it again");
      // Read again: other pieces may have arrived meanwhile (nothing awaits from here on).
      const now = ctx.state.upload(upload.id);
      if (!now) throw new HttpError(404, "no such upload");
      const next = withPiece(now.received, now.ahead, start, stop);
      ctx.state.setUploadReceived(upload.id, next.received, next.ahead);
      if (next.received >= upload.size) {
        // Whatever an earlier try left past the end goes.
        await truncate(upload.path, upload.size);
        // The file's own date from the browser: a hint for photos that carry none.
        const modified = Number(req.raw.headers["x-allod-modified"]);
        if (Number.isFinite(modified) && modified > 0) {
          const at = new Date(modified);
          await utimes(upload.path, at, at).catch(() => {});
        }
      }
    } finally {
      const left = (writing.get(upload.id) ?? []).filter((p) => p !== piece);
      if (left.length) writing.set(upload.id, left);
      else writing.delete(upload.id);
      ctx.usage.invalidate(`user:${user.id}`);
    }
    return { upload: uploadView(ctx.state.upload(upload.id) as Upload) };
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
      kinds: ctx
        .kinds()
        .filter((k) => !k.hidden)
        .map(({ run: _run, ...k }) => k),
      canBrowse: auth.get(req)?.user?.isAdmin === true && ctx.importRoots().length > 0,
    };
  });

  // What was dropped in: which import each upload or server path is for.
  router.post("/api/imports/detect", async (req) => {
    const user = userOf(req);
    const body = await readJson<{ uploads?: string[]; paths?: string[] }>(req);
    const items: { upload?: string; path?: string; rel?: string; file: string; name: string }[] =
      [];
    for (const id of strings(body.uploads)) {
      const upload = ctx.state.upload(id);
      if (!upload || upload.userId !== user.id) throw new HttpError(404, "no such upload");
      if (!uploadComplete(upload) || ctx.fetching(upload.id))
        throw new HttpError(409, `${upload.name} is still uploading`);
      const rel = relative(ctx.uploadRoot(upload), upload.path).split(sep).join("/");
      items.push({ upload: id, rel, file: upload.path, name: upload.name });
    }
    const paths = strings(body.paths);
    if (paths.length > 0 && !user.isAdmin)
      throw new HttpError(403, "only admins can import from the server");
    for (const path of paths) {
      const real = await ctx.serverPath(path).catch((e: Error) => {
        throw new HttpError(403, e.message);
      });
      items.push({ path: real, file: real, name: basename(real) });
    }
    const groups = new Map<
      string,
      { kind: string; uploads: string[]; paths: string[]; names: string[]; media: number }
    >();
    const unknown: string[] = [];
    /** Takeout parts with nothing to import, and what they hold instead. */
    const takeout: { name: string; holds: string[] }[] = [];
    const add = (finding: Finding, name: string, uploads: string[], path?: string) => {
      if (finding.kinds.length === 0) {
        if (finding.takeout) takeout.push({ name, holds: finding.takeout });
        else unknown.push(name);
        return;
      }
      // One Takeout part may go into several imports (Contacts and Calendar).
      for (const kind of finding.kinds) {
        const group = groups.get(kind) ?? { kind, uploads: [], paths: [], names: [], media: 0 };
        group.uploads.push(...uploads);
        if (path) group.paths.push(path);
        if (group.names.length < 5) group.names.push(name);
        group.media += finding.media;
        groups.set(kind, group);
      }
    };
    // A dropped folder came as many uploads: it is told by all its names together.
    const folders = new Map<string, { ids: string[]; rels: string[] }>();
    for (const item of items) {
      if (item.rel?.includes("/")) {
        const root = item.rel.split("/")[0] as string;
        const folder = folders.get(root) ?? { ids: [], rels: [] };
        folder.ids.push(item.upload as string);
        folder.rels.push(item.rel);
        folders.set(root, folder);
      } else {
        add(await detect(item.file), item.name, item.upload ? [item.upload] : [], item.path);
      }
    }
    for (const [root, folder] of folders) add(detectNames(folder.rels), root, folder.ids);
    return { groups: [...groups.values()], unknown, takeout };
  });

  // Without the options: they may hold secrets (a backup's password).
  const jobView = ({ options: _options, ...job }: ReturnType<typeof ctx.state.jobs>[number]) => ({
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

  // The imports the import page found, started together.
  router.post("/api/jobs/batch", async (req) => {
    const user = userOf(req);
    const body = await readJson<{
      jobs?: {
        libraryId?: number;
        kind?: string;
        uploads?: string[];
        paths?: string[];
        options?: Record<string, unknown>;
      }[];
    }>(req);
    const jobs = await ctx.startImports(
      user,
      (Array.isArray(body.jobs) ? body.jobs : []).map((j) => ({
        libraryId: Number(j.libraryId),
        kind: String(j.kind ?? ""),
        uploads: strings(j.uploads),
        paths: strings(j.paths),
        options: typeof j.options === "object" && j.options ? j.options : {},
      })),
    );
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
      uploads: strings(body.uploads),
      paths: strings(body.paths),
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
        users.map(async (u) => ({
          ...publicUser(u),
          usedBytes: await ctx.usedBytes(u, { stale: true }),
        })),
      ),
    };
  });

  /** A folder on the server, as an admin gives it: absolute, and normalised. */
  const folder = (value: unknown): string => {
    const path = String(value ?? "").trim();
    if (!isAbsolute(path)) throw new HttpError(400, "give an absolute folder on the server");
    return resolve(path);
  };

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
    // Special folders: put the user's libraries somewhere else than the default.
    const special = (
      [
        ["photos", body.photosPath],
        ["messages", body.messagesPath],
      ] as const
    ).flatMap(([app, path]) => (String(path ?? "").trim() ? [[app, folder(path)] as const] : []));
    const used = new Set(ctx.state.libraries().map((l) => l.path));
    if (special.some(([, path]) => used.has(path))) {
      throw new HttpError(400, "another library already uses this folder");
    }
    const user = await ctx.createUser({
      username: String(body.username ?? "")
        .trim()
        .toLowerCase(),
      displayName: String(body.displayName ?? ""),
      password: String(body.password ?? ""),
      isAdmin: body.isAdmin === true,
      quotaBytes: quota(body.quotaBytes) ?? null,
    });
    for (const [app, path] of special) {
      const lib = ctx.state.libraries().find((l) => l.ownerId === user.id && l.app === app);
      await makeFolder(path);
      if (lib) ctx.state.updateLibrary(lib.id, { path });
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
    if (patch.disabled || patch.password) ctx.keys.forgetUser(id);
    ctx.usage.invalidate(`user:${id}`);
    return { user: publicUser(user) };
  });

  router.delete("/api/admin/users/:id", async (req) => {
    const admin = adminOf(req);
    const id = intParam(req.params.id, "user");
    if (id === admin.id) throw new HttpError(400, "you can't delete yourself");
    await ctx.deleteUser(id);
    return { ok: true };
  });

  router.get("/api/admin/libraries", async (req) => {
    adminOf(req);
    return {
      libraries: await Promise.all(
        ctx.state.libraries().map(async (l) => {
          const inPlace = await ctx.inPlaceOf(l);
          return {
            ...l,
            members: ctx.state.members(l.id),
            inPlace,
            /** Anything in it yet: empty ones are shown last. */
            filled: await filledOf(inPlace?.folder ?? l.path),
          };
        }),
      ),
    };
  });

  /** A folder read in place, as an admin gives it; null ends it. */
  const inPlaceOption = (value: unknown) => {
    if (value === null) return null;
    if (typeof value !== "object" || !value) throw new HttpError(400, "inPlace: { folder, write }");
    const v = value as { folder?: unknown; imports?: unknown; write?: unknown };
    const imports = v.imports === undefined ? undefined : String(v.imports).trim();
    if (imports !== undefined && (imports.split(/[\\/]/).includes("..") || isAbsolute(imports)))
      throw new HttpError(400, "inPlace.imports: a subfolder, like Imports");
    return {
      folder: folder(v.folder),
      ...(imports ? { imports } : {}),
      write: v.write === true,
    };
  };

  /** What a folder holds, app by app: see survey.ts. */
  router.get("/api/admin/survey", async (req) => {
    adminOf(req);
    const root = folder(req.query.get("path"));
    // A folder for one user keeps Photos' own data with theirs, a shared one apart.
    const owner = req.query.get("owner")
      ? ctx.state.userById(Number(req.query.get("owner")))
      : undefined;
    // The library being edited isn't in the way of what it may become.
    const except = Number(req.query.get("except"));
    const libraries = ctx.state.libraries().filter((l) => l.id !== except);
    const known = await Promise.all(
      libraries.map(async (l) => ({ ...l, inPlace: (await ctx.inPlaceOf(l))?.folder })),
    );
    const spare = spareFolder(
      owner ? join(ctx.dataDir, "users", owner.username, "folders") : join(ctx.dataDir, "shared"),
      root,
      (p) => libraries.some((l) => l.path === p),
    );
    try {
      return await survey(root, known, spare);
    } catch {
      throw new HttpError(400, `${root} can't be read`);
    }
  });

  /** A library's folder, made where it isn't there yet; a refusal (no such disk, no access) says so. */
  const makeFolder = async (path: string) => {
    try {
      await mkdir(path, { recursive: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new HttpError(
        400,
        code === "EACCES" || code === "EROFS" || code === "EPERM"
          ? `Allod can't make ${path}: is the path right, and is the folder there?`
          : `Allod can't make ${path} (${code ?? "error"})`,
      );
    }
  };

  /** Whose a library is: a user's id, or null for a shared one. */
  const ownerOption = (value: unknown): number | null | undefined => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const id = Number(value);
    if (!Number.isSafeInteger(id) || !ctx.state.userById(id))
      throw new HttpError(400, "no such user");
    return id;
  };

  /**
   * A library's own folder must take writing: Allod keeps its notes there (all apps but Files,
   * which can show a read-only folder to look at). Photos you have read in place instead.
   */
  const checkWritable = async (app: App, path: string, inPlace: boolean) => {
    if (app === "files" || (await writable(path))) return;
    throw new HttpError(
      400,
      app === "photos" && !inPlace
        ? `Allod can't write to ${path}. For photos you already have there, choose "A folder I already have": Allod reads it in place and keeps its notes elsewhere.`
        : `Allod can't write to ${path}, and the library keeps its own notes there. Give a folder Allod can write to.`,
    );
  };

  router.post("/api/admin/libraries", async (req) => {
    adminOf(req);
    const body = await readJson<{
      app?: App;
      name?: string;
      path?: string;
      inPlace?: unknown;
      ownerId?: number | null;
    }>(req);
    const path = folder(body.path);
    const inPlace = body.inPlace === undefined ? undefined : inPlaceOption(body.inPlace);
    await checkWritable(body.app as App, path, !!inPlace);
    // Before the library: one whose folder can't be made isn't added.
    await makeFolder(path);
    const library = ctx.state.createLibrary({
      app: body.app as App,
      name: String(body.name ?? ""),
      path,
      ownerId: ownerOption(body.ownerId) ?? null,
    });
    if (inPlace) {
      try {
        await ctx.setInPlace(adminOf(req), library.id, inPlace);
      } catch (error) {
        ctx.state.deleteLibrary(library.id);
        throw error;
      }
    }
    return { library };
  });

  router.patch("/api/admin/libraries/:id", async (req) => {
    adminOf(req);
    const body = await readJson<{
      name?: string;
      path?: string;
      inPlace?: unknown;
      ownerId?: number | null;
    }>(req);
    const patch: { name?: string; path?: string; ownerId?: number | null } = {};
    if (body.name !== undefined) patch.name = String(body.name);
    const owner = ownerOption(body.ownerId);
    if (owner !== undefined) patch.ownerId = owner;
    if (body.path !== undefined) {
      patch.path = folder(body.path);
      const was = ctx.state.libraryById(libraryId(req));
      if (was && patch.path !== was.path)
        await checkWritable(
          was.app,
          patch.path,
          // Read in place after this: as asked, or as it was when not asked.
          body.inPlace === undefined ? !!(await ctx.inPlaceOf(was)) : body.inPlace !== null,
        );
      await makeFolder(patch.path);
    }
    const before = ctx.state.libraryById(libraryId(req));
    const library = ctx.state.updateLibrary(libraryId(req), patch);
    if (before && before.ownerId !== library.ownerId) {
      // Another quota, and (in Photos) another owner's chats.
      ctx.usage.invalidate();
      if (library.app === "photos") await ctx.membersChanged(library);
    }
    if (body.inPlace !== undefined)
      await ctx.setInPlace(adminOf(req), library.id, inPlaceOption(body.inPlace));
    return { library, inPlace: await ctx.inPlaceOf(library) };
  });

  router.delete("/api/admin/libraries/:id", async (req) => {
    adminOf(req);
    const id = libraryId(req);
    const lib = ctx.state.libraryById(id);
    ctx.state.deleteLibrary(id);
    // What its lists were made of goes with it (the folder itself stays).
    if (lib) await rm(join(ctx.configDir, "cache", `${lib.app}-${lib.id}.json`), { force: true });
    if (lib?.app === "files") ctx.forgetFiles(lib);
    return { ok: true };
  });

  router.put("/api/admin/libraries/:id/members", async (req) => {
    adminOf(req);
    const body = await readJson<{ userId?: number; role?: Role | null }>(req);
    const id = libraryId(req);
    ctx.state.setMember(id, Number(body.userId), body.role ?? null);
    const lib = ctx.state.libraryById(id);
    if (lib) await ctx.membersChanged(lib);
    return { members: ctx.state.members(id) };
  });

  router.get("/api/admin/settings", (req) => {
    adminOf(req);
    return { importRoots: ctx.importRoots(), autoTags: ctx.autoTags() };
  });

  router.put("/api/admin/settings", async (req) => {
    adminOf(req);
    const body = await readJson<{ importRoots?: string[]; autoTags?: boolean }>(req);
    if (body.autoTags !== undefined) ctx.state.setSetting("autoTags", body.autoTags === true);
    if (body.importRoots !== undefined) {
      const roots = strings(body.importRoots).filter((r) => r.trim());
      ctx.state.setSetting("importRoots", roots.map(folder));
    }
    return { importRoots: ctx.importRoots(), autoTags: ctx.autoTags() };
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
      configDir: ctx.configDir,
      disk: await diskSpace(ctx.dataDir),
      tools: await previewTools(),
    };
  });

  /** Handles one request; returns false if no API route matches. */
  return async function handle(req: Request): Promise<boolean> {
    const found = router.match(req.method, req.path);
    if (!found) return false;
    req.params = found.params;
    // On the port for the internet nobody is signed in, whatever cookie comes along.
    const token = req.outside ? undefined : parseCookies(req.raw.headers.cookie)[SESSION_COOKIE];
    const user = token ? ctx.state.sessionUser(token) : undefined;
    auth.set(req, user && token ? { user, session: sessionIdOf(token) } : {});
    if (req.method !== "GET" && req.method !== "HEAD" && req.raw.headers["x-allod"] !== "1") {
      throw new HttpError(403, "missing X-Allod header");
    }
    try {
      const result = await found.handler(req);
      if (!req.res.headersSent && result !== undefined) sendJson(req.res, 200, result);
    } catch (error) {
      if (error instanceof AccessError) throw new HttpError(404, error.message);
      if (error instanceof QuotaError) throw new HttpError(507, error.message);
      if (error instanceof StateError || error instanceof LinkError)
        throw new HttpError(400, error.message);
      throw error;
    }
    return true;
  };
}
