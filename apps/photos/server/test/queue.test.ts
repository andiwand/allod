import { expect, it } from "vitest";
import { WriteQueue } from "../src/queue.ts";

it("runs changes one at a time, and a change inside a change at once", async () => {
  const q = new WriteQueue();
  const log: string[] = [];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const a = q.run(async () => {
    log.push("a start");
    await sleep(20);
    // Inside: doesn't wait for itself.
    await q.run(async () => log.push("a inner"));
    log.push("a end");
  });
  const b = q.run(async () => {
    log.push("b");
  });
  const c = q.run(async () => {
    throw new Error("c fails");
  });
  const d = q.run(async () => log.push("d"));
  await Promise.all([a, b, c.catch(() => {}), d]);
  expect(log).toEqual(["a start", "a inner", "a end", "b", "d"]);
});
