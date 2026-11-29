// Notes on the web: the notes and notebooks of a library, one note, saving (checked against what
// was read; a change made meanwhile is merged), who else has a note open, moving, attachments,
// and deleting into the library's bin. See spec/notes.md.

import { BIN_DAYS, FileBin, FileSpace, FileSpaceError } from "@allod/files-server";
import { NotesError } from "@allod/notes-server";
import type { Context } from "./context.ts";
import { HttpError, intParam, type Request, type Router, readJson, sendFile } from "./http.ts";
import type { User } from "./state.ts";

export function notesRoutes(router: Router, ctx: Context, userOf: (req: Request) => User): void {
  const open = (req: Request, write = false) => {
    const lib = ctx.access(userOf(req), intParam(req.params.id, "library"), write);
    if (lib.app !== "notes") throw new HttpError(404, "no such Notes library");
    return { lib, notes: ctx.notesLibrary(lib) };
  };
  const wrap = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof NotesError || error instanceof FileSpaceError)
        throw new HttpError(error.status, error.message);
      throw error;
    }
  };
  const pathOf = (req: Request) => req.query.get("path") ?? "";
  /** Who has which note open: by library and note id, each user's name and when last seen. */
  const watching = new Map<string, Map<number, { name: string; at: number }>>();
  const SEEN_MS = 15_000;
  const bin = (root: string) => new FileBin(new FileSpace(root, { writable: true }));

  /** Every note (without its text), the notebooks, and the labels with how many use each. */
  router.get("/api/notes/:id", async (req) => {
    const { notes, lib } = open(req);
    const list = await notes.list();
    const labels = new Map<string, number>();
    for (const n of list) for (const l of n.labels ?? []) labels.set(l, (labels.get(l) ?? 0) + 1);
    return {
      notes: list,
      folders: await notes.folders(),
      labels: [...labels]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      writable: lib.role !== "read",
    };
  });

  router.get("/api/notes/:id/note", async (req) => {
    const { notes } = open(req);
    return { note: await wrap(() => notes.note(pathOf(req))) };
  });

  /** A new note, or changes to one (with the etag it was read with). */
  router.post("/api/notes/:id/note", async (req) => {
    const { notes, lib } = open(req, true);
    const b = await readJson<{
      path?: string;
      etag?: string;
      base?: { title?: unknown; body?: unknown };
      folder?: string;
      title?: string;
      body?: string;
      pinned?: boolean;
      archived?: boolean;
      color?: string | null;
      labels?: unknown[];
    }>(req, 8 * 1024 * 1024);
    await ctx.checkLibraryQuota(lib, Buffer.byteLength(String(b.body ?? "")));
    const note = await wrap(() =>
      notes.save({
        ...(b.path ? { path: String(b.path) } : {}),
        ...(b.etag !== undefined ? { etag: String(b.etag) } : {}),
        ...(b.base && typeof b.base === "object"
          ? { base: { title: String(b.base.title ?? ""), body: String(b.base.body ?? "") } }
          : {}),
        ...(b.folder !== undefined ? { folder: String(b.folder) } : {}),
        title: String(b.title ?? ""),
        body: String(b.body ?? ""),
        ...(b.pinned !== undefined ? { pinned: b.pinned === true } : {}),
        ...(b.archived !== undefined ? { archived: b.archived === true } : {}),
        ...(b.color !== undefined ? { color: b.color ? String(b.color) : null } : {}),
        ...(Array.isArray(b.labels)
          ? { labels: [...new Set(b.labels.map((l) => String(l).trim()).filter(Boolean))] }
          : {}),
      }),
    );
    return { note };
  });

  /**
   * A note open in the app, every few seconds: its version now (to show a change made
   * elsewhere), and who else has it open.
   */
  router.get("/api/notes/:id/watch", async (req) => {
    const user = userOf(req);
    const { lib, notes } = open(req);
    const note = await wrap(() => notes.note(pathOf(req)));
    const key = `${lib.id}\0${note.id}`;
    const now = Date.now();
    const here = watching.get(key) ?? new Map();
    here.set(user.id, { name: user.displayName || user.username, at: now });
    for (const [id, w] of here) if (now - w.at > SEEN_MS) here.delete(id);
    watching.set(key, here);
    for (const [k, m] of watching)
      if (![...m.values()].some((w) => now - w.at <= SEEN_MS)) watching.delete(k);
    return {
      etag: note.etag,
      editors: [...here].filter(([id]) => id !== user.id).map(([, w]) => w.name),
    };
  });

  router.post("/api/notes/:id/move", async (req) => {
    const { notes } = open(req, true);
    const b = await readJson<{ path?: string; folder?: string }>(req);
    return { note: await wrap(() => notes.move(String(b.path ?? ""), String(b.folder ?? ""))) };
  });

  router.post("/api/notes/:id/folder", async (req) => {
    const { notes } = open(req, true);
    const b = await readJson<{ path?: string }>(req);
    const path = String(b.path ?? "").trim();
    if (!path) throw new HttpError(400, "the notebook needs a name");
    await wrap(() => notes.makeFolder(path));
    return { ok: true };
  });

  /** An attachment, sent as the request's body (?name=). */
  router.post("/api/notes/:id/attach", async (req) => {
    const { notes, lib } = open(req, true);
    const name = (req.query.get("name") ?? "").slice(0, 200);
    if (!name) throw new HttpError(400, "name, please");
    // Its size, said first: checked against the quota before anything is written.
    const declared = Number(req.raw.headers["content-length"]);
    if (!Number.isSafeInteger(declared) || declared < 0)
      throw new HttpError(411, "send the attachment with its length");
    await ctx.checkLibraryQuota(lib, declared);
    const limit = Math.min(100 * 1024 * 1024, declared);
    let size = 0;
    const counted = (async function* () {
      for await (const chunk of req.raw) {
        size += (chunk as Buffer).length;
        if (size > limit) throw new HttpError(413, "attachments up to 100 MB");
        yield chunk as Buffer;
      }
    })();
    const saved = await wrap(() => notes.attach(pathOf(req), name, counted));
    ctx.usage.invalidate();
    return { name: saved, note: await notes.note(pathOf(req)) };
  });

  router.get("/api/notes/:id/attachment", async (req) => {
    const { notes } = open(req);
    const file = await wrap(() => notes.attachment(pathOf(req), req.query.get("name") ?? ""));
    await sendFile(req, file, {
      cache: "private, max-age=3600",
      untrusted: true,
      ...(req.query.get("download") === "1" ? { download: req.query.get("name") ?? "file" } : {}),
    });
  });

  /** Into the library's bin (the note, then its attachments); answers what to restore. */
  router.delete("/api/notes/:id/note", async (req) => {
    const { notes, lib } = open(req, true);
    const user = userOf(req);
    const path = pathOf(req);
    await wrap(() => notes.note(path));
    const b = bin(lib.path);
    const items = [await wrap(() => b.trash(path, user.username))];
    const assets = `${path.slice(0, -3)}.assets`;
    const hasAssets = await new FileSpace(lib.path, { writable: true }).info(assets).then(
      () => true,
      () => false,
    );
    if (hasAssets) items.push(await wrap(() => b.trash(assets, user.username)));
    return { items: items.map((i) => i.id), days: BIN_DAYS };
  });

  router.post("/api/notes/:id/restore", async (req) => {
    const { lib } = open(req, true);
    const b = await readJson<{ items?: unknown[] }>(req);
    const restored: string[] = [];
    for (const id of (b.items ?? []).map(String))
      restored.push(await wrap(() => bin(lib.path).restore(id)));
    return { restored };
  });

  router.post("/api/notes/:id/search", async (req) => {
    const { notes } = open(req);
    const b = await readJson<{ q?: string }>(req);
    return { notes: await notes.search(String(b.q ?? "").slice(0, 200)) };
  });
}
