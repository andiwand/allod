// Connecting an app through the browser (the phone backup): the app asks for a code and opens
// /connect?code=… here; the user, signed in as usual, approves it; the app then gets an app
// password of its own, which ends 90 days after its last use and is revoked under Devices
// and apps. The app never sees the account password. See "Connecting an app" in spec/files.md.

import { randomBytes, randomInt } from "node:crypto";
import { newAppPassword } from "./app-passwords.ts";
import type { Context } from "./context.ts";
import { HttpError, type Request, type Router, readJson } from "./http.ts";
import type { User } from "./state.ts";

export const IDLE_DAYS = 90;
/** How long a code waits for its answer. */
const WAIT_MS = 10 * 60_000;
/** Codes waiting at once, at most: asking needs no sign-in. */
const MAX_WAITING = 100;
/** Letters that can't be taken for others (no 0/O, 1/I). */
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

interface Waiting {
  code: string;
  name: string;
  at: number;
  answer?: { username: string; password: string } | "denied";
}

export function connectRoutes(router: Router, ctx: Context, userOf: (req: Request) => User): void {
  const byCode = new Map<string, Waiting>();
  const bySecret = new Map<string, Waiting>();
  const prune = () => {
    for (const [secret, w] of bySecret)
      if (Date.now() - w.at > WAIT_MS) {
        bySecret.delete(secret);
        byCode.delete(w.code);
      }
  };
  const waiting = (req: Request): Waiting => {
    prune();
    const code = String(req.params.code ?? "")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
    const w = byCode.get(code);
    if (!w)
      throw new HttpError(
        404,
        "this code has run out (codes last ten minutes); start again in the app",
      );
    if (w.answer) throw new HttpError(409, "this code has been answered already");
    return w;
  };

  /** The app asks: a code to show, and a secret to fetch the answer with. */
  router.post("/api/connect", async (req) => {
    prune();
    if (bySecret.size >= MAX_WAITING)
      throw new HttpError(429, "too many apps are waiting to connect; try again in a few minutes");
    const body = await readJson<{ name?: string }>(req);
    const name = String(body.name ?? "")
      .trim()
      .slice(0, 100);
    if (!name) throw new HttpError(400, "give the app's name");
    let code = "";
    do code = Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join("");
    while (byCode.has(code));
    const secret = randomBytes(32).toString("hex");
    const w: Waiting = { code, name, at: Date.now() };
    byCode.set(code, w);
    bySecret.set(secret, w);
    const shown = `${code.slice(0, 4)}-${code.slice(4)}`;
    return { code: shown, secret, page: `/connect?code=${shown}` };
  });

  /** The page in the browser: what asks. */
  router.get("/api/connect/:code", (req) => {
    userOf(req);
    const w = waiting(req);
    return { name: w.name };
  });

  /** The user's answer: an app password for it, or no. */
  router.post("/api/connect/:code", async (req) => {
    const user = userOf(req);
    const w = waiting(req);
    const body = await readJson<{ approve?: unknown }>(req);
    if (body.approve !== true) {
      w.answer = "denied";
      return { ok: true };
    }
    if (ctx.state.appPasswords(user.id).length >= 100)
      throw new HttpError(400, "that's a lot of app passwords; revoke some first");
    const password = newAppPassword();
    ctx.state.createAppPassword(user.id, w.name, password, IDLE_DAYS);
    w.answer = { username: user.username, password };
    return { ok: true };
  });

  /** The app asks for the answer, every few seconds; given once. */
  router.post("/api/connect-answer", async (req) => {
    prune();
    const { secret } = await readJson<{ secret?: unknown }>(req);
    const w = typeof secret === "string" ? bySecret.get(secret) : undefined;
    if (!w) throw new HttpError(404, "this code has run out (codes last ten minutes); start again");
    if (!w.answer) return { state: "waiting" };
    bySecret.delete(secret as string);
    byCode.delete(w.code);
    if (w.answer === "denied") return { state: "denied" };
    return { state: "approved", ...w.answer };
  });
}
