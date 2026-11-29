// App passwords: for apps that keep a password on the device and send it with every request
// (WebDAV backup apps, the Files app, Finder). Each is random, shown once, stored as a hash, and
// can be revoked on its own. The account password is never accepted there. See "WebDAV" in
// spec/files.md.

import { randomBytes } from "node:crypto";
import type { Context } from "./context.ts";
import { HttpError, intParam, type Request, type Router, readJson } from "./http.ts";
import type { User } from "./state.ts";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** 32 random bytes in lower-case base32, in groups of four (easy to read off and type). */
export function newAppPassword(): string {
  const bytes = randomBytes(32);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return (out.match(/.{1,4}/g) ?? []).join("-");
}

/** An app password as typed: groups, spaces and case don't matter. */
export function normalAppPassword(password: string): string {
  const plain = password.toLowerCase().replace(/[\s-]/g, "");
  return (plain.match(/.{1,4}/g) ?? []).join("-");
}

/** /api/me/app-passwords: list, create (the password is in the answer, once), revoke. */
export function appPasswordRoutes(
  router: Router,
  ctx: Context,
  userOf: (req: Request) => User,
): void {
  router.get("/api/me/app-passwords", (req) => ({
    passwords: ctx.state.appPasswords(userOf(req).id),
  }));

  router.post("/api/me/app-passwords", async (req) => {
    const user = userOf(req);
    const body = await readJson<{ name?: string }>(req);
    const name = String(body.name ?? "")
      .trim()
      .slice(0, 100);
    if (!name) throw new HttpError(400, "give it a name, like the device it is for");
    if (ctx.state.appPasswords(user.id).length >= 100)
      throw new HttpError(400, "that's a lot of app passwords; revoke some first");
    const password = newAppPassword();
    const created = ctx.state.createAppPassword(user.id, name, password);
    return { appPassword: created, password, username: user.username };
  });

  router.delete("/api/me/app-passwords/:id", (req) => {
    const user = userOf(req);
    if (!ctx.state.deleteAppPassword(user.id, intParam(req.params.id, "app password")))
      throw new HttpError(404, "no such app password");
    return { ok: true };
  });
}
