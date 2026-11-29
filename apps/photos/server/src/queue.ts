// Changes to a library, one at a time: an import, a folder being read, the app's edits (a date,
// a stack, a deletion) and tagging never interleave half-way. Re-entrant: a change that makes
// another change inside it doesn't wait for itself.

import { AsyncLocalStorage } from "node:async_hooks";

export class WriteQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly held = new AsyncLocalStorage<WriteQueue>();

  run<T>(work: () => Promise<T>): Promise<T> {
    if (this.held.getStore() === this) return work();
    const go = () => this.held.run(this, work);
    const run = this.tail.then(go, go);
    this.tail = run.catch(() => {});
    return run;
  }
}
