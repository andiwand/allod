// Documents people write in together. The server keeps the document open (OpenDocument.core
// orders and merges the edits), sends each edit to everyone in it, and writes the file soon after
// it changed: the file stays the truth. A page talks through the app around it: its edits come as
// POSTs, what the others do goes out as server-sent events. See "Writing together" in
// spec/documents.md.

import { randomBytes } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname } from "node:path";
import { Readable } from "node:stream";
import {
  DocumentError,
  type DocumentRenderer,
  EditRefused,
  type LiveDocument,
  type Transaction,
} from "@allod/documents-server";
import type { FileSpace } from "@allod/files-server";
import { HttpError, type Request, type Router, readJson } from "./http.ts";

/** The file a session is about, as the place of whoever opened it first sees it. */
export interface LiveFile {
  space: FileSpace;
  path: string;
  name: string;
  /** Called when they are done, if the file was written. */
  changed: () => void;
}

/** Someone coming in. */
export interface Joining {
  /** Someone with an account; without one, an animal no one else in the document has now. */
  name?: string;
  /** Whether they may (still) change the file; asked again and again. */
  allowed: () => Promise<boolean>;
}

interface Person extends Joining {
  name: string;
  key: string;
  client: number;
  color: string;
  stream?: ServerResponse;
  /** When the stream ended (or they came, before it began). */
  away: number;
  /** The last change of theirs that was answered, and the answer if it was a no. */
  answered: number;
  refusal?: Message;
  presence?: Message;
}

type Message = Record<string, unknown>;

interface Session {
  file: LiveFile;
  id: string;
  doc: LiveDocument;
  people: Map<string, Person>;
  clients: number;
  revision: number;
  saved: number;
  /** The file's size and date as this session knows it. */
  seen: string;
  /** The accepted changes, for those who were away for a moment. */
  log: { revision: number; client: number; id: number; ops: unknown[] }[];
  /** One thing at a time: what is sent out stays in order. */
  tail: Promise<unknown>;
  timer?: NodeJS.Timeout;
  ended: boolean;
}

/** What someone without an account is called, as in "Anonymous Squirrel". */
export const ANIMALS = [
  ...["Badger", "Beaver", "Bison", "Capybara", "Chameleon", "Cheetah", "Chinchilla", "Coyote"],
  ...["Dolphin", "Dormouse", "Elk", "Ferret", "Flamingo", "Fox", "Gecko", "Giraffe", "Hedgehog"],
  ...["Heron", "Ibex", "Iguana", "Kangaroo", "Kingfisher", "Koala", "Lemur", "Lynx", "Manatee"],
  ...["Marmot", "Meerkat", "Mink", "Moose", "Narwhal", "Ocelot", "Octopus", "Otter", "Owl"],
  ...["Panda", "Pangolin", "Pelican", "Penguin", "Platypus", "Puffin", "Quokka", "Raccoon"],
  ...["Raven", "Salamander", "Seal", "Sloth", "Squirrel", "Stork", "Tapir", "Tortoise", "Walrus"],
  ...["Wolf", "Wombat", "Yak", "Zebra"],
];

/** An animal name none of `taken` has; with all taken, one with a number. */
export function anonymousName(taken: Iterable<string>): string {
  const used = new Set(taken);
  const free = ANIMALS.map((a) => `Anonymous ${a}`).filter((n) => !used.has(n));
  if (free.length) return free[Math.floor(Math.random() * free.length)] as string;
  for (let n = 2; ; n++) {
    const name = `Anonymous ${ANIMALS[n % ANIMALS.length]} ${n}`;
    if (!used.has(name)) return name;
  }
}

const COLORS = ["#d93025", "#1a73e8", "#188038", "#e37400", "#9334e6", "#007b83", "#c2185b"];
const MAX_FILE = 200 * 1024 * 1024;
const LOG = 1000;
/** People at once in one document, and documents at once. */
const MAX_PEOPLE = 50;
const MAX_SESSIONS = 100;
/** How long someone may be gone (a dropped connection, a reload) before they count as left. */
const AWAY_MS = 30_000;

