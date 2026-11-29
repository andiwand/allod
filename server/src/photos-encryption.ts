// Encryption in Photos: whether a library encrypts what comes in, its encrypted photos (stored
// as the browser or the arrival sealed them; the server can't open them), the browser's index of
// them, and the names of encrypted albums. See "Photos" in spec/encryption.md.

import { mkdir } from "node:fs/promises";
import { nameLine } from "@allod/files-server";
import {
  type EncryptedPart,
  encryptsEverything,
  type PhotoLibrary,
  SURE,
  saveConfig,
} from "@allod/photos-server";
import { encryptBytes, isId } from "@allod/seal";
import { appendName, readEntryKey, readNames, writeAtomic, writeEntryKey } from "@allod/seal/node";
import type { Context } from "./context.ts";
import { decryptToMemory, sendDecrypted, serverKey } from "./decrypt.ts";
import { ensureRecipients } from "./files-encryption.ts";
import { HttpError, intParam, type Request, type Router, readJson, sendFile } from "./http.ts";
import type { User } from "./state.ts";

const looksLikeAge = (bytes: Uint8Array) =>
  new TextDecoder().decode(bytes.subarray(0, 22)) === "age-encryption.org/v1\n";
const fromB64 = (value: unknown): Uint8Array | undefined =>
  typeof value === "string" && value ? new Uint8Array(Buffer.from(value, "base64")) : undefined;

/** Libraries whose encrypted photos are being looked at now (one run each). */
const looking = new Set<string>();

/**
 * Looks at encrypted photos with the model while the session's key is on the server: each one's
 * large thumbnail is decrypted in memory, looked at, and its tags and search vector written into
 * its encrypted details. Stops when the session's key is forgotten (lock, sign-out, 30 minutes).
 */
async function lookAtEncrypted(
  ctx: Context,
  library: PhotoLibrary,
  key: () => string | undefined,
): Promise<number> {
  if (looking.has(library.root)) return 0;
  looking.add(library.root);
  let looked = 0;
  try {
    const recipients = await library.encrypted.recipients();
    for (const { id } of await library.encrypted.list()) {
      const identity = key();
      if (!identity) break;
      try {
        const details = JSON.parse(
          new TextDecoder().decode(
            await decryptToMemory(library.encrypted.path(id, "json"), identity, 4 << 20),
          ),
        ) as {
          kind?: string;
          look?: { model: string };
          record?: { tags?: string[]; tagScores?: Record<string, number>; tagsRejected?: string[] };
        };
        if (!details.record || details.kind === "video" || details.look?.model === ctx.vision.model)
          continue;
        const thumb = await decryptToMemory(
          library.encrypted.path(id, "l"),
          identity,
          32 << 20,
        ).catch(() => decryptToMemory(library.encrypted.path(id, "s"), identity, 32 << 20));
        const { scores, vector } = await ctx.vision.look(thumb);
        const rejected = new Set(details.record.tagsRejected ?? []);
        const sure = Object.entries(scores)
          .filter(([tag, score]) => score >= SURE && !rejected.has(tag))
          .map(([tag]) => tag);
        details.record.tagScores = scores;
        details.record.tags = [...new Set([...(details.record.tags ?? []), ...sure])];
        // As plain photos keep theirs: int8, 127 for 1.
        const q = new Int8Array(vector.length);
        for (let i = 0; i < vector.length; i++)
          q[i] = Math.max(-127, Math.min(127, Math.round((vector[i] as number) * 127)));
        details.look = {
          model: ctx.vision.model,
          vector: Buffer.from(q.buffer).toString("base64"),
        } as never;
        await library.encrypted.putDetails(
          id,
          await encryptBytes(recipients, JSON.stringify(details)),
        );
        looked++;
      } catch {
        // A photo that can't be looked at (damaged, no thumbnail) is left as it is.
      }
    }
  } finally {
    looking.delete(library.root);
  }
  return looked;
}

