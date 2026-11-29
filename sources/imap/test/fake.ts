// An IMAP server in memory, behind the same interface the sync uses (ImapSession), with ways to
// break: a wrong password, a connection that drops after some messages.

import type { ImapConnect, ImapFolder, ImapMeta, ImapSession, Login } from "../src/index.ts";
import { ImapError } from "../src/index.ts";

export interface FakeMessage {
  uid: number;
  bytes: Uint8Array;
  flags: Set<string>;
  internalDate: Date;
  labels?: Set<string>;
  modseq: bigint;
}

export interface FakeFolder extends ImapFolder {
  uidValidity: bigint;
  uidNext: number;
  messages: FakeMessage[];
}

export class FakeServer {
  password = "app-password";
  capabilities = new Set(["IMAP4REV1", "CONDSTORE"]);
  folders: FakeFolder[] = [];
  modseq = 1n;
  /** Bodies sent, all sessions together. */
  downloads = 0;
  /** UIDs the server sends no content for. */
  emptyBodies = new Set<number>();
  /** Drops the connection after this many more bodies (once). */
  dropAfter: number | undefined;
  logins = 0;

  folder(
    path: string,
    options: { delimiter?: string; flags?: string[]; specialUse?: string } = {},
  ): FakeFolder {
    let f = this.folders.find((x) => x.path === path);
    if (!f) {
      f = {
        path,
        delimiter: options.delimiter ?? "/",
        flags: new Set(options.flags ?? []),
        ...(options.specialUse ? { specialUse: options.specialUse } : {}),
        uidValidity: 1000n + BigInt(this.folders.length),
        uidNext: 1,
        messages: [],
      };
      this.folders.push(f);
    }
    return f;
  }

  deliver(path: string, bytes: Uint8Array, flags: string[] = [], labels?: string[]): FakeMessage {
    const f = this.folder(path);
    const m: FakeMessage = {
      uid: f.uidNext++,
      bytes,
      flags: new Set(flags),
      internalDate: new Date("2024-07-01T08:00:00Z"),
      modseq: ++this.modseq,
      ...(labels ? { labels: new Set(labels) } : {}),
    };
    f.messages.push(m);
    return m;
  }

  setFlags(path: string, uid: number, flags: string[], labels?: string[]): void {
    const m = this.folder(path).messages.find((x) => x.uid === uid);
    if (!m) throw new Error("no such message");
    m.flags = new Set(flags);
    if (labels) m.labels = new Set(labels);
    m.modseq = ++this.modseq;
  }

  connect: ImapConnect = async (login: Login) => {
    if (login.password !== this.password) {
      const e = new Error("Authentication failed") as Error & { authenticationFailed: boolean };
      e.authenticationFailed = true;
      throw e;
    }
    this.logins++;
    let open: FakeFolder | undefined;
    let closed = false;
    const alive = () => {
      if (closed) throw Object.assign(new Error("Connection closed"), { code: "NoConnection" });
    };
    const server = this;
    const range = (r: string, max: number): ((uid: number) => boolean) => {
      const [a, b] = r.split(":");
      const lo = Number(a);
      const hi = b === "*" ? Number.POSITIVE_INFINITY : Number(b ?? a);
      // "n:*" includes the last message even below n, as IMAP says.
      return (uid) => (uid >= lo && uid <= hi) || (b === "*" && uid === max);
    };
    const session: ImapSession = {
      capabilities: new Set(this.capabilities),
      async list() {
        alive();
        return server.folders.map(({ path, delimiter, flags, specialUse }) => ({
          path,
          delimiter,
          flags,
          ...(specialUse ? { specialUse } : {}),
        }));
      },
      async open(path) {
        alive();
        open = server.folders.find((f) => f.path === path);
        if (!open) throw new ImapError(`no folder ${path}`);
        let highest = 0n;
        for (const m of open.messages) if (m.modseq > highest) highest = m.modseq;
        return {
          uidValidity: open.uidValidity,
          uidNext: open.uidNext,
          exists: open.messages.length,
          ...(server.capabilities.has("CONDSTORE") ? { highestModseq: highest } : {}),
        };
      },
      async meta(r, options = {}) {
        alive();
        const box = open as FakeFolder;
        const max = box.messages.at(-1)?.uid ?? 0;
        const inRange = range(r, max);
        return box.messages
          .filter((m) => inRange(m.uid))
          .filter((m) => options.changedSince === undefined || m.modseq > options.changedSince)
          .map((m) => {
            const meta: ImapMeta = {
              uid: m.uid,
              flags: new Set(m.flags),
              size: m.bytes.length,
              internalDate: m.internalDate,
            };
            if (options.envelope !== false) {
              const id = /^message-id:\s*(<[^>]+>)/im.exec(
                Buffer.from(m.bytes).toString("latin1"),
              )?.[1];
              if (id) meta.messageId = id;
            }
            if (options.labels && m.labels) meta.labels = new Set(m.labels);
            return meta;
          });
      },
      async bodies(uids) {
        alive();
        const out = new Map<number, Uint8Array>();
        for (const uid of uids) {
          if (server.dropAfter !== undefined) {
            if (server.dropAfter === 0) {
              server.dropAfter = undefined;
              closed = true;
              throw Object.assign(new Error("Connection reset"), { code: "ECONNRESET" });
            }
            server.dropAfter--;
          }
          const m = (open as FakeFolder).messages.find((x) => x.uid === uid);
          if (m && !server.emptyBodies.has(uid)) {
            out.set(uid, m.bytes);
            server.downloads++;
          }
        }
        return out;
      },
      async close() {
        closed = true;
      },
    };
    return session;
  };
}