const print = async (abs: string) => {
  const s = await stat(abs).catch(() => undefined);
  return s ? `${s.size}:${s.mtimeMs}` : "";
};

export class LiveDocs {
  private readonly sessions = new Map<string, Promise<Session>>();
  private readonly documents: DocumentRenderer;
  private readonly log: (line: string) => void;
  private readonly saveMs: number;
  private readonly beat: NodeJS.Timeout;

  constructor(
    documents: DocumentRenderer,
    log: (line: string) => void,
    options: { saveMs?: number } = {},
  ) {
    this.documents = documents;
    this.log = log;
    this.saveMs = options.saveMs ?? 2000;
    this.beat = setInterval(() => void this.tidy(), 15_000);
    this.beat.unref();
  }

  private run<T>(s: Session, work: () => Promise<T>): Promise<T> {
    const done = s.tail.then(work);
    s.tail = done.catch(() => {});
    return done;
  }

  /** Opens the document for someone to write in: its page as it is now, with their key in it. */
  async join(file: LiveFile, who: Joining): Promise<string> {
    const abs = await file.space.file(file.path);
    const id = await realpath(abs);
    for (;;) {
      let open = this.sessions.get(id);
      if (!open) {
        if (this.sessions.size >= MAX_SESSIONS)
          throw new DocumentError("too many documents are being edited; try again later");
        open = this.open(id, file);
        this.sessions.set(id, open);
        open.catch(() => this.sessions.delete(id));
      }
      const s = await open;
      const html = await this.run(s, async () => {
        if (s.ended) return undefined;
        // Changed by something else while nobody wrote in it: read again.
        if (s.revision === s.saved && (await print(id)) !== s.seen) {
          await this.end(s, { type: "reload" });
          return undefined;
        }
        if (s.people.size >= MAX_PEOPLE)
          throw new DocumentError("too many people are in this document");
        const client = ++s.clients;
        const person: Person = {
          ...who,
          name: who.name ?? anonymousName([...s.people.values()].map((p) => p.name)),
          key: randomBytes(24).toString("base64url"),
          client,
          color: COLORS[(client - 1) % COLORS.length] as string,
          away: Date.now(),
          answered: 0,
        };
        const page = await s.doc.page({ key: person.key, client });
        s.people.set(person.key, person);
        return page.html;
      });
      if (html !== undefined) return html;
    }
  }

  /** Writes what was edited of a file, so it is read as it is now. */
  async flush(abs: string): Promise<void> {
    if (!this.sessions.size) return;
    const s = await this.sessions.get(await realpath(abs))?.catch(() => undefined);
    if (s) await this.run(s, () => this.save(s));
  }

  private async open(id: string, file: LiveFile): Promise<Session> {
    if ((await stat(id)).size > MAX_FILE) throw new DocumentError("this file is too big to edit");
    const seen = await print(id);
    const doc = await this.documents.live(new Uint8Array(await readFile(id)), file.name);
    return {
      file,
      id,
      doc,
      seen,
      people: new Map(),
      clients: 0,
      revision: 0,
      saved: 0,
      log: [],
      tail: Promise.resolve(),
      ended: false,
    };
  }

  private async find(key: string): Promise<{ s: Session; p: Person }> {
    for (const open of this.sessions.values()) {
      const s = await open.catch(() => undefined);
      const p = s?.people.get(key);
      if (!s || !p || s.ended) continue;
      if (!(await p.allowed().catch(() => false))) {
        this.leave(s, p, { type: "denied" });
        throw new HttpError(403, "you can't change this document any more");
      }
      return { s, p };
    }
    throw new HttpError(410, "this document was closed; open it again");
  }

  private send(p: Person, message: Message): void {
    if (!p.stream) return;
    const id = typeof message.revision === "number" ? `id: ${message.revision}\n` : "";
    p.stream.write(`${id}data: ${JSON.stringify(message)}\n\n`);
  }