export function photosEncryptionRoutes(
  router: Router,
  ctx: Context,
  userOf: (req: Request) => User,
  sessionOf: (req: Request) => string | undefined,
): void {
  const open = async (req: Request, write = false) => {
    const user = userOf(req);
    const lib = ctx.access(user, intParam(req.params.id, "library"), write);
    if (lib.app !== "photos") throw new HttpError(404, "no such Photos library");
    const library = await ctx.photoLibrary(lib);
    const owner = lib.ownerId === null ? undefined : ctx.state.userById(lib.ownerId);
    return { user, lib, library, owner };
  };
  /** The library's root as a place for recipients (what Allod writes is the user's, as root). */
  const placeOf = (library: PhotoLibrary) => ({
    root: library.root,
    adopt: async () => {},
  });
  const part = (req: Request): EncryptedPart => {
    const p = req.params.part ?? "";
    if (p === "file" || p === "json" || p === "s" || p === "l") return p;
    throw new HttpError(404, "no such part");
  };
  const photoId = (req: Request) => {
    const id = req.params.photo ?? "";
    if (!isId(id)) throw new HttpError(404, "no such photo");
    return id;
  };

  /** Whether the library encrypts what comes in, for whom, and how many are encrypted. */
  router.get("/api/photos/:id/encryption", async (req) => {
    const { library, lib } = await open(req);
    return {
      everything: encryptsEverything(library.config.raw),
      recipients: await library.encrypted.recipients(),
      count: await library.encrypted.count(),
      writable: lib.role !== "read",
    };
  });

  /** Turns "encrypt what comes in" on or off for the whole library. */
  router.post("/api/photos/:id/encryption", async (req) => {
    const { user, library, owner } = await open(req, true);
    const body = await readJson<{ everything?: boolean }>(req);
    if (body.everything) await ensureRecipients(ctx, user, placeOf(library), owner);
    const raw = library.config.raw;
    const section =
      typeof raw.encryption === "object" && raw.encryption !== null
        ? (raw.encryption as Record<string, unknown>)
        : {};
    section.everything = body.everything === true;
    raw.encryption = section;
    await saveConfig(library.root, library.config);
    return {
      everything: encryptsEverything(raw),
      recipients: await library.encrypted.recipients(),
    };
  });

  /** Who to encrypt for (made if there is nobody yet: the library's owner, or whoever begins). */
  router.post("/api/photos/:id/recipients", async (req) => {
    const { user, library, owner } = await open(req, true);
    return { recipients: await ensureRecipients(ctx, user, placeOf(library), owner) };
  });

  /**
   * Encrypts photos that are in the library plain (chosen ones, an album, or all), as a job on
   * the server: it has them plain already. An album becomes an encrypted album: its name sealed
   * in the browser (`albumLine`), its photos in it by the album's id, its folder gone.
   */
  router.post("/api/photos/:id/encrypt", async (req) => {
    const { user, lib, library, owner } = await open(req, true);
    const body = await readJson<{
      paths?: unknown[];
      all?: boolean;
      album?: string;
      albumLine?: unknown;
    }>(req, 4 * 1024 * 1024);
    await ensureRecipients(ctx, user, placeOf(library), owner);
    const options: Record<string, unknown> = { by: user.username };
    if (Array.isArray(body.paths)) {
      const paths = body.paths.map(String).filter((p) => library.item(p));
      if (!paths.length) throw new HttpError(400, "no such photos");
      options.paths = paths;
    } else if (typeof body.album === "string" && body.album) {
      options.album = body.album;
      if (body.albumLine !== undefined) {
        let line: ReturnType<typeof nameLine>;
        try {
          line = nameLine(body.albumLine, true);
        } catch {
          throw new HttpError(400, "not an encrypted name");
        }
        await mkdir(library.encrypted.dir, { recursive: true });
        await appendName(library.encrypted.dir, line);
        options.albumId = line.id;
      }
    } else if (body.all !== true) throw new HttpError(400, "which photos?");
    const { options: _hidden, ...job } = ctx.queueJobWith(
      "encrypt-photos",
      user.id,
      lib.id,
      options,
    );
    return { job };
  });

  /**
   * Looks at encrypted photos (tags, search by text) while the server holds the session's key;
   * in the background. Answers at once.
   */
  router.post("/api/photos/:id/encrypted-look", async (req) => {
    const { user, library } = await open(req, true);
    const session = sessionOf(req);
    serverKey(ctx, user, session);
    const running = looking.has(library.root);
    if (!running)
      void lookAtEncrypted(ctx, library, () => ctx.keys.sessionIdentity(user, session)).catch(
        () => {},
      );
    return { started: !running };
  });

  /** The encrypted photos there are, and when the browser's index of them last changed. */
  router.get("/api/photos/:id/encrypted", async (req) => {
    const { library } = await open(req);
    const index = await library.encrypted.readIndex();
    return { items: await library.encrypted.list(), hasIndex: !!index };
  });

  /** A part of an encrypted photo, as it is stored (encrypted): the file, details, thumbnails. */
  router.get("/api/photos/:id/encrypted/:photo/:part", async (req) => {
    const { library, user } = await open(req);
    const path = library.encrypted.path(photoId(req), part(req));
    if (req.query.get("decrypt") === "1") {
      // Decrypting on the server (the session chose it): on the fly, never on disk.
      const identity = serverKey(ctx, user, sessionOf(req));
      let name = "thumbnail.webp";
      let type = "image/webp";
      if (part(req) === "file" || part(req) === "json") {
        const details = JSON.parse(
          new TextDecoder().decode(
            await decryptToMemory(library.encrypted.path(photoId(req), "json"), identity, 4 << 20),
          ),
        ) as { name?: string; type?: string };
        name = part(req) === "json" ? "details.json" : (details.name ?? "photo");
        type = part(req) === "json" ? "application/json" : (details.type ?? "");
      }
      await sendDecrypted(req, path, identity, {
        name,
        type,
        download: req.query.get("download") === "1",
      });
      return;
    }
    await sendFile(req, path, {
      cache: part(req) === "file" ? "private, no-cache" : "private, max-age=60",
      type: "application/octet-stream",
    }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new HttpError(404, "no such photo");
      throw error;
    });
  });

  /**
   * A photo encrypted in the browser: the encrypted file as a finished upload, its encrypted
   * details and thumbnails. With `replaces`, the plain photo it was made from goes (for good,
   * without its name in deleted.jsonl, so an import doesn't bring it back).
   */
  router.post("/api/photos/:id/encrypted", async (req) => {
    const { user, library } = await open(req, true);
    const body = await readJson<{
      id?: string;
      upload?: string;
      json?: string;
      s?: string;
      l?: string;
      replaces?: string;
    }>(req, 32 * 1024 * 1024);
    const id = String(body.id ?? "");
    if (!isId(id)) throw new HttpError(400, "not an id");
    const upload = ctx.state.upload(String(body.upload ?? ""));
    if (!upload || upload.userId !== user.id) throw new HttpError(404, "no such upload");
    if (upload.received < upload.size) throw new HttpError(409, "it is still uploading");
    const json = fromB64(body.json);
    if (!json) throw new HttpError(400, "the details, please");
    const s = fromB64(body.s);
    const l = fromB64(body.l);
    if (body.replaces !== undefined && !library.item(String(body.replaces)))
      throw new HttpError(404, "no such photo to replace");
    try {
      await library.encrypted.put(id, upload.path, {
        json,
        ...(s ? { s } : {}),
        ...(l ? { l } : {}),
      });
    } catch (error) {
      throw new HttpError(400, (error as Error).message);
    }
    await ctx.deleteUpload(upload.id);
    let replaced: string[] = [];
    let kept = false;
    if (body.replaces !== undefined) {
      const path = String(body.replaces);
      // In a folder read in place that Allod may not change, the plain file stays.
      kept = !library.writable(path, await library.record(path).catch(() => undefined));
      replaced = await library.delete(path, { by: user.username, encrypted: true });
    }
    ctx.usage.invalidate();
    return { id, replaced, kept };
  });

  /** New details of an encrypted photo (sealed in the browser). */
  router.put("/api/photos/:id/encrypted/:photo/json", async (req) => {
    const { library } = await open(req, true);
    const body = await readJson<{ json?: string }>(req, 4 * 1024 * 1024);
    const json = fromB64(body.json);
    if (!json || !looksLikeAge(json)) throw new HttpError(400, "not an encrypted file");
    await library.encrypted.putDetails(photoId(req), json).catch((e: Error) => {
      throw new HttpError(404, e.message);
    });
    return { ok: true };
  });

  /** Thumbnails the browser made (for a photo that came in without them). */
  router.put("/api/photos/:id/encrypted/:photo/thumbs", async (req) => {
    const { library } = await open(req, true);
    const body = await readJson<{ s?: string; l?: string }>(req, 16 * 1024 * 1024);
    const id = photoId(req);
    for (const size of ["s", "l"] as const) {
      const bytes = fromB64(body[size]);
      if (!bytes) continue;
      if (!looksLikeAge(bytes)) throw new HttpError(400, "not an encrypted file");
      await writeAtomic(library.encrypted.path(id, size), bytes);
    }
    return { ok: true };
  });

  router.delete("/api/photos/:id/encrypted/:photo", async (req) => {
    const { library } = await open(req, true);
    await library.encrypted.remove(photoId(req));
    ctx.usage.invalidate();
    return { ok: true };
  });

  /** The browser's index of the encrypted photos (encrypted; a cache). */
  router.get("/api/photos/:id/encrypted-index", async (req) => {
    const { library } = await open(req);
    const bytes = await library.encrypted.readIndex();
    if (!bytes) throw new HttpError(404, "no index yet");
    req.res.writeHead(200, {
      "content-type": "application/octet-stream",
      "cache-control": "private, no-store",
      "content-length": bytes.length,
    });
    req.res.end(bytes);
  });

  router.put("/api/photos/:id/encrypted-index", async (req) => {
    const { library } = await open(req, true);
    const body = await readJson<{ index?: string }>(req, 256 * 1024 * 1024);
    const bytes = fromB64(body.index);
    if (!bytes || !looksLikeAge(bytes)) throw new HttpError(400, "not an encrypted file");
    await library.encrypted.writeIndex(bytes);
    return { ok: true };
  });

  // ---------- encrypted albums: their names, sealed with entry keys ----------

  router.get("/api/photos/:id/encrypted-albums", async (req) => {
    const { library } = await open(req);
    return { lines: [...(await readNames(library.encrypted.dir)).values()] };
  });

  router.post("/api/photos/:id/encrypted-albums", async (req) => {
    const { library } = await open(req, true);
    const body = await readJson<{ line?: unknown }>(req);
    let line: ReturnType<typeof nameLine>;
    try {
      line = nameLine(body.line, true);
    } catch {
      throw new HttpError(400, "not an encrypted name");
    }
    await mkdir(library.encrypted.dir, { recursive: true });
    await appendName(library.encrypted.dir, line);
    return { ok: true };
  });

  router.get("/api/photos/:id/key/:k", async (req) => {
    const { library } = await open(req);
    const k = req.params.k ?? "";
    if (!isId(k)) throw new HttpError(404, "no such key");
    const file = await readEntryKey(library.root, k).catch(() => {
      throw new HttpError(404, "no such key");
    });
    req.res.writeHead(200, {
      "content-type": "application/octet-stream",
      "cache-control": "private, max-age=31536000, immutable",
      "content-length": file.length,
    });
    req.res.end(file);
  });

  router.post("/api/photos/:id/key", async (req) => {
    const { library } = await open(req, true);
    const body = await readJson<{ k?: string; file?: string }>(req);
    const k = String(body.k ?? "");
    const file = fromB64(body.file);
    if (!isId(k) || !file || file.length > 16_384 || !looksLikeAge(file))
      throw new HttpError(400, "not an entry key");
    await writeEntryKey(library.root, { k, file });
    return { ok: true };
  });
}
