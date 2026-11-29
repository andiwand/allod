// The web app's encryption state, for the shell and the apps: whether the account has keys,
// whether this device is unlocked, and where decrypting happens. The apps use:
//
//   seal.locked / seal.setUp / seal.mode / seal.recipient   reactive state
//   sealIdentity()       the identity while unlocked in the browser (undefined otherwise)
//   requireUnlock()      asks to unlock if needed; resolves true once unlocked
//   ensureServerSession() gives the server the key again after its 30 minutes ran out
//
// See spec/encryption.md ("Keys", "Decrypting in the browser or on the server").

import {
  keyPairFromWords,
  lockIdentity,
  recipientOf,
  SealError,
  unlockIdentity,
} from "@allod/seal";
import { del, get, post, put } from "../api.ts";
import {
  forgetIdentity,
  keepIdentity,
  keyringState,
  onKeyringChange,
  readIdentity,
  type SealMode,
  setKeyringMode,
} from "./keyring.ts";

export type { SealMode } from "./keyring.ts";

interface ServerKeys {
  recipient?: string;
  identity?: string;
  createdAt?: string;
  changedAt?: string;
  serverSession: boolean;
}

const MODE_KEY = "allod-seal-mode";

/** The device's choice, remembered: decrypt in the browser (default) or on the server. */
export function preferredMode(): SealMode {
  try {
    return localStorage.getItem(MODE_KEY) === "server" ? "server" : "browser";
  } catch {
    return "browser";
  }
}

export const seal = $state({
  /** Loaded from the server and the device. */
  ready: false,
  /** The account has keys. */
  setUp: false,
  /** Not unlocked on this device (also true when not set up). */
  locked: true,
  mode: preferredMode() as SealMode,
  keep: false,
  /** The account's public key (age1pq1…), to encrypt for. */
  recipient: undefined as string | undefined,
  createdAt: undefined as string | undefined,
  changedAt: undefined as string | undefined,
  /** The server holds the key for this session (decrypting on the server). */
  serverSession: false,
  /** The unlock dialog is open (the shell shows it). */
  asking: false,
});

let username = "";
let waiting: ((ok: boolean) => void)[] = [];
/** Other tabs, and the 12 hours running out, are watched once per page. */
let watching = false;

const decode = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const encode = (bytes: Uint8Array) => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};

/** Reads the state for a signed-in user; call on sign-in. */
export async function loadSeal(user: string): Promise<void> {
  username = user;
  const keys = await get<ServerKeys>("/api/keys");
  seal.setUp = !!keys.recipient;
  seal.recipient = keys.recipient;
  seal.createdAt = keys.createdAt;
  seal.changedAt = keys.changedAt;
  seal.serverSession = keys.serverSession;
  await refreshDevice();
  seal.ready = true;
  if (!watching) {
    watching = true;
    onKeyringChange(() => void refreshDevice());
    setInterval(() => void refreshDevice(), 60_000);
  }
}

/** Reads the device's keyring again (another tab, or 12 hours passed). */
async function refreshDevice(): Promise<void> {
  const state = seal.setUp ? await keyringState(username) : undefined;
  const ok = !!state && state.recipient === seal.recipient;
  if (state && !ok) await forgetIdentity();
  seal.locked = !ok;
  if (state && ok) {
    seal.mode = state.mode;
    seal.keep = state.keep;
  }
  if (!seal.locked) settle(true);
  // Decrypting on the server: its 30 minutes may have run out while this device stayed
  // unlocked; it gets the key again.
  if (!seal.locked && seal.mode === "server") {
    const keys = await get<ServerKeys>("/api/keys").catch(() => undefined);
    seal.serverSession = !!keys?.serverSession;
    if (!seal.serverSession) await ensureServerSession().catch(() => {});
  }
}

/** Whether encrypted things are decrypted on the server now (else in the browser). */
export function decryptsOnServer(): boolean {
  return !seal.locked && seal.mode === "server" && seal.serverSession;
}

function settle(ok: boolean) {
  const list = waiting;
  waiting = [];
  for (const w of list) w(ok);
}

/** Opens the unlock dialog if locked; resolves true once unlocked, false if closed. */
export function requireUnlock(): Promise<boolean> {
  if (!seal.setUp) return Promise.resolve(false);
  if (!seal.locked) return Promise.resolve(true);
  seal.asking = true;
  return new Promise((resolve) => waiting.push(resolve));
}

/** The unlock dialog was closed without unlocking. */
export function unlockCancelled(): void {
  seal.asking = false;
  if (seal.locked) settle(false);
}

