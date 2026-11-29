// The device's keyring: after unlocking, the identity is kept in IndexedDB, encrypted with a
// non-extractable AES-GCM key kept there too. A reload doesn't ask again, the service worker
// can read it (to decrypt videos as they stream), and a copy of the stored database is of no use
// elsewhere (the AES key can't be taken out of this browser). Code running in the page can use
// it, as it can use any key it has.
//
// Forgotten on "Lock", on sign-out, after 12 hours without use, or with "Keep unlocked on this
// device" 30 days after unlocking. No Svelte here: the service worker imports this module.

const DB = "allod-keyring";
const STORE = "keys";
const ID = "device";
const CHANNEL = "allod-keyring";

export const IDLE_MS = 12 * 60 * 60_000;
export const KEEP_MS = 30 * 24 * 60 * 60_000;
/** Use is written down at most this often (each read would otherwise write). */
const TOUCH_MS = 60_000;

/** Where encrypted things are decrypted while unlocked. */
export type SealMode = "browser" | "server";

export interface KeyringState {
  /** The account it belongs to. */
  user: string;
  recipient: string;
  mode: SealMode;
  keep: boolean;
  unlockedAt: number;
  lastUsed: number;
  /** When it will be forgotten unless used (keep: fixed). */
  expiresAt: number;
}

interface Stored extends KeyringState {
  wrap: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  sealed: ArrayBuffer;
}

function expiresAt(s: Pick<KeyringState, "keep" | "unlockedAt" | "lastUsed">): number {
  return s.keep ? s.unlockedAt + KEEP_MS : s.lastUsed + IDLE_MS;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T> | undefined,
): Promise<T | undefined> {
  const db = await openDb();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = run(t.objectStore(STORE));
      t.oncomplete = () => resolve(req?.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

const load = () => tx<Stored>("readonly", (s) => s.get(ID) as IDBRequest<Stored>);

function publicState(s: Stored): KeyringState {
  return {
    user: s.user,
    recipient: s.recipient,
    mode: s.mode,
    keep: s.keep,
    unlockedAt: s.unlockedAt,
    lastUsed: s.lastUsed,
    expiresAt: expiresAt(s),
  };
}

/** Tells other tabs (and the page, from the service worker) that the keyring changed. */
function notify(): void {
  try {
    const ch = new BroadcastChannel(CHANNEL);
    ch.postMessage("changed");
    ch.close();
  } catch {}
}

/** Calls `listener` when another tab locks or unlocks. Returns a function to stop. */
export function onKeyringChange(listener: () => void): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  const ch = new BroadcastChannel(CHANNEL);
  ch.onmessage = () => listener();
  return () => ch.close();
}

/** Keeps the identity on this device, replacing what was there. */
export async function keepIdentity(input: {
  identity: string;
  user: string;
  recipient: string;
  mode: SealMode;
  keep: boolean;
}): Promise<KeyringState> {
  const wrap = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    wrap,
    new TextEncoder().encode(input.identity),
  );
  const now = Date.now();
  const stored: Stored = {
    user: input.user,
    recipient: input.recipient,
    mode: input.mode,
    keep: input.keep,
    unlockedAt: now,
    lastUsed: now,
    expiresAt: 0,
    wrap,
    iv,
    sealed,
  };
  stored.expiresAt = expiresAt(stored);
  await tx("readwrite", (s) => s.put(stored, ID));
  notify();
  return publicState(stored);
}

/** Forgets the identity on this device ("Lock"). */
export async function forgetIdentity(): Promise<void> {
  await tx("readwrite", (s) => s.delete(ID)).catch(() => undefined);
  notify();
}

/**
 * What the keyring holds (without the identity), or undefined if locked. Expired keys are
 * forgotten here. With `user`, a key of another account counts as none.
 */
export async function keyringState(user?: string): Promise<KeyringState | undefined> {
  let s: Stored | undefined;
  try {
    s = await load();
  } catch {
    return undefined;
  }
  if (!s) return undefined;
  if (expiresAt(s) <= Date.now()) {
    await forgetIdentity();
    return undefined;
  }
  if (user !== undefined && s.user !== user) return undefined;
  return publicState(s);
}

/** Changes where decrypting happens, without unlocking again. */
export async function setKeyringMode(mode: SealMode): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(STORE, "readwrite");
      const store = t.objectStore(STORE);
      const get = store.get(ID) as IDBRequest<Stored | undefined>;
      get.onsuccess = () => {
        if (get.result) store.put({ ...get.result, mode }, ID);
      };
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  } finally {
    db.close();
  }
  notify();
}

/**
 * The identity, if this device is unlocked (for `user`, if given). Counts as use: the 12 hours
 * start again.
 */
export async function readIdentity(user?: string): Promise<string | undefined> {
  let s: Stored | undefined;
  try {
    s = await load();
  } catch {
    return undefined;
  }
  if (!s) return undefined;
  const now = Date.now();
  if (expiresAt(s) <= now) {
    await forgetIdentity();
    return undefined;
  }
  if (user !== undefined && s.user !== user) return undefined;
  let identity: string;
  try {
    identity = new TextDecoder().decode(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv: s.iv }, s.wrap, s.sealed),
    );
  } catch {
    await forgetIdentity();
    return undefined;
  }
  if (now - s.lastUsed > TOUCH_MS) await touch(s.unlockedAt, now).catch(() => undefined);
  return identity;
}

/** Writes down a use, in one transaction: a key locked meanwhile stays locked. */
async function touch(unlockedAt: number, now: number): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(STORE, "readwrite");
      const store = t.objectStore(STORE);
      const get = store.get(ID) as IDBRequest<Stored | undefined>;
      get.onsuccess = () => {
        const current = get.result;
        if (!current || current.unlockedAt !== unlockedAt) return;
        const touched = { ...current, lastUsed: now };
        touched.expiresAt = expiresAt(touched);
        store.put(touched, ID);
      };
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}
