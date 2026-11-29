// Sharing encrypted things: who a place (a Files library, a Photos library) is encrypted for.
// Changing it encrypts everything Allod encrypted there again for the new list (resealPlace),
// on the server while it holds the session's key, in memory only; it stops if the key is
// forgotten. Someone taken out may have kept what they saw; the app says so.

import { readRecipients, resealPlace } from "@allod/seal/node";
import type { Context } from "./context.ts";
import { serverKey } from "./decrypt.ts";
import { HttpError, intParam, type Request, type Router, readJson } from "./http.ts";
import type { Library, User } from "./state.ts";

const busy = new Map<number, { done: number }>();

export function sharingRoutes(
  router: Router,
  ctx: Context,
  userOf: (req: Request) => User,
  sessionOf: (req: Request) => string | undefined,
): void {
  const place = (req: Request) => {
    const user = userOf(req);
    const lib = ctx.access(user, intParam(req.params.id, "library"));
    if (lib.app !== "files" && lib.app !== "photos")
      throw new HttpError(400, "only Files and Photos libraries hold encrypted things");
    // The owner decides; a library nobody owns, an admin.
    const canChange = lib.ownerId === user.id || (lib.ownerId === null && user.isAdmin);
    return { user, lib, canChange };
  };

  /** The people who may see the library, with and without keys, and who it is encrypted for. */
  const people = async (lib: Library) => {
    const recipients = await readRecipients(lib.path);
    const ids = new Set<number>(ctx.state.members(lib.id).map((m) => m.userId));
    if (lib.ownerId !== null) ids.add(lib.ownerId);
    const out: { username: string; displayName: string; hasKeys: boolean; included: boolean }[] =
      [];
    for (const id of ids) {
      const u = ctx.state.userById(id);
      if (!u) continue;
      const key = await ctx.keys.recipientOf(u);
      out.push({
        username: u.username,
        displayName: u.displayName,
        hasKeys: !!key,
        included: !!key && recipients.some((r) => r.recipient === key),
      });
    }
    return { recipients: recipients.map((r) => r.comment), people: out };
  };

  router.get("/api/sharing/:id", async (req) => {
    const { lib, canChange } = place(req);
    return { ...(await people(lib)), canChange, busy: busy.get(lib.id) ?? null };
  });

  /**
   * Who it is encrypted for, from now on and for what is there: everything Allod encrypted in
   * it is encrypted again (in the background), with the server holding the session's key.
   */
  router.post("/api/sharing/:id", async (req) => {
    const { user, lib, canChange } = place(req);
    if (!canChange) throw new HttpError(403, "only the library's owner can change this");
    const session = sessionOf(req);
    const identity = serverKey(ctx, user, session);
    if (busy.has(lib.id)) throw new HttpError(409, "this is being changed already");
    const body = await readJson<{ usernames?: unknown[] }>(req);
    const wanted = new Set((body.usernames ?? []).map(String));
    wanted.add(user.username);
    const { people: everyone } = await people(lib);
    const list: { recipient: string; comment: string }[] = [];
    for (const name of wanted) {
      if (!everyone.some((p) => p.username === name))
        throw new HttpError(400, `${name} doesn't have this library`);
      const u = ctx.state.userByName(name);
      const key = u ? await ctx.keys.recipientOf(u) : undefined;
      if (!key) throw new HttpError(409, `${name} hasn't set up encryption yet`);
      list.push({ recipient: key, comment: name });
    }
    const state = { done: 0 };
    busy.set(lib.id, state);
    void resealPlace(lib.path, identity, list, {
      stop: () => !ctx.keys.sessionIdentity(user, session),
      onProgress: (n) => {
        state.done = n;
      },
    })
      .catch((e: Error) => ctx.log(`sharing ${lib.path}: ${e.message}`))
      .finally(() => busy.delete(lib.id));
    return { started: true, recipients: list.map((l) => l.comment) };
  });
}
