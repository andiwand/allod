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
