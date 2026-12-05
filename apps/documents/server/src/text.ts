// Documents' text for search, read in a worker thread: one document at a time, none for longer
// than a time limit (the worker is then stopped and a new one started for the next).

import { Worker } from "node:worker_threads";

/** A document that takes longer than this is left without its text. */
const TIME_LIMIT_MS = 60_000;

export class TextReader {
  private worker: Worker | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private next = 0;
  private readonly timeLimitMs: number;

  constructor(options: { timeLimitMs?: number } = {}) {
    this.timeLimitMs = options.timeLimitMs ?? TIME_LIMIT_MS;
  }

  private start(): Worker {
    if (!this.worker) {
      const worker = new Worker(new URL("./text-worker.ts", import.meta.url));
      // Waiting for nothing to read doesn't keep the process alive.
      worker.unref();
      worker.on("error", () => {
        if (this.worker === worker) this.worker = undefined;
      });
      worker.on("exit", () => {
        if (this.worker === worker) this.worker = undefined;
      });
      this.worker = worker;
    }
    return this.worker;
  }

  /** The text of a document, or undefined (locked, unreadable, or too slow to read). */
  text(bytes: Uint8Array, name: string): Promise<string | undefined> {
    const run = this.queue.then(() => this.read(bytes, name));
    this.queue = run.catch(() => {});
    return run;
  }

  private read(bytes: Uint8Array, name: string): Promise<string | undefined> {
    const worker = this.start();
    const id = ++this.next;
    return new Promise((resolve) => {
      const done = (text: string | undefined) => {
        clearTimeout(timer);
        worker.off("message", onMessage);
        worker.off("exit", onExit);
        resolve(text);
      };
      const onMessage = (m: { id: number; text?: string }) => {
        if (m.id === id) done(m.text);
      };
      const onExit = () => done(undefined);
      const timer = setTimeout(() => {
        // Stuck on this one: it goes without text, the next gets a fresh worker.
        if (this.worker === worker) this.worker = undefined;
        void worker.terminate();
        done(undefined);
      }, this.timeLimitMs);
      worker.on("message", onMessage);
      worker.on("exit", onExit);
      worker.postMessage({ id, bytes, name });
    });
  }

  async close(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    await worker?.terminate();
  }
}
