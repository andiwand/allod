import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Collections, itemName } from "../src/index.ts";

let root: string;
let c: Collections;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "allod-coll-"));
  c = new Collections(join(root, "calendar"), {
    ext: ".ics",
    meta: "calendar.toml",
    defaultName: "Calendar",
  });
});
afterEach(() => rm(root, { recursive: true, force: true }));

it("makes a first collection, and keeps items with etags and a ctag", async () => {
  const [first] = await c.list();
  expect(first).toMatchObject({ id: "Calendar", name: "Calendar", count: 0 });
  const put = await c.put("Calendar", "a.ics", "BEGIN:VCALENDAR\nEND:VCALENDAR\n", {
    ifNoneMatch: true,
  });
  expect(put.created).toBe(true);
  await expect(c.put("Calendar", "a.ics", "x", { ifNoneMatch: true })).rejects.toThrow(
    /there already/,
  );
  await expect(c.put("Calendar", "a.ics", "x", { ifMatch: '"old"' })).rejects.toThrow(
    /changed elsewhere/,
  );
  const after = await c.info("Calendar");
  expect(after.ctag).not.toBe(first?.ctag);
  const again = await c.put("Calendar", "a.ics", "BEGIN:VCALENDAR\nX\nEND:VCALENDAR\n", {
    ifMatch: put.etag,
  });
  expect(again.created).toBe(false);
  expect((await c.item("Calendar", "a.ics")).text).toContain("X");
  await c.delete("Calendar", "a.ics", { ifMatch: again.etag });
  expect(await c.items("Calendar")).toEqual([]);
  // Names and settings.
  const id = await c.create("Work", { color: "#3366cc" });
  expect(await c.info(id)).toMatchObject({ name: "Work", color: "#3366cc" });
  await expect(c.item("../x", "a.ics")).rejects.toThrow(/no such/);
  await expect(c.put("Calendar", "../a.ics", "x")).rejects.toThrow(/no such/);
  expect(itemName("abc/def@host", ".ics")).toBe("abc_def@host.ics");
});

it("tells what changed since a sync token, and starts over after changes made elsewhere", async () => {
  const [first] = await c.list();
  const id = first?.id as string;
  const t0 = await c.syncToken(id);
  await c.put(id, "a.ics", "BEGIN:VCALENDAR\nA\nEND:VCALENDAR\n");
  await c.put(id, "b.ics", "BEGIN:VCALENDAR\nB\nEND:VCALENDAR\n");
  const t1 = await c.syncToken(id);
  expect(await c.changesSince(id, t0)).toEqual({
    token: t1,
    changed: ["a.ics", "b.ics"],
    deleted: [],
  });
  await c.delete(id, "a.ics");
  await c.put(id, "b.ics", "BEGIN:VCALENDAR\nB2\nEND:VCALENDAR\n");
  const r = await c.changesSince(id, t1);
  expect(r.changed).toEqual(["b.ics"]);
  expect(r.deleted).toEqual(["a.ics"]);
  expect(await c.changesSince(id, r.token)).toEqual({ token: r.token, changed: [], deleted: [] });
  // Another program writes a file: old tokens are refused, a new one is given.
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(root, "calendar", id, "c.ics"), "BEGIN:VCALENDAR\nC\nEND:VCALENDAR\n");
  await expect(c.changesSince(id, r.token)).rejects.toThrow(/isn't known/);
  const fresh = await c.syncToken(id);
  expect(await c.changesSince(id, fresh)).toMatchObject({ changed: [], deleted: [] });
  await expect(c.changesSince(id, "nonsense")).rejects.toThrow(/isn't known/);
  // The log is hidden: not an item.
  expect((await c.items(id)).map((i) => i.name)).toEqual(["b.ics", "c.ics"]);
});

it("makes the first collection once, also when asked twice at the same moment", async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const fresh = new Collections(await mkdtemp(join(tmpdir(), "allod-first-")), {
    ext: ".ics",
    meta: "calendar.toml",
    defaultName: "Calendar",
  });
  const [a, b] = await Promise.all([fresh.list(), fresh.list()]);
  expect(a.map((c) => c.id)).toEqual(["Calendar"]);
  expect(b.map((c) => c.id)).toEqual(["Calendar"]);
});
