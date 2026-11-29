// Secrets the server must keep to work on its own, like a mail account's password for the
// scheduled sync (import passwords, by contrast, live only in memory). Encrypted with AES-256-GCM
// under a key in the config folder (secret.key, readable only by the server's user), stored in
// the state database, bound to what they are for. Never in the data folder, never sent back to
// a browser. An admin of the server can still read them: the web app says so.

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { State } from "./state.ts";

export const KEY_FILE = "secret.key";

export class Secrets {
  private readonly keyPath: string;
  private key: Buffer | undefined;
  private readonly state: State;

  constructor(configDir: string, state: State) {
    this.keyPath = join(configDir, KEY_FILE);
    this.state = state;
  }

  /** The key: made on first use, 32 random bytes, mode 0600. */
  private keyOf(): Buffer {
    if (this.key) return this.key;
    if (!existsSync(this.keyPath)) {
      mkdirSync(join(this.keyPath, ".."), { recursive: true });
      // Written whole to the side, then linked into place: a second process starting at the
      // same time either wins or finds the first one's whole key.
      const tmp = `${this.keyPath}.${process.pid}.${randomBytes(4).toString("hex")}`;
      writeFileSync(tmp, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600, flag: "wx" });
      try {
        linkSync(tmp, this.keyPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      } finally {
        unlinkSync(tmp);
      }
    }
    chmodSync(this.keyPath, 0o600);
    const key = Buffer.from(readFileSync(this.keyPath, "utf8").trim(), "base64");
    if (key.length !== 32) throw new Error(`${this.keyPath} is not a key of 32 bytes`);
    this.key = key;
    return key;
  }

  /** A key for one use, made from the server's key (the same for the same `label`). */
  derive(label: string): Uint8Array {
    return new Uint8Array(createHmac("sha256", this.keyOf()).update(`allod:${label}`).digest());
  }

  set(scope: string, value: string): void {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.keyOf(), iv);
    // The scope goes in as associated data: a secret copied to another scope doesn't open.
    cipher.setAAD(Buffer.from(scope, "utf8"));
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    const sealed = Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
    this.state.setSecret(scope, `v1:${sealed}`);
  }

  get(scope: string): string | undefined {
    const stored = this.state.secret(scope);
    if (!stored?.startsWith("v1:")) return undefined;
    const raw = Buffer.from(stored.slice(3), "base64");
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.keyOf(), raw.subarray(0, 12));
      decipher.setAAD(Buffer.from(scope, "utf8"));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    } catch {
      // A different key (the config folder was replaced): as if there were none.
      return undefined;
    }
  }

  has(scope: string): boolean {
    return this.state.secret(scope) !== undefined;
  }

  delete(scope: string): void {
    this.state.deleteSecret(scope);
  }
}
