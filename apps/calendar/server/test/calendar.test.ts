// Calendars on disk: events made and changed, repetitions expanded, an .ics imported.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CalendarLibrary } from "../src/index.ts";

let root: string;
let cal: CalendarLibrary;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "allod-cal-"));
  cal = new CalendarLibrary(join(root, "calendar"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const GOOGLE = `BEGIN:VCALENDAR
PRODID:-//Google Inc//Google Calendar 70.9054//EN
VERSION:2.0
BEGIN:VTIMEZONE
TZID:Europe/Vienna
BEGIN:STANDARD
TZOFFSETFROM:+0200
TZOFFSETTO:+0100
TZNAME:CET
DTSTART:19701025T030000
RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU
END:STANDARD
BEGIN:DAYLIGHT
TZOFFSETFROM:+0100
TZOFFSETTO:+0200
TZNAME:CEST
DTSTART:19700329T020000
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU
END:DAYLIGHT
END:VTIMEZONE
BEGIN:VEVENT
UID:weekly@google.com
DTSTART;TZID=Europe/Vienna:20240506T090000
DTEND;TZID=Europe/Vienna:20240506T093000
RRULE:FREQ=WEEKLY;COUNT=4
SUMMARY:Stand-up
BEGIN:VALARM
ACTION:DISPLAY
TRIGGER:-PT10M
END:VALARM
END:VEVENT
BEGIN:VEVENT
UID:weekly@google.com
RECURRENCE-ID;TZID=Europe/Vienna:20240513T090000
DTSTART;TZID=Europe/Vienna:20240513T100000
DTEND;TZID=Europe/Vienna:20240513T103000
SUMMARY:Stand-up (moved)
END:VEVENT
BEGIN:VEVENT
UID:birthday@google.com
DTSTART;VALUE=DATE:20240510
DTEND;VALUE=DATE:20240511
SUMMARY:Ben's birthday
END:VEVENT
END:VCALENDAR
`;

it("imports a Google calendar, an event a file, and expands repetitions with their exceptions", async () => {
  const [first] = await cal.calendars();
  const r = await cal.importIcs(first?.id as string, GOOGLE);
  expect(r).toEqual({ added: 2, updated: 0 });
  const file = await readFile(join(root, "calendar", "Calendar", "weekly@google.com.ics"), "utf8");
  expect(file).toContain("BEGIN:VTIMEZONE");
  expect(file).toContain("BEGIN:VALARM");
  const may = await cal.occurrences("2024-05-01T00:00:00Z", "2024-06-01T00:00:00Z");
  expect(may.map((o) => [o.summary, o.start])).toEqual([
    ["Stand-up", "2024-05-06T07:00:00.000Z"],
    ["Ben's birthday", "2024-05-10"],
    ["Stand-up (moved)", "2024-05-13T08:00:00.000Z"],
    ["Stand-up", "2024-05-20T07:00:00.000Z"],
    ["Stand-up", "2024-05-27T07:00:00.000Z"],
  ]);
  expect(may[1]).toMatchObject({ allDay: true, end: "2024-05-11" });
  // Again: the same files, nothing doubled.
  expect(await cal.importIcs(first?.id as string, GOOGLE)).toEqual({ added: 0, updated: 2 });
});

it("makes and changes events, keeping what it doesn't know, one writer at a time", async () => {
  const [first] = await cal.calendars();
  const id = first?.id as string;
  const made = await cal.save(id, {
    summary: "Dentist",
    start: "2024-06-03T08:00:00.000Z",
    end: "2024-06-03T09:00:00.000Z",
    location: "Main street 1",
  });
  const ev = await cal.event(id, made.name);
  expect(ev).toMatchObject({ summary: "Dentist", location: "Main street 1", allDay: false });
  // Weekly from now on.
  const changed = await cal.save(
    id,
    { summary: "Dentist", start: ev.start, end: ev.end, rrule: "FREQ=WEEKLY;COUNT=2" },
    { name: made.name, etag: made.etag },
  );
  const june = await cal.occurrences("2024-06-01T00:00:00Z", "2024-07-01T00:00:00Z");
  expect(june.map((o) => o.start)).toEqual([
    "2024-06-03T08:00:00.000Z",
    "2024-06-10T08:00:00.000Z",
  ]);
  await expect(
    cal.save(
      id,
      { summary: "x", start: ev.start, end: ev.end },
      { name: made.name, etag: made.etag },
    ),
  ).rejects.toThrow(/changed elsewhere/);
  // All day.
  const day = await cal.save(id, {
    summary: "Holiday",
    start: "2024-08-01",
    end: "2024-08-03",
    allDay: true,
  });
  expect(await cal.event(id, day.name)).toMatchObject({
    allDay: true,
    start: "2024-08-01",
    end: "2024-08-03",
  });
  await cal.delete(id, changed.name, changed.etag);
  expect((await cal.occurrences("2024-06-01T00:00:00Z", "2024-07-01T00:00:00Z")).length).toBe(0);
});

it("keeps tasks: made, done and undone, due dates, open ones first", async () => {
  const [first] = await cal.calendars();
  const id = first?.id as string;
  const a = await cal.saveTask(id, { summary: "Pay rent", due: "2024-06-01" });
  await cal.saveTask(id, { summary: "Call plumber" });
  let tasks = await cal.tasks();
  expect(tasks.map((t) => [t.summary, t.due, t.completed])).toEqual([
    ["Pay rent", "2024-06-01", false],
    ["Call plumber", undefined, false],
  ]);
  const done = await cal.saveTask(id, { summary: "Pay rent", completed: true }, a);
  tasks = await cal.tasks();
  expect(tasks.map((t) => [t.summary, t.completed])).toEqual([
    ["Call plumber", false],
    ["Pay rent", true],
  ]);
  const text = await readFile(join(root, "calendar", id, a.name), "utf8");
  expect(text).toContain("STATUS:COMPLETED");
  await cal.saveTask(id, { summary: "Pay rent", completed: false }, done);
  expect((await cal.tasks()).every((t) => !t.completed)).toBe(true);
  // Tasks aren't events.
  expect(await cal.occurrences("2024-01-01T00:00:00Z", "2025-01-01T00:00:00Z")).toEqual([]);
});
