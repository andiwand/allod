// Share links: a file or folder of Files, or an album of Photos, for anyone with the link, to
// look at and download; never to change. A link can end on a day and ask for a password; its
// owner can take it back. Encrypted things aren't shared this way (the server can't read them).
// The link's token is kept only as a hash. See spec/sharing.md.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { encryptionRule } from "@allod/seal/node";
import { clientAddressOf } from "./api.ts";
import type { Context } from "./context.ts";
import {
  HttpError,
  intParam,
  parseCookies,
  type Request,
  type Router,
  readJson,
  sendFile,
} from "./http.ts";
import { hashPassword, type Share, type User, verifyPassword } from "./state.ts";
import { thumbnail } from "./thumbs.ts";
import { sendZip, uniqueNames, type ZipEntry, zipName } from "./zip.ts";

/** What the owner sees of a link (never its token, which is only in the address given once). */
const view = (s: Share) => ({
  id: s.id,
  libraryId: s.libraryId,
  kind: s.kind,
  path: s.path,
  title: s.title,
  hasPassword: s.hasPassword,
  createdAt: s.createdAt,
  expiresAt: s.expiresAt,
  views: s.views,
});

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

export function shareRoutes(router: Router, ctx: Context, userOf: (req: Request) => User): void {
  const cookieKey = () => ctx.vault.derive("share-links");
  /** The cookie a link's password gives, for this link only. */
  const pass = (share: Share, token: string) =>
    createHmac("sha256", cookieKey()).update(`${share.id}\0${token}`).digest("base64url");

  // ---------- the owner's side ----------

  /** A new link to a file or folder of Files (`path`), or a Photos album (`album`). */
  router.post("/api/shares", async (req) => {
    const user = userOf(req);
    const body = await readJson<{
      libraryId?: number;
      path?: string;
      album?: string;
      days?: number;
      password?: string;
    }>(req);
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
      if (info.encrypted) throw new HttpError(400, "encrypted things can't be shared by link");
      if (info.dir && (await encryptionRule(space.root, await space.resolve(path))))
        throw new HttpError(400, "this folder encrypts what is in it; it can't be shared by link");
      title = path ? basename(path) : lib.name;
    } else if (lib.app === "photos" && body.album) {
      kind = "album";
      const photos = await ctx.photoLibrary(lib);
      const album = photos.summary().albums.find((a) => a.name === body.album);
      if (!album) throw new HttpError(404, "no such album");
      path = album.name;
      title = album.title ?? album.name.split("/").at(-1) ?? album.name;
    } else throw new HttpError(400, "a file or folder of Files, or an album of Photos");
    const days = body.days === undefined ? undefined : Number(body.days);
    if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 3650))
      throw new HttpError(400, "days: a whole number from 1");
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
      token,
      ...(password ? { passwordHash: await hashPassword(password) } : {}),
      ...(days ? { expiresAt: new Date(Date.now() + days * 86_400_000).toISOString() } : {}),
    });
    return { share: view(share), url: `/s/${token}` };
  });

  router.get("/api/shares", async (req) => {
    const user = userOf(req);
    return { shares: ctx.state.shares(user.id).map(view) };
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
    if (parts.some((p) => p === "." || p === ".." || p.startsWith(".") || /[\\\0]/.test(p)))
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
    if (info.encrypted) throw new HttpError(404, "no such file");
    if (!info.dir)
      return {
        title: share.title,
        by,
        kind: "file",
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
    if (!info || info.dir || info.encrypted) throw new HttpError(404, "no such file");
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
