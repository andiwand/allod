// Users' encryption keys (see spec/encryption.md). The server stores each user's public key
// and their identity encrypted with a passphrase it never sees, in the user's folder:
//
//   users/<name>/.allod-keys/recipient.txt   age1pq1…
//   users/<name>/.allod-keys/identity.age    the identity, encrypted with the passphrase
//
// While a user chooses "Decrypt on the server", their identity is held here in memory only,
// bound to the user and the sign-in session, forgotten 30 minutes after its last use, on "Lock"
// and on sign-out. It is never written to disk or logged.

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isRecipient, looksLikeLockedIdentity, recipientOf, SealError } from "@allod/seal";
import { writeAtomic } from "@allod/seal/node";
import type { Context } from "./context.ts";
import { HttpError, type Request, type Router, readJson } from "./http.ts";
import type { User } from "./state.ts";

export const SESSION_IDLE_MS = 30 * 60_000;
const MAX_IDENTITY_FILE = 16 * 1024;

export interface StoredKeys {
  recipient?: string;
  /** identity.age */
  identity?: Uint8Array;
  /** When the keys were set up (recipient.txt written). */
  createdAt?: string;
  /** When the passphrase was last set (identity.age written). */
  changedAt?: string;
}

interface Held {
  user: number;
  identity: string;
  lastUsed: number;
}

/** The id of a sign-in session as kept here: a hash of its token, never the token itself. */
export function sessionIdOf(token: string): string {
  return createHash("sha256").update(`allod keys ${token}`).digest("hex");
}

export class Keys {
  private readonly dataDir: string;
  private readonly held = new Map<string, Held>();
  private readonly now: () => number;
  private readonly sweeper: ReturnType<typeof setInterval>;

  constructor(dataDir: string, options: { now?: () => number } = {}) {
    this.dataDir = dataDir;
    this.now = options.now ?? Date.now;
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  close(): void {
    clearInterval(this.sweeper);
    this.held.clear();
  }

  /** The folder of a user's keys (hidden: its name starts with a dot). */
  dirOf(user: Pick<User, "username">): string {
    return join(this.dataDir, "users", user.username, ".allod-keys");
  }

  async stored(user: Pick<User, "username">): Promise<StoredKeys> {
    const dir = this.dirOf(user);
    const out: StoredKeys = {};
    try {
      const text = (await readFile(join(dir, "recipient.txt"), "utf8"))
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("#"));
      if (text) {
        out.recipient = text;
        out.createdAt = (await stat(join(dir, "recipient.txt"))).mtime.toISOString();
      }
    } catch {}
    try {
      out.identity = new Uint8Array(await readFile(join(dir, "identity.age")));
      out.changedAt = (await stat(join(dir, "identity.age"))).mtime.toISOString();
    } catch {}
    return out;
  }

  /** The user's public key, if they set up encryption. */
  async recipientOf(user: Pick<User, "username">): Promise<string | undefined> {
    return (await this.stored(user)).recipient;
  }

  /**
   * Sets up a user's keys, or stores a new passphrase's `identity.age` (the recipient must stay
   * the same). The identity file is checked for its form only: the server can't open it.
   */
  async save(user: Pick<User, "username">, recipient: string, identity: Uint8Array): Promise<void> {
    if (!isRecipient(recipient)) throw new HttpError(400, "that isn't a public key (age1pq1…)");
    if (identity.length > MAX_IDENTITY_FILE || !looksLikeLockedIdentity(identity))
      throw new HttpError(400, "the key must come encrypted with a passphrase");
    const current = await this.recipientOf(user);
    if (current && current !== recipient)
      throw new HttpError(409, "encryption is set up already; the public key can't change");
    const dir = this.dirOf(user);
    // identity.age first: a recipient without its identity would lock the user out.
    await writeAtomic(join(dir, "identity.age"), identity);
    if (!current) await writeAtomic(join(dir, "recipient.txt"), `${recipient}\n`);
  }

  // ---------- decrypting on the server ----------

