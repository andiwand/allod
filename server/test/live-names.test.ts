// Someone writing in a document without an account is an animal no one else in it is.

import { expect, it } from "vitest";
import { ANIMALS, anonymousName } from "../src/live-docs.ts";

it("names a guest after an animal no one else in the document is", () => {
  const taken: string[] = [];
  for (let i = 0; i < ANIMALS.length; i++) taken.push(anonymousName(taken));
  expect(new Set(taken).size).toBe(ANIMALS.length);
  for (const name of taken) expect(name).toMatch(/^Anonymous [A-Z][a-z]+$/);
  // All taken: still one of its own.
  const more = anonymousName(taken);
  expect(taken).not.toContain(more);
  expect(more).toMatch(/^Anonymous [A-Z][a-z]+ \d+$/);
  // Someone's account name doesn't stand in the way.
  expect(anonymousName(["anna"])).toMatch(/^Anonymous /);
});
