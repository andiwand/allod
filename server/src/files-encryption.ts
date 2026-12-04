// Encryption in Files: which folders encrypt what comes in (rules), the recipients of a place,
// its entry keys for the browser, and renaming encrypted items (the browser seals the new name).
// The server never sees a name or content of what the browser encrypts. See spec/encryption.md.

import { createReadStream } from "node:fs";
import { rm, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { type FileSpace, FileSpaceError, nameLine } from "@allod/files-server";
import { isId, KEYS_DIR, type NameLine, RECIPIENTS_FILE, RULE_FILE } from "@allod/seal";
import {
  addRecipient,
  encryptedNameOf,
  encryptionRule,
  readEntryKey,
  readNames,
  readRecipients,
  writeEntryKey,
} from "@allod/seal/node";
import type { Context, PlaceKind } from "./context.ts";
import { contentType, HttpError, intParam, type Request, type Router, readJson } from "./http.ts";
import type { User } from "./state.ts";

export interface FolderEncryption {
  /** The folder (a path in the place) whose rule encrypts what comes in here; null if none. */
  rule: string | null;
  /** Who it is encrypted for: the place's recipients (public keys). */
  recipients: string[];
  /** Encryption can be used here (a Files place; Photos encrypts on its own). */
  available: boolean;
}

const looksLikeAge = (bytes: Uint8Array) =>
  new TextDecoder().decode(bytes.subarray(0, 22)) === "age-encryption.org/v1\n";

const toPosix = (path: string) => (sep === "/" ? path : path.split(sep).join("/"));

/** What encrypts what comes into the folder `abs` of a place. */
export async function folderEncryption(
  space: FileSpace,
  kind: PlaceKind,
  abs: string,
): Promise<FolderEncryption> {
  if (kind !== "files") return { rule: null, recipients: [], available: false };
  const rule = await encryptionRule(space.root, abs);
  return {
    rule: rule === undefined ? null : toPosix(relative(space.root, rule)),
    recipients: (await readRecipients(space.root)).map((r) => r.recipient),
    available: true,
  };
}

/**
 * The names lines of the encrypted folders along `path` (null for a plain one), so the browser
 * can show their names in the breadcrumbs.
 */
export async function crumbsOf(space: FileSpace, path: string): Promise<(NameLine | null)[]> {
  const parts = path.split("/").filter((p) => p && p !== ".");
  const out: (NameLine | null)[] = [];
  let dir = space.root;
  for (const part of parts) {
    const form = encryptedNameOf(part);
    const line = form?.dir ? (await readNames(dir)).get(form.id) : undefined;
    out.push(line?.dir ? line : null);
    dir = join(dir, part);
  }
  return out;
}

/**
 * Puts a plain file from elsewhere on the server (an upload of a client that doesn't encrypt)
 * into a folder that encrypts: written encrypted for the place's recipients, its name sealed.
 * Folders on the way keep their names (as WebDAV makes them); see spec/encryption.md.
 */
export async function sealArrival(
  ctx: Context,
  space: FileSpace,
  into: string,
  rel: string,
  source: string,
): Promise<string> {
  const parts = rel.split("/").filter(Boolean);
  const name = parts.pop();
  if (!name) throw new FileSpaceError("the file has no name");
  let at = into;
  for (const folder of parts) {
    await space.mkdir(at, folder).catch((error: FileSpaceError) => {
      if (error.status !== 409) throw error;
    });
    at = at ? `${at}/${folder}` : folder;
  }
  const dir = await space.resolve(at);
  const info = await stat(source);
  const sealed = await ctx.sealerFor(space.root).seal(dir, {
    name,
    type: contentType(name).split(";")[0] ?? "",
    modified: info.mtime,
    content: createReadStream(source),
  });
  await rm(source, { force: true });
  await space.adopt(sealed.path);
  return toPosix(relative(space.root, sealed.path));
}

/**
 * The place's recipients, made if there are none: someone's own folder is encrypted for its
 * owner, another place for whoever begins. Needs the user's own keys first.
 */
export async function ensureRecipients(
  ctx: Context,
  user: User,
  space: Pick<FileSpace, "root" | "adopt">,
  owner: User | undefined,
): Promise<string[]> {
  // Someone who may add to a place that encrypts can encrypt for it without keys of their own.
  const there = await readRecipients(space.root);
  if (there.length) return there.map((r) => r.recipient);
  const mine = await ctx.keys.recipientOf(user);
  if (!mine) throw new HttpError(409, "set up encryption first (your name → Encryption)");
  if (owner && owner.id !== user.id) {
    const theirs = await ctx.keys.recipientOf(owner);
    if (!theirs) throw new HttpError(409, `${owner.username} hasn't set up encryption yet`);
    await addRecipient(space.root, { recipient: theirs, comment: owner.username });
  } else await addRecipient(space.root, { recipient: mine, comment: user.username });
  await space.adopt(join(space.root, KEYS_DIR));
  await space.adopt(join(space.root, KEYS_DIR, RECIPIENTS_FILE));
  return (await readRecipients(space.root)).map((r) => r.recipient);
}

export function filesEncryptionRoutes(
  router: Router,
  ctx: Context,
  userOf: (req: Request) => User,
): void {
  const place = async (req: Request) => ctx.space(userOf(req), intParam(req.params.id, "library"));
  const files = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof FileSpaceError) throw new HttpError(error.status, error.message);
      throw error;
    }
  };

  /** An entry key of the place (an age file, for its recipients). */
  router.get("/api/files/:id/key/:k", async (req) => {
    const { space } = await place(req);
    const k = req.params.k ?? "";
    if (!isId(k)) throw new HttpError(404, "no such key");
    const file = await readEntryKey(space.root, k).catch(() => {
      throw new HttpError(404, "no such key");
    });
    req.res.writeHead(200, {
      "content-type": "application/octet-stream",
      "cache-control": "private, max-age=31536000, immutable",
      "content-length": file.length,
    });
    req.res.end(file);
  });

  /** Who to encrypt for in this place (made, if there is nobody yet: see ensureRecipients). */
  router.post("/api/files/:id/recipients", async (req) => {
    const { space, kind, owner } = await place(req);
    if (kind !== "files") throw new HttpError(400, "Photos encrypts its photos on its own");
    if (!space.writable) throw new HttpError(403, "you can only look at this folder");
    return { recipients: await ensureRecipients(ctx, userOf(req), space, owner) };
  });

  /** An entry key the browser made (an age file for the place's recipients). */
  router.post("/api/files/:id/key", async (req) => {
    const { space, kind } = await place(req);
    if (kind !== "files" || !space.writable) throw new HttpError(403, "not here");
    const body = await readJson<{ k?: string; file?: string }>(req);
    const k = String(body.k ?? "");
    const file = Buffer.from(String(body.file ?? ""), "base64");
    if (!isId(k) || file.length < 40 || file.length > 16_384 || !looksLikeAge(file))
      throw new HttpError(400, "not an entry key");
    if (
      await readEntryKey(space.root, k).then(
        () => true,
        () => false,
      )
    )
      throw new HttpError(409, "that key is there already");
    await writeEntryKey(space.root, { k, file: new Uint8Array(file) });
    await space.adopt(join(space.root, KEYS_DIR, `${k}.age`));
    return { ok: true };
  });

  /** New names for encrypted items of a folder (sealed in the browser). */
  router.post("/api/files/:id/names", async (req) => {
    const { space, changed, kind } = await place(req);
    if (kind === "shared") throw new HttpError(403, "not here");
    const body = await readJson<{ path?: string; lines?: unknown[] }>(req);
    const lines = await files(async () => (body.lines ?? []).map((l) => nameLine(l)));
    if (!lines.length || lines.length > 1000) throw new HttpError(400, "lines: 1 to 1000");
    await files(() => space.rename(String(body.path ?? ""), lines));
    changed();
    return { ok: true };
  });

  /** Turns the rule of a folder on or off: whether what comes into it is encrypted. */
  router.post("/api/files/:id/encryption", async (req) => {
    const user = userOf(req);
    const { space, kind, owner } = await place(req);
    const body = await readJson<{ path?: string; on?: boolean }>(req);
    if (kind !== "files") throw new HttpError(400, "Photos encrypts its photos on its own");
    if (!space.writable) throw new HttpError(403, "you can only look at this folder");
    const abs = await files(() => space.resolve(String(body.path ?? "")));
    const marker = join(abs, RULE_FILE);
    if (body.on) {
      await ensureRecipients(ctx, user, space, owner);
      await writeFile(
        marker,
        "# Allod encrypts what comes into this folder and the folders in it.\n# See spec/encryption.md.\n",
      );
      await space.adopt(marker);
    } else await rm(marker, { force: true });
    return { encryption: await folderEncryption(space, kind, abs) };
  });
}
