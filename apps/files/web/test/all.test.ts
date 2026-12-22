// "All files" in the browser: encrypted files put in among the plain ones.

import { expect, it } from "vitest";
import {
  compare,
  countLabels,
  distinct,
  type Facts,
  matches,
  merge,
  sealedAbove,
} from "../src/all.ts";

const f = (name: string, day: number, labels: string[] = []): Facts => ({
  name,
  size: day,
  modified: new Date(day * 86_400_000).toISOString(),
  added: new Date(day * 86_400_000).toISOString(),
  labels,
});

it("puts encrypted files where they belong, and lets those past the loaded page wait", () => {
  const plain = [f("d", 9), f("c", 5)];
  const sealed = [f("old", 1), f("mid", 7), f("new", 10)];
  const by = compare("modified");
  expect(merge(plain, sealed, by, false).map((x) => x.name)).toEqual([
    "new",
    "d",
    "mid",
    "c",
    "old",
  ]);
  expect(merge(plain, sealed, by, true).map((x) => x.name)).toEqual(["new", "d", "mid", "c"]);
  expect(merge([], sealed, by, false).map((x) => x.name)).toEqual(["new", "mid", "old"]);
});

it("narrows by every label, the kind and all words", () => {
  const bill = f("Dentist.pdf", 1, ["Tax", "2024"]);
  const yes = { labels: ["tax"], kind: "document", words: "dent 2024" } as const;
  expect(matches(bill, yes)).toBe(true);
  expect(matches(bill, { ...yes, labels: ["tax", "home"] })).toBe(false);
  expect(matches(bill, { ...yes, kind: "picture" })).toBe(false);
  expect(matches(bill, { ...yes, words: "dent 2023" })).toBe(false);
});

it("counts labels of both, upper and lower case the same", () => {
  expect(countLabels([{ name: "Tax", count: 2 }], [["tax", "home"]])).toEqual([
    { name: "Tax", count: 3 },
    { name: "home", count: 1 },
  ]);
});

it("takes a label two folders have once", () => {
  expect(distinct(["Ärzte", "tax", "ärzte", "Tax"])).toEqual(["Ärzte", "tax"]);
});

it("finds the encrypted folders above a file", () => {
  const line = { id: "x", k: "k", n: "n", dir: true };
  expect(sealedAbove("a/x/b.age", { "a/x": line })).toEqual([line]);
  expect(sealedAbove("b.age", { "a/x": line })).toEqual([]);
});
