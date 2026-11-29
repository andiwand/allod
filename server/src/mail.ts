// /api/mail/:id/…: the Mail archive for the web app. Accounts (with the IMAP password stored
// encrypted on the server, never sent back), folders, messages, threads, search, flags, deleting.
// A message's HTML is a page of its own, in a sandbox without scripts, remote images blocked
// until the user asks; attachments are downloads, or documents shown like in Files. See
// spec/mail.md.

import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { Readable } from "node:stream";
import { DocumentError, isDocument } from "@allod/documents-server";
import {
  type AccountConfig,
  accountFolder,
  type ListQuery,
  MailError,
  type MailLibrary,
  MailLocked,
  type MailView,
} from "@allod/mail-server";
import { checkLogin, ImapError, imapflowConnect, readSyncState } from "@allod/source-imap";
import type { Context } from "./context.ts";
import { ensureRecipients } from "./files-encryption.ts";
import { HttpError, intParam, limitParam, type Request, type Router, readJson } from "./http.ts";
import type { Job, LibraryAccess, User } from "./state.ts";
import { offerZip, uniqueNames, zipName } from "./zip.ts";

/** How a message's page may load things: nothing from elsewhere, and no scripts at all. */
export function mailPageCsp(images: boolean): string {
  return [
    // No allow-scripts: mail never runs code. Links open in a new tab, outside the sandbox.
    "sandbox allow-popups allow-popups-to-escape-sandbox",
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `img-src data:${images ? " https:" : ""}`,
    "font-src data:",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

/** Minutes between syncs people can pick (0: only by hand). */
const EVERY = [0, 5, 15, 30, 60, 180, 720, 1440];

const jobView = (job: Job | undefined) =>
  job
    ? {
        id: job.id,
        status: job.status,
        progress: job.progress,
        summary: job.summary,
        error: job.error,
        createdAt: job.createdAt,
        finishedAt: job.finishedAt,
      }
    : null;

export function mailRoutes(
  router: Router,
  ctx: Context,
  userOf: (req: Request) => User,
  sessionOf: (req: Request) => string | undefined,
): void {
  /**
   * The archive, and the view of it the session's key opens (if the server holds one and the
   * archive has encrypted mail): what encrypted messages say is read through it.
   */
  const archive = async (req: Request, write = false) => {
    const user = userOf(req);
    const lib = ctx.access(user, intParam(req.params.id, "library"), write);
    if (lib.app !== "mail") throw new HttpError(404, "no such mail archive");
    const mail = await ctx.mailLibrary(lib);
    let view: MailView | undefined;
    if (mail.encrypts || mail.sealedCount().encrypted > 0) {
      const identity = ctx.keys.sessionIdentity(user, sessionOf(req));
      if (identity) view = await mail.unlock(identity);
    }
    return { lib, mail, view };
  };
  const uidParam = (req: Request) => {
    const m = req.query.get("m") ?? "";
    if (!m || m.length > 300 || /[/\\\0]/.test(m)) throw new HttpError(400, "m: a message");
    return m;
  };
  const known = <T>(value: T | undefined, what = "no such message"): T => {
    if (value === undefined) throw new HttpError(404, what);
    return value;
  };
  const wrap = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof MailLocked) throw new HttpError(423, error.message);
      if (error instanceof MailError) throw new HttpError(404, error.message);
      if (error instanceof ImapError) throw new HttpError(400, error.message);
      throw error;
    }
  };

  const accountView = async (lib: LibraryAccess, mail: MailLibrary, a: AccountConfig) => {
    const state = a.imap ? await readSyncState(mail, a.name) : undefined;
    return {
      name: a.name,
      address: a.address ?? null,
      source: a.source,
      imap: a.imap ?? null,
      hasPassword: a.imap ? ctx.vault.has(ctx.mailSecret(lib.id, a.name)) : false,
      imports: a.imports ?? [],
      lastSync: state?.lastSync ?? null,
      lastError: state?.lastError ?? null,
      job: jobView(ctx.mailJob(lib.id, a.name)),
    };
  };

  /** What a form sends for an IMAP account, checked; the password only if given. */
  const settings = (body: Record<string, unknown>, current?: AccountConfig["imap"]) => {
    const host = String(body.host ?? current?.host ?? "")
      .trim()
      .toLowerCase();
    if (!/^[a-z0-9.-]+$/.test(host) || host.length > 253)
      throw new HttpError(400, "the server: a name like imap.example.org");
    const port = Number(body.port ?? current?.port ?? 993);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new HttpError(400, "the port: a number like 993");
    const user = String(body.user ?? current?.user ?? "").trim();
    if (!user || user.length > 320) throw new HttpError(400, "the username is missing");
    const every = Number(body.every ?? current?.every ?? 15);
    if (!EVERY.includes(every))
      throw new HttpError(400, `how often: one of ${EVERY.join(", ")} minutes`);
    const tls = body.tls === undefined ? (current?.tls ?? true) : body.tls === true;
    return { host, port, tls, user, every };
  };

  router.get("/api/mail/:id/accounts", async (req) => {
    const { lib, mail } = await archive(req);
    const accounts = await mail.accounts();
    return { accounts: await Promise.all(accounts.map((a) => accountView(lib, mail, a))) };
  });

  /** Adds an IMAP account: the login is tried first, then saved, then the first sync starts. */
  router.post("/api/mail/:id/accounts", async (req) => {
    const user = userOf(req);
    const { lib, mail } = await archive(req, true);
    const body = await readJson<Record<string, unknown>>(req);
    const imap = settings(body);
    const password = String(body.password ?? "");
    if (!password) throw new HttpError(400, "the password is missing");
    const address = String(body.address ?? "").trim() || (imap.user.includes("@") ? imap.user : "");
    const name = accountFolder(address || `${imap.user}@${imap.host}`);
    const existing = await mail.account(name);
    if (existing?.imap) throw new HttpError(409, `${name} is here already; change it instead`);
    const check = await wrap(() => checkLogin({ ...imap, password }, ctx.imap ?? imapflowConnect));
    const config: AccountConfig = {
      ...(existing ?? {}),
      name,
      source: "imap",
      imap: { ...imap, gmail: check.gmail },
    };
    if (address) config.address = address;
    await mail.saveAccount(config);
    ctx.vault.set(ctx.mailSecret(lib.id, name), password);
    const job = ctx.queueMailSync(user.id, lib.id, name);
    return { account: await accountView(lib, mail, config), job: jobView(job) };
  });

  router.patch("/api/mail/:id/accounts/:account", async (req) => {
    const { lib, mail } = await archive(req, true);
    const config = known(await mail.account(req.params.account ?? ""), "no such account");
    const body = await readJson<Record<string, unknown>>(req);
    const imap = settings(body, config.imap);
    const scope = ctx.mailSecret(lib.id, config.name);
    const moved =
      !config.imap ||
      imap.host !== config.imap.host ||
      imap.port !== config.imap.port ||
      imap.tls !== config.imap.tls ||
      imap.user !== config.imap.user;
    // The stored password only ever goes to the server it was given for: a new server, user or
    // a connection without TLS needs it given again (else whoever may write here could have it
    // sent to a server of theirs).
    if (moved && !body.password)
      throw new HttpError(400, "a new server or username needs the password again");
    const password = body.password ? String(body.password) : ctx.vault.get(scope);
    if (!password) throw new HttpError(400, "the password is missing");
    const changed = moved || !!body.password;
    let gmail = config.imap?.gmail;
    if (changed)
      gmail = (await wrap(() => checkLogin({ ...imap, password }, ctx.imap ?? imapflowConnect)))
        .gmail;
    config.source = "imap";
    config.imap = { ...imap, ...(gmail === undefined ? {} : { gmail }) };
    if (body.address !== undefined) {
      const address = String(body.address).trim();
      if (address) config.address = address;
      else delete config.address;
    }
    await mail.saveAccount(config);
    if (body.password) ctx.vault.set(scope, password);
    return { account: await accountView(lib, mail, config) };
  });

  /** Stops syncing an account and forgets its password; its mail stays unless asked. */
  router.delete("/api/mail/:id/accounts/:account", async (req) => {
    const { lib, mail } = await archive(req, true);
    const config = known(await mail.account(req.params.account ?? ""), "no such account");
    await mail.removeAccount(config.name, { mail: req.query.get("mail") === "1" });
    ctx.vault.delete(ctx.mailSecret(lib.id, config.name));
    ctx.usage.invalidate();
    return { ok: true };
  });

  router.post("/api/mail/:id/accounts/:account/sync", async (req) => {
    const user = userOf(req);
    const { lib, mail } = await archive(req, true);
    const config = known(await mail.account(req.params.account ?? ""), "no such account");
    if (!config.imap) throw new HttpError(400, "this account has no server to sync from");
    if (!ctx.vault.has(ctx.mailSecret(lib.id, config.name)))
      throw new HttpError(400, "the password isn't stored any more; give it again");
    return { job: jobView(ctx.queueMailSync(user.id, lib.id, config.name)) };
  });

  /** Whether the archive encrypts what comes in, for whom, and how much is encrypted. */
  router.get("/api/mail/:id/encryption", async (req) => {
    const { lib, mail, view } = await archive(req);
    return {
      everything: mail.encrypts,
      recipients: await mail.recipients(),
      ...mail.sealedCount(),
      // The server holds a key that opens it (else encrypted mail shows only when it came).
      open: !!view,
      writable: lib.role !== "read",
      job: jobView(
        ctx.state
          .jobs({ limit: 50 })
          .find(
            (j) =>
              j.kind === "encrypt-mail" &&
              j.libraryId === lib.id &&
              (j.status === "queued" || j.status === "running"),
          ),
      ),
    };
  });

  /**
   * Turns "encrypt what comes in" on or off. On: the archive's recipients are made if there are
   * none (its owner's key), and what is there plain is encrypted, as a job (the server has it
   * plain already). Off: what is encrypted stays encrypted.
   */
  router.post("/api/mail/:id/encryption", async (req) => {
    const user = userOf(req);
    const { lib, mail } = await archive(req, true);
    const body = await readJson<{ everything?: boolean }>(req);
    let job: Job | undefined;
    if (body.everything === true) {
      const owner = lib.ownerId === null ? undefined : ctx.state.userById(lib.ownerId);
      await ensureRecipients(ctx, user, { root: mail.root, adopt: async () => {} }, owner);
      await mail.setEncryption(true);
      if (mail.sealedCount().plain > 0) job = ctx.queueJob("encrypt-mail", user.id, lib.id);
    } else if (body.everything === false) await mail.setEncryption(false);
    return { everything: mail.encrypts, job: jobView(job) };
  });

  /** Reads the account folders again (mail put there by other programs). */
  router.post("/api/mail/:id/reindex", async (req) => {
    const user = userOf(req);
    const { lib } = await archive(req, true);
    return { job: jobView(ctx.queueJob("mail-reindex", user.id, lib.id)) };
  });

  router.get("/api/mail/:id/folders", async (req) => {
    const { mail } = await archive(req);
    const folders = await mail.folders();
    return {
      folders,
      labels: mail.labels(),
      total: folders.reduce((n, f) => n + f.total, 0),
      unread: folders.reduce((n, f) => n + f.unread, 0),
    };
  });

  const afterParam = (req: Request) => {
    const after = req.query.get("after");
    if (!after) return undefined;
    const m = /^(-?\d+):(.+)$/s.exec(after);
    if (!m) throw new HttpError(400, "after: dateMs:uid");
    return { dateMs: Number(m[1]), uid: m[2] as string };
  };

  router.get("/api/mail/:id/messages", async (req) => {
    const { mail, view } = await archive(req);
    const q: ListQuery = { limit: limitParam(req.query.get("limit"), 100, 500) };
    const account = req.query.get("account");
    const folder = req.query.get("folder");
    const label = req.query.get("label");
    const filter = req.query.get("filter");
    if (account) q.account = account;
    if (folder) q.folder = folder;
    if (label) q.label = label;
    if (filter === "unread") q.unread = true;
    if (filter === "flagged") q.flagged = true;
    if (filter === "attachments") q.attachments = true;
    const after = afterParam(req);
    if (after) q.after = after;
    return { messages: mail.messages(q, view) };
  });

  router.get("/api/mail/:id/search", async (req) => {
    const { mail, view } = await archive(req);
    const q = (req.query.get("q") ?? "").slice(0, 500);
    const after = afterParam(req);
    return {
      messages: mail.search(
        q,
        {
          limit: limitParam(req.query.get("limit"), 100, 500),
          ...(after ? { after } : {}),
        },
        view,
      ),
    };
  });

  router.get("/api/mail/:id/thread", async (req) => {
    const { mail, view } = await archive(req);
    const messages = mail.thread(uidParam(req), view);
    if (messages.length === 0) throw new HttpError(404, "no such message");
    return { messages };
  });

  router.get("/api/mail/:id/message", async (req) => {
    const { mail, view } = await archive(req);
    return { message: known(await wrap(() => mail.message(uidParam(req), view))) };
  });

  /** The message as a page, for a frame: no scripts ever; remote images only when asked. */
  router.get("/api/mail/:id/page", async (req) => {
    const { mail, view } = await archive(req);
    const html = known(await wrap(() => mail.page(uidParam(req), view)));
    req.res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "private, no-store",
      "x-frame-options": "SAMEORIGIN",
      "x-content-type-options": "nosniff",
      "x-dns-prefetch-control": "off",
      "referrer-policy": "no-referrer",
      "content-security-policy": mailPageCsp(req.query.get("images") === "1"),
      "content-length": Buffer.byteLength(html),
    });
    req.res.end(html);
  });

  /** The message as it is, an .eml file. */
  router.get("/api/mail/:id/raw", async (req) => {
    const { mail, view } = await archive(req);
    const bytes = known(await wrap(() => mail.raw(uidParam(req), view)));
    req.res.writeHead(200, {
      "content-type": "application/octet-stream",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`${uidParam(req).slice(0, 60)}.eml`)}`,
      "content-length": bytes.length,
    });
    req.res.end(bytes);
  });

  const partParam = (req: Request) => intParam(req.query.get("part"), "part");

  /** A message's attachments as one zip. */
  router.post("/api/mail/:id/zip", async (req) => {
    const { mail, view } = await archive(req);
    const body = await readJson<{ m?: string }>(req);
    const uid = String(body.m ?? "");
    if (!uid || uid.length > 300 || /[/\\\0]/.test(uid)) throw new HttpError(400, "m: a message");
    const detail = known(await wrap(() => mail.message(uid, view)));
    const files = await wrap(() => mail.attachments(uid, view));
    if (!files.length) throw new HttpError(404, "this message has no attachments");
    const unique = uniqueNames();
    const modified = new Date(detail.date ?? Date.now());
    return offerZip(userOf(req), zipName(detail.subject || "Attachments"), async function* () {
      for (const f of files)
        yield {
          name: unique(f.name),
          modified,
          stream: async () => Readable.from([Buffer.from(f.bytes)]),
        };
    });
  });

  /**
   * An invitation (or any .ics) a message carries, into the user's own calendar: each event in
   * it becomes or updates an event there. Replies to the organiser aren't sent (Allod sends no
   * mail).
   */
  router.post("/api/mail/:id/to-calendar", async (req) => {
    const user = userOf(req);
    const { mail, view } = await archive(req);
    const body = await readJson<{ m?: string; part?: number }>(req);
    const a = known(
      await wrap(() => mail.attachment(String(body.m ?? ""), Number(body.part), view)),
      "no such attachment",
    );
    if (!/calendar/.test(a.type) && !/\.ics$/i.test(a.name))
      throw new HttpError(415, "not a calendar file");
    const lib =
      ctx.state.librariesFor(user.id).find((l) => l.app === "calendar" && l.ownerId === user.id) ??
      ctx.state.librariesFor(user.id).find((l) => l.app === "calendar" && l.role !== "read");
    if (!lib) throw new HttpError(404, "you have no calendar to add it to");
    await ctx.checkLibraryQuota(lib, a.bytes.length);
    const cal = ctx.calendarLibrary(lib);
    const [first] = await cal.calendars();
    try {
      const r = await cal.importIcs(first?.id as string, new TextDecoder().decode(a.bytes));
      return { ...r, library: lib.id, calendar: first?.id };
    } catch {
      throw new HttpError(400, "this calendar file can't be read");
    }
  });

  router.get("/api/mail/:id/attachment", async (req) => {
    const { mail, view } = await archive(req);
    const a = known(
      await wrap(() => mail.attachment(uidParam(req), partParam(req), view)),
      "no such attachment",
    );
    // Pictures show inline; everything else is a download, and never runs as a page here.
    const inline =
      /^(image\/(?!svg)|video\/|audio\/)[\w.+-]+$/.test(a.type) &&
      req.query.get("download") !== "1";
    const name = a.name.replace(/[\r\n"\\/]/g, "_");
    const encoded = encodeURIComponent(name).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    req.res.writeHead(200, {
      "content-type": inline ? a.type : "application/octet-stream",
      "content-length": a.bytes.length,
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      ...(inline ? {} : { "content-disposition": `attachment; filename*=UTF-8''${encoded}` }),
    });
    req.res.end(req.method === "HEAD" ? undefined : Buffer.from(a.bytes));
  });

  /** Locked documents: their password, for a few minutes, behind a random key (as in Files). */
  const unlocked = new Map<
    string,
    { user: number; file: string; password: string; until: number }
  >();

  /** An attachment that is a document, as a page: the same renderer and sandbox as in Files. */
  router.get("/api/mail/:id/doc", async (req) => {
    const user = userOf(req);
    const { lib, mail, view } = await archive(req);
    const uid = uidParam(req);
    const part = partParam(req);
    const a = known(await wrap(() => mail.attachment(uid, part, view)), "no such attachment");
    if (!isDocument(a.name)) throw new HttpError(415, "not a document");
    const key = req.query.get("key");
    const lock = key ? unlocked.get(key) : undefined;
    const id = `${lib.id}:${uid}:${part}`;
    const password =
      lock && lock.user === user.id && lock.file === id && lock.until > Date.now()
        ? lock.password
        : undefined;
    const send = (html: string) => {
      req.res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-store",
        "x-frame-options": "SAMEORIGIN",
        "content-security-policy":
          "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; frame-ancestors 'self'",
        "content-length": Buffer.byteLength(html),
      });
      req.res.end(html);
    };
    const notice = (message: Record<string, unknown>, text: string) =>
      `<!doctype html><meta charset="utf-8"><body style="font:15px system-ui;color:#6b6157;display:grid;place-items:center;height:96vh;margin:0">${text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}<script>parent.postMessage(${JSON.stringify({ ...message, allodDocument: true })},"*")</script>`;
    try {
      const r = await ctx.documents.render(a.bytes, basename(a.name), password);
      if (r.kind === "locked")
        send(
          notice({ type: "locked", wrong: r.wrong }, "This document is locked with a password."),
        );
      else send(r.html);
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      send(notice({ type: "error", message: error.message }, `Sorry: ${error.message}.`));
    }
  });

  router.post("/api/mail/:id/doc/unlock", async (req) => {
    const user = userOf(req);
    const { lib } = await archive(req);
    const body = await readJson<{ m?: string; part?: number; password?: string }>(req);
    const now = Date.now();
    for (const [k, v] of unlocked) if (v.until < now) unlocked.delete(k);
    const key = randomBytes(18).toString("base64url");
    unlocked.set(key, {
      user: user.id,
      file: `${lib.id}:${String(body.m ?? "")}:${Number(body.part)}`,
      password: String(body.password ?? ""),
      until: now + 10 * 60_000,
    });
    return { key };
  });

  /** Read or unread, flagged or not: kept in the files' names (Maildir flags). */
  router.post("/api/mail/:id/flags", async (req) => {
    const { mail, view } = await archive(req, true);
    const body = await readJson<{ uids?: string[]; seen?: boolean; flagged?: boolean }>(req);
    const uids = Array.isArray(body.uids) ? body.uids.map(String).slice(0, 1000) : [];
    const change: { seen?: boolean; flagged?: boolean } = {};
    if (typeof body.seen === "boolean") change.seen = body.seen;
    if (typeof body.flagged === "boolean") change.flagged = body.flagged;
    const messages = [];
    for (const uid of uids) messages.push(await wrap(() => mail.setFlags(uid, change, view)));
    return { messages };
  });

  /** Deletes for good; the fingerprints keep a later sync or import from bringing them back. */
  router.post("/api/mail/:id/delete", async (req) => {
    const { mail } = await archive(req, true);
    const body = await readJson<{ uids?: string[] }>(req);
    const uids = Array.isArray(body.uids) ? body.uids.map(String).slice(0, 5000) : [];
    const deleted = await mail.delete(uids);
    ctx.usage.invalidate();
    return { deleted };
  });
}