  private others(s: Session, p: Person | undefined, message: Message): void {
    for (const o of s.people.values()) if (o !== p) this.send(o, message);
  }

  /** Who is here, to everyone. */
  private people(s: Session): void {
    const people = [...s.people.values()]
      .filter((p) => p.stream)
      .map(({ client, name, color }) => ({ client, name, color }));
    this.others(s, undefined, { type: "people", people });
  }

  private leave(s: Session, p: Person, last?: Message): void {
    if (!s.people.delete(p.key)) return;
    if (last) this.send(p, last);
    p.stream?.end();
    this.others(s, p, { type: "presence", client: p.client, selection: null });
    this.people(s);
  }

  /** Someone's stream: what they missed since revision `from`, then what happens. */
  async stream(req: Request, key: string, from: number): Promise<void> {
    const { s, p } = await this.find(key);
    await this.run(s, async () => {
      const res = req.res;
      if (s.ended || res.destroyed) return;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        // Proxies pass it on at once.
        "x-accel-buffering": "no",
      });
      p.stream?.end();
      p.stream = res;
      res.on("close", () => {
        if (p.stream !== res) return;
        delete p.stream;
        p.away = Date.now();
        if (!s.ended) this.people(s);
      });
      const oldest = s.log[0]?.revision ?? s.revision + 1;
      if (from < s.revision && oldest > from + 1) {
        this.leave(s, p, { type: "reload" });
        return;
      }
      for (const e of s.log) if (e.revision > from) this.send(p, this.told(p, e));
      if (p.refusal) this.send(p, p.refusal);
      for (const o of s.people.values()) if (o !== p && o.presence) this.send(p, o.presence);
      this.send(p, s.saved === s.revision ? { type: "saved" } : { type: "saving" });
      this.people(s);
    });
  }

  /** A change as one of them hears of it: their own is an answer. */
  private told(p: Person, e: Session["log"][number]): Message {
    return e.client === p.client
      ? { type: "ack", id: e.id, revision: e.revision }
      : { type: "transaction", revision: e.revision, client: e.client, ops: e.ops };
  }

  /** What a page says: a change, or where its reader is. Answered on the stream. */
  async receive(key: string, message: Message): Promise<void> {
    const { s, p } = await this.find(key);
    await this.run(s, async () => {
      if (s.ended) throw new HttpError(410, "this document was closed; open it again");
      if (message.type === "leave") {
        this.leave(s, p);
        await this.save(s);
        return;
      }
      if (message.type === "presence") {
        p.presence = {
          type: "presence",
          client: p.client,
          name: p.name,
          color: p.color,
          seq: message.seq,
          base: message.base,
          selection: message.selection ?? null,
        };
        this.others(s, p, p.presence);
        return;
      }
      if (message.type !== "transaction" || !Array.isArray(message.ops))
        throw new HttpError(400, "not a change");
      const id = Number(message.id);
      // Sent again after a dropped connection: answered already.
      if (id <= p.answered) {
        const e = s.log.find((x) => x.client === p.client && x.id === id);
        if (e) this.send(p, this.told(p, e));
        else if (p.refusal?.id === id) this.send(p, p.refusal);
        return;
      }
      const transaction: Transaction = {
        client: p.client,
        id,
        base: Number(message.base),
        version: Number(message.version),
        ops: message.ops,
      };
      try {
        const done = await s.doc.apply(transaction);
        const entry = { revision: done.revision, client: p.client, id, ops: done.ops };
        s.revision = done.revision;
        s.log.push(entry);
        if (s.log.length > LOG) s.log.shift();
        delete p.refusal;
        for (const o of s.people.values()) this.send(o, this.told(o, entry));
        this.others(s, undefined, { type: "saving" });
        this.later(s, this.saveMs);
      } catch (error) {
        if (!(error instanceof EditRefused)) throw error;
        p.refusal = { type: "refuse", id, reason: error.message };
        this.send(p, p.refusal);
      }
      p.answered = id;
    });
  }

  private later(s: Session, ms: number): void {
    s.timer ??= setTimeout(() => {
      delete s.timer;
      void this.run(s, () => this.save(s)).catch(() => {});
    }, ms);
  }

  /** Writes the file if it changed here; false if it couldn't be written. */
  private async save(s: Session): Promise<boolean> {
    if (s.ended || s.saved === s.revision) return true;
    const revision = s.revision;
    try {
      const bytes = Buffer.from(await s.doc.save());
      const { space, path } = s.file;
      if ((await print(s.id)) !== s.seen) {
        // Changed, moved or deleted by something else meanwhile: neither is lost.
        const name = await this.beside(s.file, bytes);
        s.saved = revision;
        await this.end(s, { type: "reload", copy: name });
        return true;
      }
      await space.write(path, Readable.from([bytes]), { overwrite: true });
      s.seen = await print(s.id);
      s.saved = revision;
      this.others(s, undefined, { type: "saved" });
      return true;
    } catch (error) {
      this.log(`saving ${s.id}: ${(error as Error).message}`);
      this.others(s, undefined, { type: "unsaved" });
      this.later(s, 10_000);
      return false;
    }
  }

  /** Writes what was edited next to the file, under a free name. */
  private async beside(file: LiveFile, bytes: Buffer): Promise<string> {
    const ext = extname(file.path);
    const stem = file.path.slice(0, file.path.length - ext.length);
    for (let n = 1; ; n++) {
      const path = `${stem} (edited${n > 1 ? ` ${n}` : ""})${ext}`;
      try {
        await file.space.write(path, Readable.from([bytes]));
        return path.split("/").at(-1) as string;
      } catch (error) {
        if ((error as { status?: number }).status !== 412 || n > 100) throw error;
      }
    }
  }

  private async end(s: Session, last?: Message): Promise<void> {
    if (s.ended) return;
    s.ended = true;
    clearTimeout(s.timer);
    this.sessions.delete(s.id);
    for (const p of s.people.values()) {
      if (last) this.send(p, last);
      p.stream?.end();
    }
    s.people.clear();
    if (s.revision > 0) s.file.changed();
    await s.doc.close();
  }

  /** Keeps streams alive, lets go of who left, and closes documents nobody is in. */
  private async tidy(): Promise<void> {
    for (const open of this.sessions.values()) {
      const s = await open.catch(() => undefined);
      if (!s) continue;
      for (const p of [...s.people.values()]) {
        if (!p.stream) {
          if (Date.now() - p.away > AWAY_MS) this.leave(s, p);
        } else if (!(await p.allowed().catch(() => false))) this.leave(s, p, { type: "denied" });
        else p.stream.write(": here\n\n");
      }
      if (!s.people.size)
        await this.run(s, async () => {
          if (!s.people.size && (await this.save(s))) await this.end(s);
        }).catch((e: Error) => this.log(`closing ${s.id}: ${e.message}`));
    }
  }

  /** Writes everything and closes (the server stops). */
  async close(): Promise<void> {
    clearInterval(this.beat);
    for (const open of [...this.sessions.values()]) {
      const s = await open.catch(() => undefined);
      if (s)
        await this.run(s, async () => {
          await this.save(s);
          await this.end(s);
        }).catch((e: Error) => this.log(`closing ${s.id}: ${e.message}`));
    }
  }
}

/** The key of a page is what lets it in (random, only in that page); its rights are asked again. */
export function liveRoutes(router: Router, live: LiveDocs): void {
  router.get("/api/live/:key", async (req) => {
    const last = req.raw.headers["last-event-id"] ?? req.query.get("from");
    await live.stream(req, req.params.key ?? "", Number(last) || 0);
  });
  router.post("/api/live/:key", async (req) => {
    const message = await readJson<Message>(req, 32 * 1024 * 1024);
    await live.receive(req.params.key ?? "", message);
    return { ok: true };
  });
}