  /**
   * Holds a user's identity for this session, after checking it is the one of their public
   * key (by deriving the recipient from it).
   */
  async openSession(user: User, session: string, identity: string): Promise<void> {
    const recipient = await this.recipientOf(user);
    if (!recipient) throw new HttpError(409, "encryption isn't set up for this account");
    let derived: string;
    try {
      derived = await recipientOf(identity);
    } catch (error) {
      if (error instanceof SealError) throw new HttpError(400, "that isn't a key");
      throw error;
    }
    if (derived !== recipient) throw new HttpError(403, "that key isn't this account's");
    this.held.set(session, { user: user.id, identity: identity.trim(), lastUsed: this.now() });
  }

  /**
   * The identity a session gave the server to decrypt with, or undefined. Each use keeps it 30
   * more minutes. For later phases: decrypting downloads, previews and thumbnails on the fly.
   */
  sessionIdentity(user: Pick<User, "id">, session: string | undefined): string | undefined {
    if (!session) return undefined;
    const held = this.held.get(session);
    if (!held || held.user !== user.id) return undefined;
    if (this.now() - held.lastUsed > SESSION_IDLE_MS) {
      this.held.delete(session);
      this.onForget();
      return undefined;
    }
    held.lastUsed = this.now();
    return held.identity;
  }

  /** Whether a session holds an identity (without using it). */
  hasSession(user: Pick<User, "id">, session: string | undefined): boolean {
    if (!session) return false;
    const held = this.held.get(session);
    return !!held && held.user === user.id && this.now() - held.lastUsed <= SESSION_IDLE_MS;
  }

  /** Called when an identity is forgotten: what was decrypted with it goes too. */
  onForget: () => void = () => {};

  /** Forgets a session's identity ("Lock", sign-out). */
  forgetSession(session: string | undefined): void {
    if (session && this.held.delete(session)) this.onForget();
  }

  /** Forgets every identity of a user (account disabled, deleted, password changed). */
  forgetUser(userId: number): void {
    for (const [k, v] of this.held) if (v.user === userId) this.held.delete(k);
    this.onForget();
  }

  private sweep(): void {
    const now = this.now();
    for (const [k, v] of this.held) if (now - v.lastUsed > SESSION_IDLE_MS) this.held.delete(k);
  }
}

/** /api/keys: the user's keys, and decrypting on the server for a session. */
export function keyRoutes(
  router: Router,
  ctx: Context,
  userOf: (req: Request) => User,
  sessionOf: (req: Request) => string | undefined,
): void {
  router.get("/api/keys", async (req) => {
    const user = userOf(req);
    const stored = await ctx.keys.stored(user);
    return {
      ...(stored.recipient ? { recipient: stored.recipient } : {}),
      ...(stored.identity ? { identity: Buffer.from(stored.identity).toString("base64") } : {}),
      ...(stored.createdAt ? { createdAt: stored.createdAt } : {}),
      ...(stored.changedAt ? { changedAt: stored.changedAt } : {}),
      serverSession: ctx.keys.hasSession(user, sessionOf(req)),
    };
  });

  router.put("/api/keys", async (req) => {
    const user = userOf(req);
    const body = await readJson<{ recipient?: unknown; identity?: unknown }>(req);
    const identity = typeof body.identity === "string" ? body.identity : "";
    if (!/^[A-Za-z0-9+/]+=*$/.test(identity))
      throw new HttpError(400, "identity: the encrypted key, in base64");
    await ctx.keys.save(user, String(body.recipient ?? "").trim(), Buffer.from(identity, "base64"));
    return { ok: true };
  });

  router.post("/api/keys/session", async (req) => {
    const user = userOf(req);
    const session = sessionOf(req);
    if (!session) throw new HttpError(401, "please sign in");
    const body = await readJson<{ identity?: unknown }>(req);
    await ctx.keys.openSession(user, session, String(body.identity ?? ""));
    return { ok: true, idleMinutes: SESSION_IDLE_MS / 60_000 };
  });

  router.delete("/api/keys/session", (req) => {
    userOf(req);
    ctx.keys.forgetSession(sessionOf(req));
    return { ok: true };
  });
}