/** The identity while this device is unlocked, else undefined. Counts as use. */
export async function sealIdentity(): Promise<string | undefined> {
  if (seal.locked) return undefined;
  const identity = await readIdentity(username);
  if (!identity) await refreshDevice();
  return identity;
}

async function unlockWith(identity: string, options: { mode: SealMode; keep: boolean }) {
  const recipient = seal.recipient;
  if (!recipient) throw new SealError("setup", "Encryption isn't set up for this account yet.");
  if (options.mode === "server") {
    await post("/api/keys/session", { identity });
    seal.serverSession = true;
  } else if (seal.serverSession) {
    await del("/api/keys/session").catch(() => {});
    seal.serverSession = false;
  }
  await keepIdentity({
    identity,
    user: username,
    recipient,
    mode: options.mode,
    keep: options.keep,
  });
  try {
    localStorage.setItem(MODE_KEY, options.mode);
  } catch {}
  seal.mode = options.mode;
  seal.keep = options.keep;
  seal.locked = false;
  seal.asking = false;
  settle(true);
}

/** Unlocks with the passphrase (scrypt: takes a second or two). */
export async function unlockWithPassphrase(
  passphrase: string,
  options: { mode: SealMode; keep: boolean },
): Promise<void> {
  const keys = await get<ServerKeys>("/api/keys");
  if (!keys.identity) throw new SealError("setup", "Encryption isn't set up for this account yet.");
  const identity = await unlockIdentity(decode(keys.identity), passphrase);
  await unlockWith(identity, options);
}

/** Unlocks with the recovery words (when the passphrase is forgotten). */
export async function unlockWithWords(
  words: string,
  options: { mode: SealMode; keep: boolean },
): Promise<void> {
  const pair = await keyPairFromWords(words);
  if (pair.recipient !== seal.recipient)
    throw new SealError(
      "words",
      "These are recovery words, but for another key than this account's.",
    );
  await unlockWith(pair.identity, options);
}

/** Whether recovery words are this account's (they are checked on the device only). */
export async function wordsMatch(words: string): Promise<boolean> {
  return (await keyPairFromWords(words)).recipient === seal.recipient;
}

/** Locks: forgets the key on this device and on the server. */
export async function lockSeal(): Promise<void> {
  await forgetIdentity();
  if (seal.serverSession) await del("/api/keys/session").catch(() => {});
  seal.serverSession = false;
  seal.locked = true;
}

/** Signed out: lock, and forget whose it was. */
export async function resetSeal(): Promise<void> {
  await forgetIdentity();
  username = "";
  seal.setUp = false;
  seal.locked = true;
  seal.recipient = undefined;
  seal.serverSession = false;
  seal.ready = false;
  seal.asking = false;
  settle(false);
}

/** Switches between decrypting in the browser and on the server while unlocked. */
export async function setSealMode(mode: SealMode): Promise<void> {
  const identity = await sealIdentity();
  if (!identity) throw new SealError("locked", "Unlock first.");
  if (mode === "server") {
    await post("/api/keys/session", { identity });
    seal.serverSession = true;
  } else {
    await del("/api/keys/session");
    seal.serverSession = false;
  }
  await setKeyringMode(mode);
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {}
  seal.mode = mode;
}

/**
 * In server mode: gives the server the key again if its 30 minutes without use ran out.
 * Call it when a request answers that the server has no key.
 */
export async function ensureServerSession(): Promise<boolean> {
  if (seal.mode !== "server") return false;
  const identity = await sealIdentity();
  if (!identity) return false;
  await post("/api/keys/session", { identity });
  seal.serverSession = true;
  return true;
}

/**
 * Turns encryption on: the key pair from the recovery words, locked with the passphrase, all
 * made here; the server gets the public key and the locked identity. Unlocks this device.
 */
export async function setUpSeal(words: string, passphrase: string): Promise<void> {
  const pair = await keyPairFromWords(words);
  const locked = await lockIdentity(pair.identity, passphrase);
  await put("/api/keys", { recipient: pair.recipient, identity: encode(locked) });
  seal.setUp = true;
  seal.recipient = pair.recipient;
  seal.createdAt = seal.changedAt = new Date().toISOString();
  await unlockWith(pair.identity, { mode: "browser", keep: false });
}

/** A new passphrase (this device must be unlocked). The public key stays. */
export async function changePassphrase(passphrase: string): Promise<void> {
  const identity = await sealIdentity();
  if (!identity) throw new SealError("locked", "Unlock first.");
  const recipient = await recipientOf(identity);
  const locked = await lockIdentity(identity, passphrase);
  await put("/api/keys", { recipient, identity: encode(locked) });
  seal.changedAt = new Date().toISOString();
}
