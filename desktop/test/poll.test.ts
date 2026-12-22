import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { poll } from "../src/poll.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("tells the answer once, and asks no more", async () => {
  const answers = [undefined, undefined, "connected"];
  const ask = vi.fn(async () => {
    if (answers.length === 0) throw new Error("the code ran out");
    return answers.shift();
  });
  const [onanswer, onerror] = [vi.fn(), vi.fn()];
  poll(ask, onanswer, onerror, 10);
  await vi.advanceTimersByTimeAsync(200);
  expect(ask).toHaveBeenCalledTimes(3);
  expect(onanswer.mock.calls).toEqual([["connected"]]);
  expect(onerror).not.toHaveBeenCalled();
});

it("asks one question at a time, however long it takes", async () => {
  // The first answer is slow (the keychain asks the user); a second question would find nothing.
  const ask = vi.fn(async () => {
    await new Promise((r) => setTimeout(r, 100));
    return "connected";
  });
  const onanswer = vi.fn();
  poll(ask, onanswer, vi.fn(), 10);
  await vi.advanceTimersByTimeAsync(500);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(onanswer).toHaveBeenCalledTimes(1);
});

it("says why asking failed, and nothing once stopped", async () => {
  const fail = async () => {
    throw new Error("no server");
  };
  const onerror = vi.fn();
  poll(fail, vi.fn(), onerror, 10);
  await vi.advanceTimersByTimeAsync(100);
  expect(onerror).toHaveBeenCalledTimes(1);

  const late = vi.fn();
  const slow = async () => {
    await new Promise((r) => setTimeout(r, 50));
    return "connected";
  };
  const stop = poll(slow, late, late, 10);
  await vi.advanceTimersByTimeAsync(20);
  stop();
  await vi.advanceTimersByTimeAsync(200);
  expect(late).not.toHaveBeenCalled();
});
