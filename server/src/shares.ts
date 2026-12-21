// Sharing: a file or folder of Files, or an album of Photos, by a link for anyone who has it, or
// (from Files) with a user of this server, who finds it in their Files. To look at, or to change
// too. It can end on a day, a link can ask for a password, and its owner can take it back.
// Encrypted things aren't shared this way (the server can't read them). A link's token is kept
// only as a hash. See spec/sharing.md.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, extname, join, posix } from "node:path";
import { Readable } from "node:stream";
import { DocumentError, isChangeableDocument, isDocument } from "@allod/documents-server";
import { FileBin, type FileSpace, FileSpaceError } from "@allod/files-server";
import { encryptedNameOf, encryptionRule } from "@allod/seal/node";
import { clientAddressOf } from "./api.ts";
import type { Context } from "./context.ts";
import { notice, sendPage } from "./doc-pages.ts";
import {
  HttpError,
  intParam,
  parseCookies,
  type Request,
  type Router,
  readJson,
  sendFile,
} from "./http.ts";
import { hashPassword, type Role, type Share, type User, verifyPassword } from "./state.ts";
import { thumbnail } from "./thumbs.ts";
import { sendZip, uniqueNames, type ZipEntry, zipName } from "./zip.ts";

/** An encrypted file or folder, or something in one. */
const sealedPath = (path: string) => path.split("/").some((p) => encryptedNameOf(p));

/** Errors of a place's folder as HTTP errors. */
const inFiles = async <T>(work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof FileSpaceError) throw new HttpError(error.status, error.message);
    throw error;
  }
};

/** What the owner sees of a share (never a link's token, which is only in the address given once). */
const viewOf = (ctx: Context) => (s: Share) => ({
  id: s.id,
  libraryId: s.libraryId,
  kind: s.kind,
  path: s.path,
  title: s.title,
  role: s.role,
  to: s.toUserId === null ? null : personOf(ctx.state.userById(s.toUserId)),
  hasPassword: s.hasPassword,
  createdAt: s.createdAt,
  expiresAt: s.expiresAt,
  views: s.views,
});

const personOf = (u: User | undefined) =>
  u ? { username: u.username, displayName: u.displayName } : null;

const roleOf = (value: unknown): Role => {
  if (value === undefined || value === "read") return "read";
  if (value === "write") return "write";
  throw new HttpError(400, "role: read or write");
};

const COOKIE = "allod-share";

/** Wrong passwords per link and address: after 5, a wait that doubles (at most 15 minutes). */
const tries = new Map<string, { count: number; until: number; at: number }>();
function guessing(key: string): void {
  const t = tries.get(key);
  if (t && t.until > Date.now())
    throw new HttpError(
      429,
      `too many attempts; try again in ${Math.ceil((t.until - Date.now()) / 1000)} s`,
    );
}
function wrongGuess(key: string): void {
  const now = Date.now();
  for (const [k, t] of tries) if (now - t.at > 15 * 60_000 && t.until < now) tries.delete(k);
  const t = tries.get(key) ?? { count: 0, until: 0, at: now };
  t.count++;
  t.at = now;
  if (t.count >= 5) t.until = now + Math.min(15 * 60_000, 2 ** (t.count - 5) * 30_000);
  tries.set(key, t);
}

/** The request came over HTTPS (directly, or through a proxy that says so). */
const secure = (req: Request) =>
  req.raw.headers["x-forwarded-proto"] === "https" ||
  (req.raw.socket as { encrypted?: boolean }).encrypted === true;
const GONE = "This link doesn't open anything: it ended, or was taken back.";

