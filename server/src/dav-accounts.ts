// /api/calendar/:id/accounts and /api/contacts/:id/accounts: CalDAV and CardDAV accounts a
// library is kept in step with (iCloud, Fastmail, Nextcloud, …). The settings live in the
// library's accounts.toml, the app password encrypted in the server's configuration, like a mail
// account's. See "Calendar and contacts accounts" in spec/sources.md.

import { rm } from "node:fs/promises";
import {
  basicAuth,
  type DavAccount,
  DavError,
  type DavKind,
  discover,
  PRESETS,
  readAccounts,
  readState,
  statePath,
  writeAccounts,
} from "@allod/source-dav";
import type { Context } from "./context.ts";
import { HttpError, intParam, type Request, type Router, readJson } from "./http.ts";
import type { Job, User } from "./state.ts";

const EVERY = [0, 15, 30, 60, 180, 720, 1440];

const jobView = (job: Job | undefined) =>
  job
    ? {
        id: job.id,
        status: job.status,
        progress: job.progress,
        summary: job.summary,
        error: job.error,
      }
    : null;

export function davAccountRoutes(
  router: Router,
  ctx: Context,
  userOf: (req: Request) => User,
): void {
  for (const app of ["calendar", "contacts"] as const) {
    const kind: DavKind = app === "contacts" ? "carddav" : "caldav";
    const open = (req: Request, write = false) => {
      const user = userOf(req);
      const lib = ctx.access(user, intParam(req.params.id, "library"), write);
      if (lib.app !== app) throw new HttpError(404, `no such ${app} library`);
      const store = (app === "calendar" ? ctx.calendarLibrary(lib) : ctx.contactsLibrary(lib))
        .store;
      return { user, lib, store };
    };
    const named = async (root: string, name: string) => {
      const accounts = await readAccounts(root, kind);
      const account = accounts.find((a) => a.name === name);
      if (!account) throw new HttpError(404, "no such account");
      return { accounts, account };
    };
    /** The settings a form sends, checked. A server that isn't HTTPS only for admins. */
    const settings = (user: User, body: Record<string, unknown>, current?: DavAccount) => {
      const url = String(body.url ?? current?.url ?? "").trim();
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new HttpError(400, "the server: an address like https://caldav.example.org/");
      }
      if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && user.isAdmin))
        throw new HttpError(400, "the server must be reached over https");
      const username = String(body.username ?? current?.username ?? "").trim();
      if (!username || username.length > 320) throw new HttpError(400, "the username is missing");
      const every = Number(body.every ?? current?.every ?? 30);
      if (!EVERY.includes(every))
        throw new HttpError(400, `how often: one of ${EVERY.join(", ")} minutes`);
      const deletes = (body.deletes ?? current?.deletes ?? "follow") === "keep" ? "keep" : "follow";
      return { url: parsed.href, username, every, deletes } as const;
    };
    /** Signs in and looks for calendars or address books: says plainly what is wrong. */
    const check = async (
      account: Pick<DavAccount, "kind" | "url">,
      username: string,
      password: string,
    ) => {
      try {
        const found = await discover(account, basicAuth(username, password));
        if (!found.length)
          throw new HttpError(
            400,
            `signed in, but found no ${app === "calendar" ? "calendars" : "address books"}`,
          );
        return found.length;
      } catch (error) {
        if (error instanceof DavError) throw new HttpError(400, error.message);
        throw error;
      }
    };

    router.get(`/api/${app}/:id/accounts`, async (req) => {
      const { lib, store } = open(req);
      const accounts = await readAccounts(store.root, kind);
      return {
        accounts: await Promise.all(
          accounts.map(async (a) => {
            const state = await readState(store, a.name);
            return {
              ...a,
              hasPassword: ctx.vault.has(ctx.davSecret(lib.id, a.name)),
              lastSync: state.lastSync ?? null,
              lastError: state.lastError ?? null,
              job: jobView(ctx.davJob(lib, a.name)),
            };
          }),
        ),
        presets: Object.entries(PRESETS).map(([id, p]) => ({ id, label: p.label, url: p[kind] })),
      };
    });

    /** A new account: signed in and looked at first, then synced. */
    router.post(`/api/${app}/:id/accounts`, async (req) => {
      const { user, lib, store } = open(req, true);
      const body = await readJson<Record<string, unknown>>(req);
      const s = settings(user, body);
      const name =
        String(body.name ?? "")
          .trim()
          .slice(0, 60) || new URL(s.url).hostname;
      if (/[\0\r\n]/.test(name)) throw new HttpError(400, "a name without line breaks");
      const password = String(body.password ?? "");
      if (!password) throw new HttpError(400, "the app password is missing");
      const accounts = await readAccounts(store.root, kind);
      if (accounts.some((a) => a.name === name))
        throw new HttpError(409, "there is an account of that name");
      const account: DavAccount = { name, kind, ...s };
      const found = await check(account, s.username, password);
      ctx.vault.set(ctx.davSecret(lib.id, name), password);
      await writeAccounts(store.root, [...accounts, account]);
      const job = ctx.queueDavSync(user.id, lib, name);
      return { account: { ...account, hasPassword: true }, found, job: jobView(job) };
    });

    router.patch(`/api/${app}/:id/accounts/:name`, async (req) => {
      const { user, lib, store } = open(req, true);
      const { accounts, account } = await named(store.root, req.params.name ?? "");
      const body = await readJson<Record<string, unknown>>(req);
      const s = settings(user, body, account);
      const next: DavAccount = { ...account, ...s };
      const password = body.password
        ? String(body.password)
        : ctx.vault.get(ctx.davSecret(lib.id, account.name));
      if (body.password || s.url !== account.url || s.username !== account.username) {
        if (!password) throw new HttpError(400, "the app password is missing");
        await check(next, s.username, password);
      }
      if (body.password) ctx.vault.set(ctx.davSecret(lib.id, account.name), String(body.password));
      await writeAccounts(
        store.root,
        accounts.map((a) => (a.name === account.name ? next : a)),
      );
      return { account: { ...next, hasPassword: !!password } };
    });

    /**
     * Removes an account: its password goes; its calendars or address books stay here as
     * ordinary ones (to change here), or go too with `?collections=1`.
     */
    router.delete(`/api/${app}/:id/accounts/:name`, async (req) => {
      const { lib, store } = open(req, true);
      const { accounts, account } = await named(store.root, req.params.name ?? "");
      for (const c of await store.list()) {
        if (c.source !== account.name) continue;
        if (req.query.get("collections") === "1") await store.remove(c.id);
        else await store.setInfo(c.id, { source: null });
      }
      ctx.vault.delete(ctx.davSecret(lib.id, account.name));
      await rm(statePath(store, account.name), { force: true });
      await writeAccounts(
        store.root,
        accounts.filter((a) => a.name !== account.name),
      );
      return { ok: true };
    });

    router.post(`/api/${app}/:id/accounts/:name/sync`, async (req) => {
      const { user, lib, store } = open(req, true);
      const { account } = await named(store.root, req.params.name ?? "");
      if (!ctx.vault.has(ctx.davSecret(lib.id, account.name)))
        throw new HttpError(400, "the password isn't stored any more; give it again");
      return { job: jobView(ctx.queueDavSync(user.id, lib, account.name)) };
    });
  }
}