export function shareRoutes(
  router: Router,
  ctx: Context,
  userOf: (req: Request) => User,
  /** Who is signed in, if anyone (a link opens without). */
  someone: (req: Request) => User | undefined,
): void {
  const view = viewOf(ctx);
  const cookieKey = () => ctx.vault.derive("share-links");
  /** The cookie a link's password gives, for this link only. */
  const pass = (share: Share, token: string) =>
    createHmac("sha256", cookieKey()).update(`${share.id}\0${token}`).digest("base64url");

  // ---------- the owner's side ----------

  /** Who things can be shared with: the other users of this server. */
  router.get("/api/people", (req) => {
    const user = userOf(req);
    const people = ctx.state.users().filter((u) => u.id !== user.id && !u.disabled);
    return { people: people.map(personOf) };
  });

  /**
   * Shares a file or folder of Files (`path`) or a Photos album (`album`): with the user `to`,
   * or by a new link.
   */
  router.post("/api/shares", async (req) => {
    const user = userOf(req);
    const body = await readJson<{
      libraryId?: number;
      path?: string;
      album?: string;
      role?: string;
      to?: string;
      days?: number;
      password?: string;
    }>(req);
    const role = roleOf(body.role);
    const lib = ctx.access(user, Number(body.libraryId));
    // Sharing lets others in: for those who may change the library, not those who only look.
    if (lib.role === "read")
      throw new HttpError(403, "only those who may change this may share it");
    let kind: Share["kind"];
    let path: string;
    let title: string;
    if (lib.app === "files") {
      kind = "files";
      const { space } = await ctx.space(user, lib.id);
      path = String(body.path ?? "").replace(/^\/+|\/+$/g, "");
      const info = await space.info(path).catch(() => {
        throw new HttpError(404, "no such file or folder");
      });
      if (sealedPath(path)) throw new HttpError(400, "encrypted things can't be shared like this");
      const abs = await space.resolve(path);
      if (await encryptionRule(space.root, info.dir ? abs : join(abs, "..")))
        throw new HttpError(
          400,
          "this folder encrypts what is in it; it can't be shared like this",
        );
      if (role === "write" && !info.dir && !isChangeableDocument(info.name))
        throw new HttpError(400, "this kind of file can't be edited here; share it to look at");
      title = path ? basename(path) : lib.name;
    } else if (lib.app === "photos" && body.album) {
      kind = "album";
      if (role === "write" || body.to !== undefined)
        throw new HttpError(400, "an album is shared by a link to look at");
      const photos = await ctx.photoLibrary(lib);
      const album = photos.summary().albums.find((a) => a.name === body.album);
      if (!album) throw new HttpError(404, "no such album");
      path = album.name;
      title = album.title ?? album.name.split("/").at(-1) ?? album.name;
    } else throw new HttpError(400, "a file or folder of Files, or an album of Photos");
    const days = body.days === undefined ? undefined : Number(body.days);
    if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 3650))
      throw new HttpError(400, "days: a whole number from 1");
    const expiresAt = days ? new Date(Date.now() + days * 86_400_000).toISOString() : undefined;
    if (body.to !== undefined) {
      const to = ctx.state.userByName(String(body.to));
      if (!to || to.disabled) throw new HttpError(404, "no such user");
      if (to.id === user.id) throw new HttpError(400, "that's you");
      // Shared with them already: this takes its place.
      for (const s of ctx.state.shares(user.id))
        if (s.toUserId === to.id && s.libraryId === lib.id && s.path === path)
          ctx.state.deleteShare(user.id, s.id);
      const share = ctx.state.createShare({
        userId: user.id,
        libraryId: lib.id,
        kind,
        path,
        title,
        role,
        toUserId: to.id,
        token: randomBytes(24).toString("base64url"),
        ...(expiresAt ? { expiresAt } : {}),
      });
      return { share: view(share) };
    }
    const password = body.password ? String(body.password) : undefined;
    if (password !== undefined && password.length < 4)
      throw new HttpError(400, "a password of at least 4 characters");
    const token = randomBytes(24).toString("base64url");
    const share = ctx.state.createShare({
      userId: user.id,
      libraryId: lib.id,
      kind,
      path,
      title,
      role,
      token,
      ...(password ? { passwordHash: await hashPassword(password) } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    });
    // From outside, if links are opened at an address of their own; else at this one.
    return { share: view(share), url: `${ctx.publicUrl ?? ""}/s/${token}` };
  });

  router.get("/api/shares", async (req) => {
    const user = userOf(req);
    return { shares: ctx.state.shares(user.id).map(view) };
  });

  /** Changes what a share lets people do. */
  router.patch("/api/shares/:id", async (req) => {
    const user = userOf(req);
    const id = intParam(req.params.id, "share");
    const role = roleOf((await readJson<{ role?: string }>(req)).role);
    const share = ctx.state.shareById(id);
    if (share?.userId !== user.id) throw new HttpError(404, "no such share");
    if (role === "write") {
      if (share.kind === "album") throw new HttpError(400, "an album is shared to look at");
      const { space } = await ctx.space(user, share.libraryId);
      const info = await inFiles(() => space.info(share.path));
      if (!info.dir && !isChangeableDocument(info.name))
        throw new HttpError(400, "this kind of file can't be edited here; share it to look at");
    }
    ctx.state.setShareRole(user.id, id, role);
    return { share: view(ctx.state.shareById(id) as Share) };
  });

  router.delete("/api/shares/:id", async (req) => {
    const user = userOf(req);
    if (!ctx.state.deleteShare(user.id, intParam(req.params.id, "link")))
      throw new HttpError(404, "no such link");
    return { ok: true };
  });

  // ---------- the link (no account) ----------

  /**
   * The link a request opens: there, not run out, its owner still allowed to read what it
   * shows, and its password given (a cookie for this link) if it has one.
   */
  const opened = async (req: Request, checkPassword = true) => {
    const token = req.params.token ?? "";
    const share = /^[A-Za-z0-9_-]{32}$/.test(token) ? ctx.state.shareByToken(token) : undefined;
    if (!share) throw new HttpError(404, GONE);
    const owner = ctx.state.userById(share.userId);
    if (!owner || owner.disabled) throw new HttpError(404, GONE);
    let lib: ReturnType<Context["access"]>;
    try {
      lib = ctx.access(owner, share.libraryId);
    } catch {
      throw new HttpError(404, GONE);
    }
    if (checkPassword && share.passwordHash) {
      const given = Buffer.from(parseCookies(req.raw.headers.cookie)[COOKIE] ?? "");
      const want = Buffer.from(pass(share, token));
      if (given.length !== want.length || !timingSafeEqual(given, want))
        throw new HttpError(401, "this link asks for a password");
    }
    return { share, owner, lib, token };
  };

  /** A path inside a shared folder: relative, no way out of it. */
  const inside = (share: Share, rel: string) => {
    const parts = rel.split("/").filter(Boolean);
    if (parts.some((p) => p.startsWith(".") || /[\\\0]/.test(p) || encryptedNameOf(p)))
      throw new HttpError(404, "no such file");
    return posix.join(share.path, ...parts).replace(/^\.$/, "");
  };

  const noIndex = (req: Request) => req.res.setHeader("x-robots-tag", "noindex, nofollow");

  /** What the link shows: a file, a folder's entries (one level, `path` below it), an album. */
  router.get("/api/public/:token", async (req) => {
    noIndex(req);
    const { share, owner, lib } = await opened(req, false);
    const by = owner.displayName || owner.username;
    // With a password: only the title and who shares it, until it is given.
    if (share.passwordHash) {
      const given = await opened(req).then(
        () => true,
        () => false,
      );
      if (!given) return { title: share.title, by, password: true };
    }
    if (share.kind === "album") {
      const photos = await ctx.photoLibrary(lib);
      const items = photos
        .items({ album: share.path, primaryOnly: true, limit: 5000 })
        .map((i) => ({
          path: i.path,
          kind: i.kind,
          taken: i.taken ?? null,
          width: i.width ?? null,
          height: i.height ?? null,
        }));
      return { title: share.title, by, kind: "album", expiresAt: share.expiresAt, items };
    }
    const { space } = await ctx.space(owner, lib.id);
    const rel = req.query.get("path") ?? "";
    const path = inside(share, rel);
    const info = await space.info(path).catch(() => {
      throw new HttpError(404, "no such file");
    });
    const writable = share.role === "write" && space.writable;
    if (!info.dir)
      return {
        title: share.title,
        by,
        kind: "file",
        writable,
        expiresAt: share.expiresAt,
        file: { name: info.name, size: info.size, modified: info.modified },
      };
    const entries = (await space.list(path))
      .filter((e) => !e.encrypted && !e.name.startsWith("."))
      .map((e) => ({ name: e.name, dir: e.dir, size: e.size, modified: e.modified }));
    return {
      title: share.title,
      by,
      kind: "folder",
      writable,
      expiresAt: share.expiresAt,
      path: rel,
      entries,
    };
  });

  /** The password, given once: a cookie for this link, a day long. */
  router.post("/api/public/:token/unlock", async (req) => {
    const { share, token } = await opened(req, false);
    const body = await readJson<{ password?: string }>(req);
    const key = `${share.id}\0${clientAddressOf(req, ctx.trustProxy)}`;
    guessing(key);
    if (
      !share.passwordHash ||
      !(await verifyPassword(String(body.password ?? ""), share.passwordHash))
    ) {
      wrongGuess(key);
      throw new HttpError(403, "that isn't the password");
    }
    tries.delete(key);
    req.res.setHeader(
      "set-cookie",
      `${COOKIE}=${pass(share, token)}; Path=/api/public/${token}; HttpOnly; SameSite=Strict; Max-Age=86400${secure(req) ? "; Secure" : ""}`,
    );
    return { ok: true };
  });

  /** A file of the link: the shared file, one in the shared folder, or a photo of the album. */
  const fileOf = async (
    req: Request,
  ): Promise<{ abs: string; name: string; key: string; cacheRoot: string; rotation?: number }> => {
    const { share, owner, lib } = await opened(req);
    const rel = req.query.get("path") ?? "";
    if (share.kind === "album") {
      const photos = await ctx.photoLibrary(lib);
      const item = photos.item(rel);
      if (!item?.albums.includes(share.path)) throw new HttpError(404, "no such photo");
      return {
        abs: photos.resolve(item.path),
        name: basename(item.path),
        key: item.sha256,
        cacheRoot: photos.root,
        ...(item.rotation ? { rotation: item.rotation } : {}),
      };
    }
    const { space } = await ctx.space(owner, lib.id);
    const path = inside(share, rel);
    const info = await space.info(path).catch(() => undefined);
    if (!info || info.dir) throw new HttpError(404, "no such file");
    const abs = await space.file(path);
    const st = await stat(abs);
    const { createHash } = await import("node:crypto");
    return {
      abs,
      name: info.name,
      key: createHash("sha256").update(`${abs}\0${st.size}\0${st.mtimeMs}`).digest("hex"),
      cacheRoot: join(ctx.dataDir, ".cache", "files"),
    };
  };

  router.get("/api/public/:token/file", async (req) => {
    noIndex(req);
    const f = await fileOf(req);
    const share = ctx.state.shareByToken(req.params.token ?? "");
    if (share && req.query.get("download") === "1") ctx.state.noteShareView(share.id);
    await sendFile(req, f.abs, {
      cache: "private, max-age=3600",
      untrusted: true,
      ...(req.query.get("download") === "1" ? { download: f.name } : {}),
    });
  });

  router.get("/api/public/:token/thumb", async (req) => {
    noIndex(req);
    const f = await fileOf(req);
    const thumb = await thumbnail(
      f.cacheRoot,
      f.abs,
      f.key,
      req.query.get("size") === "l" ? "l" : "s",
      f.rotation,
    );
    if (!thumb) throw new HttpError(404, "no preview for this file");
    await sendFile(req, thumb, { cache: "private, max-age=86400", type: "image/webp" });
  });

  // ---------- changing things through a link that allows it ----------

  /** The place of a link that lets people change things, and where in it `rel` is. */
  const writing = async (req: Request, rel: string) => {
    const { share, owner, lib } = await opened(req);
    if (share.kind !== "files" || share.role !== "write")
      throw new HttpError(403, "this link is only to look at");
    const place = await ctx.space(owner, lib.id);
    if (!place.space.writable) throw new HttpError(403, "this link is only to look at");
    return { ...place, share, path: inside(share, rel) };
  };
  /** The same, to add, rename and delete in: a shared folder, what is in it. */
  const folderWriting = async (req: Request, rel: string) => {
    const at = await writing(req, rel);
    const top = await inFiles(() => at.space.info(at.share.path));
    if (!top.dir) throw new HttpError(403, "only this file is shared");
    return at;
  };
  const mustBePlain = async (space: FileSpace, folder: string) => {
    if (await encryptionRule(space.root, await inFiles(() => space.resolve(folder))))
      throw new HttpError(409, "this folder encrypts what comes in; only its owner can add");
  };

  /** Adds a file (the request's body) as `path`; a taken name gets " (2)". */
  router.put("/api/public/:token/file", async (req) => {
    const rel = req.query.get("path") ?? "";
    const { space, path, owner, changed } = await folderWriting(req, rel);
    if (!rel) throw new HttpError(400, "the file has no name");
    await mustBePlain(space, posix.dirname(path));
    const size = Number(req.raw.headers["content-length"]) || 0;
    if (owner) await ctx.checkQuota(owner, size);
    const left = owner ? await ctx.quotaLeft(owner) : null;
    const ext = extname(path);
    const stem = path.slice(0, path.length - ext.length);
    let free = path;
    for (let n = 2; await space.info(free).catch(() => undefined); n++)
      free = `${stem} (${n})${ext}`;
    await inFiles(() => space.write(free, req.raw, left === null ? {} : { limit: left }));
    changed();
    return { name: basename(free) };
  });

  router.post("/api/public/:token/folder", async (req) => {
    const body = await readJson<{ path?: string; name?: string }>(req);
    const { space, path, changed } = await folderWriting(req, String(body.path ?? ""));
    await mustBePlain(space, path);
    await inFiles(() => space.mkdir(path, String(body.name ?? "")));
    changed();
    return { ok: true };
  });

  router.post("/api/public/:token/rename", async (req) => {
    const body = await readJson<{ path?: string; name?: string }>(req);
    const rel = String(body.path ?? "");
    const { space, path, changed, share } = await folderWriting(req, rel);
    if (path === share.path) throw new HttpError(403, "what is shared itself keeps its name");
    const to = await inFiles(() => space.move(path, undefined, String(body.name ?? "")));
    ctx.state.moveShares(share.libraryId, path, to);
    changed();
    return { ok: true };
  });

  /** Deletes to the bin of the place it is in, where its owner finds it. */
  router.delete("/api/public/:token/item", async (req) => {
    const { space, path, changed, share } = await folderWriting(req, req.query.get("path") ?? "");
    if (path === share.path) throw new HttpError(403, "what is shared itself can't be deleted");
    await inFiles(() => new FileBin(space).trash(path, "(link)"));
    changed();
    return { ok: true };
  });

  /** A document as a page; with `edit=1` to write in, with whoever else does. */
  router.get("/api/public/:token/doc", async (req) => {
    noIndex(req);
    const f = await fileOf(req);
    if (!isDocument(f.name)) throw new HttpError(415, "not a document");
    const say = (type: string, message: string) =>
      sendPage(req, notice({ type, message }, `Sorry: ${message}.`));
    try {
      if (req.query.get("edit") === "1") {
        const { space, path, changed, share } = await writing(req, req.query.get("path") ?? "");
        const user = someone(req);
        const page = await ctx.live.join(
          { space, path, name: f.name, changed },
          {
            ...(user ? { name: user.displayName || user.username } : {}),
            allowed: () =>
              writing(req, req.query.get("path") ?? "").then(
                (now) => now.share.id === share.id,
                () => false,
              ),
          },
        );
        sendPage(req, page);
        return;
      }
      if ((await stat(f.abs)).size > 200 * 1024 * 1024)
        return say("error", "this file is too big to show here");
      await ctx.live.flush(f.abs);
      const r = await ctx.documents.render(
        new Uint8Array(await readFile(f.abs)),
        f.name,
        undefined,
        {
          paged: req.query.get("paged") === "1",
        },
      );
      if (r.kind === "locked") say("error", "this document is locked with a password");
      else sendPage(req, r.html);
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      say(req.query.get("edit") === "1" ? "edit-refused" : "error", error.message);
    }
  });

  /** Marks made in a pdf, through a link to change it: written into the file. */
  router.post("/api/public/:token/doc/save", async (req) => {
    noIndex(req);
    const body = await readJson<{ path?: string; annotations?: string }>(req, 32 * 1024 * 1024);
    const { space, path, changed, owner } = await writing(req, String(body.path ?? ""));
    const annotations = String(body.annotations ?? "");
    if (!annotations) throw new HttpError(400, "no marks");
    const abs = await inFiles(() => space.file(path));
    if (!/\.pdf$/i.test(abs)) throw new HttpError(415, "only a pdf takes marks");
    if ((await stat(abs)).size > 200 * 1024 * 1024)
      throw new HttpError(413, "this file is too big to change here");
    try {
      const bytes = new Uint8Array(await readFile(abs));
      const saved = await ctx.documents.annotate(bytes, basename(abs), annotations);
      // What it grows by counts towards its owner's quota.
      if (owner && saved.length > bytes.length)
        await ctx.checkQuota(owner, saved.length - bytes.length);
      await inFiles(() =>
        space.write(path, Readable.from([Buffer.from(saved)]), { overwrite: true }),
      );
      changed();
      return { ok: true, size: saved.length };
    } catch (error) {
      if (error instanceof DocumentError) throw new HttpError(400, error.message);
      throw error;
    }
  });

  /** Everything the link shows, as one zip. */
  router.get("/api/public/:token/zip", async (req) => {
    noIndex(req);
    const { share, owner, lib } = await opened(req);
    ctx.state.noteShareView(share.id);
    const unique = uniqueNames();
    if (share.kind === "album") {
      const photos = await ctx.photoLibrary(lib);
      const items = photos.items({ album: share.path, limit: 100_000 });
      await sendZip(req, zipName(share.title), async function* () {
        for (const i of items)
          yield {
            name: unique(basename(i.path)),
            ...(i.taken ? { modified: new Date(i.taken) } : {}),
            file: photos.resolve(i.path),
          } satisfies ZipEntry;
      });
      return;
    }
    const { space } = await ctx.space(owner, lib.id);
    const top = await space.info(share.path).catch(() => {
      throw new HttpError(404, GONE);
    });
    async function* walk(path: string, prefix: string): AsyncGenerator<ZipEntry> {
      for (const e of await space.list(path)) {
        if (e.encrypted || e.name.startsWith(".")) continue;
        const sub = path ? `${path}/${e.name}` : e.name;
        if (e.dir) yield* walk(sub, `${prefix}${e.name}/`);
        else
          yield {
            name: unique(`${prefix}${e.name}`),
            modified: new Date(e.modified),
            file: await space.file(sub),
          };
      }
    }
    await sendZip(req, zipName(share.title), async function* () {
      if (top.dir) yield* walk(share.path, "");
      else if (!top.encrypted)
        yield {
          name: top.name,
          modified: new Date(top.modified),
          file: await space.file(share.path),
        };
    });
  });
}
