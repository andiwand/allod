// Calendars on disk: a folder per calendar (its name and colour in calendar.toml), an .ics file
// per event or task with everything about it (its repetitions and their exceptions, the time
// zones it uses), as CalDAV servers keep them. Read and written with ical.js, so whatever a
// phone or Thunderbird put in a file stays. See spec/calendar.md.

import { randomUUID } from "node:crypto";
import { CollectionError, type CollectionInfo, Collections, itemName } from "@allod/collections";
import ICAL from "ical.js";

export const CALENDAR_META = "calendar.toml";

/** One occurrence of an event, as the web shows it. */
export interface Occurrence {
  calendar: string;
  /** The event's file. */
  name: string;
  uid: string;
  summary: string;
  location?: string;
  description?: string;
  /** ISO times; for an all-day event, dates ("2024-05-01"), end exclusive. */
  start: string;
  end: string;
  allDay: boolean;
  /** It repeats; `rrule` as written ("FREQ=WEEKLY;BYDAY=MO"). */
  recurring: boolean;
  rrule?: string;
  etag: string;
}

/** A task (VTODO), as the web shows it. */
export interface Task {
  calendar: string;
  name: string;
  uid: string;
  summary: string;
  description?: string;
  /** When it is due: an ISO time, or a date ("2024-05-01"). */
  due?: string;
  completed: boolean;
  /** 1 (most) to 9 (least); none if not said. */
  priority?: number;
  etag: string;
}

export interface TaskInput {
  summary: string;
  description?: string;
  /** A date ("2024-05-01") or an ISO time; "" for none. */
  due?: string;
  completed?: boolean;
}

/** What the web sends to make or change an event. */
export interface EventInput {
  summary: string;
  start: string;
  end: string;
  allDay?: boolean;
  location?: string;
  description?: string;
  /** "FREQ=WEEKLY" and so on, or "" for none. */
  rrule?: string;
  /** IANA time zone of start and end (else UTC as given). */
  timezone?: string;
}

const PRODID = "-//Allod//Calendar//EN";

/** The time zones a calendar file carries, made known to ical.js. */
function registerZones(root: ICAL.Component): void {
  for (const tz of root.getAllSubcomponents("vtimezone")) {
    try {
      ICAL.TimezoneService.register(tz);
    } catch {}
  }
}

const isoOf = (t: ICAL.Time) => (t.isDate ? t.toString().slice(0, 10) : t.toJSDate().toISOString());

/** Splits an .ics with many events into one calendar per UID (with the zones each needs). */
export function splitCalendar(text: string): { uid: string; text: string }[] {
  const root = new ICAL.Component(ICAL.parse(text));
  const zones = root.getAllSubcomponents("vtimezone");
  const byUid = new Map<string, ICAL.Component[]>();
  for (const kind of ["vevent", "vtodo", "vjournal"]) {
    for (const c of root.getAllSubcomponents(kind)) {
      let uid = String(c.getFirstPropertyValue("uid") ?? "");
      if (!uid) {
        uid = randomUUID();
        c.updatePropertyWithValue("uid", uid);
      }
      byUid.set(uid, [...(byUid.get(uid) ?? []), c]);
    }
  }
  const out: { uid: string; text: string }[] = [];
  for (const [uid, comps] of byUid) {
    const cal = new ICAL.Component(["vcalendar", [], []]);
    cal.updatePropertyWithValue("version", "2.0");
    cal.updatePropertyWithValue("prodid", PRODID);
    const used = new Set<string>();
    for (const c of comps)
      for (const p of c.getAllProperties())
        for (const tz of [p.getParameter("tzid")].flat()) if (typeof tz === "string") used.add(tz);
    for (const z of zones)
      if (used.has(String(z.getFirstPropertyValue("tzid")))) cal.addSubcomponent(z);
    for (const c of comps) cal.addSubcomponent(c);
    out.push({ uid, text: cal.toString() });
  }
  return out;
}

export class CalendarLibrary {
  readonly store: Collections;

  constructor(root: string) {
    this.store = new Collections(root, {
      ext: ".ics",
      meta: CALENDAR_META,
      defaultName: "Calendar",
    });
  }

  get root(): string {
    return this.store.root;
  }

  calendars(): Promise<CollectionInfo[]> {
    return this.store.list();
  }

  /** Every occurrence between `from` and `to` (ISO), in every calendar or one. */
  async occurrences(from: string, to: string, only?: string, limit = 5000): Promise<Occurrence[]> {
    const start = ICAL.Time.fromJSDate(new Date(from), true);
    const end = ICAL.Time.fromJSDate(new Date(to), true);
    const out: Occurrence[] = [];
    const calendars = only ? [await this.store.info(only)] : await this.store.list();
    for (const cal of calendars) {
      for (const item of await this.store.items(cal.id)) {
        let root: ICAL.Component;
        try {
          root = new ICAL.Component(ICAL.parse((await this.store.item(cal.id, item.name)).text));
        } catch {
          continue;
        }
        registerZones(root);
        const masters = root
          .getAllSubcomponents("vevent")
          .filter((c) => !c.hasProperty("recurrence-id"));
        for (const vevent of masters) {
          const event = new ICAL.Event(vevent, {
            exceptions: root
              .getAllSubcomponents("vevent")
              .filter((c) => c.hasProperty("recurrence-id")),
          });
          if (!event.startDate) continue;
          const base = {
            calendar: cal.id,
            name: item.name,
            uid: event.uid,
            recurring: event.isRecurring(),
            etag: item.etag,
            allDay: event.startDate.isDate,
          };
          const rrule = vevent.getFirstPropertyValue("rrule");
          const push = (s: ICAL.Time, e: ICAL.Time, ev: ICAL.Event) => {
            out.push({
              ...base,
              summary: ev.summary ?? "",
              ...(ev.location ? { location: ev.location } : {}),
              ...(ev.description ? { description: ev.description } : {}),
              start: isoOf(s),
              end: isoOf(e),
              ...(rrule ? { rrule: String(rrule) } : {}),
            });
          };
          if (!event.isRecurring()) {
            const e = event.endDate ?? event.startDate;
            if (e.compare(start) >= 0 && event.startDate.compare(end) <= 0)
              push(event.startDate, e, event);
            continue;
          }
          const it = event.iterator();
          for (let n = 0, next = it.next(); next && n < 2000; n++, next = it.next()) {
            if (next.compare(end) > 0) break;
            const d = event.getOccurrenceDetails(next);
            if (d.endDate.compare(start) >= 0) push(d.startDate, d.endDate, d.item);
            if (out.length >= limit) return out;
          }
        }
      }
    }
    return out.sort((a, b) => a.start.localeCompare(b.start));
  }

  /** An event's file, parsed: its main event (for editing). */
  async event(calendar: string, name: string): Promise<Occurrence & { text: string }> {
    const item = await this.store.item(calendar, name);
    const root = new ICAL.Component(ICAL.parse(item.text));
    registerZones(root);
    const vevent = root.getAllSubcomponents("vevent").find((c) => !c.hasProperty("recurrence-id"));
    if (!vevent) throw new CollectionError("not an event", 415);
    const ev = new ICAL.Event(vevent);
    const rrule = vevent.getFirstPropertyValue("rrule");
    return {
      calendar,
      name,
      uid: ev.uid,
      summary: ev.summary ?? "",
      ...(ev.location ? { location: ev.location } : {}),
      ...(ev.description ? { description: ev.description } : {}),
      start: isoOf(ev.startDate),
      end: isoOf(ev.endDate ?? ev.startDate),
      allDay: ev.startDate.isDate,
      recurring: ev.isRecurring(),
      ...(rrule ? { rrule: String(rrule) } : {}),
      etag: item.etag,
      text: item.text,
    };
  }

  /**
   * Makes an event, or changes one (its main event; what the web doesn't know, like alarms,
   * attendees and exceptions, stays). `etag`: the version it was read at.
   */
  async save(
    calendar: string,
    input: EventInput,
    existing?: { name: string; etag: string },
  ): Promise<{ name: string; etag: string }> {
    let root: ICAL.Component;
    let vevent: ICAL.Component;
    let name: string;
    if (existing) {
      const item = await this.store.item(calendar, existing.name);
      if (item.etag !== existing.etag)
        throw new CollectionError("this event was changed elsewhere meanwhile; open it again", 412);
      root = new ICAL.Component(ICAL.parse(item.text));
      registerZones(root);
      const found = root.getAllSubcomponents("vevent").find((c) => !c.hasProperty("recurrence-id"));
      if (!found) throw new CollectionError("not an event", 415);
      vevent = found;
      name = existing.name;
    } else {
      root = new ICAL.Component(["vcalendar", [], []]);
      root.updatePropertyWithValue("version", "2.0");
      root.updatePropertyWithValue("prodid", PRODID);
      vevent = new ICAL.Component("vevent");
      const uid = `${randomUUID()}@allod`;
      vevent.updatePropertyWithValue("uid", uid);
      vevent.updatePropertyWithValue("created", ICAL.Time.now());
      root.addSubcomponent(vevent);
      name = itemName(uid, ".ics");
    }
    const ev = new ICAL.Event(vevent);
    ev.summary = input.summary.trim() || "(no title)";
    const set = (prop: string, value: string | undefined) => {
      if (value?.trim()) vevent.updatePropertyWithValue(prop, value.trim());
      else vevent.removeAllProperties(prop);
    };
    set("location", input.location);
    set("description", input.description);
    const time = (iso: string) => {
      if (input.allDay) return ICAL.Time.fromDateString(iso.slice(0, 10));
      return ICAL.Time.fromJSDate(new Date(iso), true);
    };
    const start = time(input.start);
    let end = time(input.end);
    if (end.compare(start) <= 0) {
      end = start.clone();
      if (input.allDay) end.day += 1;
      else end.hour += 1;
    }
    for (const p of ["dtstart", "dtend", "duration"]) vevent.removeAllProperties(p);
    vevent.addPropertyWithValue("dtstart", start);
    vevent.addPropertyWithValue("dtend", end);
    if (input.rrule !== undefined) {
      vevent.removeAllProperties("rrule");
      if (input.rrule.trim())
        vevent.addPropertyWithValue("rrule", ICAL.Recur.fromString(input.rrule.trim()));
    }
    vevent.updatePropertyWithValue("dtstamp", ICAL.Time.now());
    vevent.updatePropertyWithValue("last-modified", ICAL.Time.now());
    const seq = Number(vevent.getFirstPropertyValue("sequence") ?? 0);
    vevent.updatePropertyWithValue("sequence", existing ? seq + 1 : 0);
    const r = await this.store.put(calendar, name, root.toString(), {
      ...(existing ? { ifMatch: existing.etag } : { ifNoneMatch: true }),
    });
    return { name, etag: r.etag };
  }

  delete(calendar: string, name: string, etag?: string): Promise<void> {
    return this.store.delete(calendar, name, etag ? { ifMatch: etag } : {});
  }

  /** Every task of every calendar (or one): open ones first, by when they are due. */
  async tasks(only?: string): Promise<Task[]> {
    const out: Task[] = [];
    const calendars = only ? [await this.store.info(only)] : await this.store.list();
    for (const cal of calendars) {
      for (const item of await this.store.items(cal.id)) {
        let root: ICAL.Component;
        try {
          const { text } = await this.store.item(cal.id, item.name);
          if (!text.includes("VTODO")) continue;
          root = new ICAL.Component(ICAL.parse(text));
        } catch {
          continue;
        }
        registerZones(root);
        const todo = root.getAllSubcomponents("vtodo").find((c) => !c.hasProperty("recurrence-id"));
        if (!todo) continue;
        const due = todo.getFirstPropertyValue("due") as ICAL.Time | null;
        const status = String(todo.getFirstPropertyValue("status") ?? "").toUpperCase();
        const priority = Number(todo.getFirstPropertyValue("priority") ?? 0);
        const description = todo.getFirstPropertyValue("description");
        out.push({
          calendar: cal.id,
          name: item.name,
          uid: String(todo.getFirstPropertyValue("uid") ?? item.name),
          summary: String(todo.getFirstPropertyValue("summary") ?? ""),
          ...(description ? { description: String(description) } : {}),
          ...(due ? { due: isoOf(due) } : {}),
          completed: status === "COMPLETED" || todo.hasProperty("completed"),
          ...(priority ? { priority } : {}),
          etag: item.etag,
        });
      }
    }
    return out.sort(
      (a, b) =>
        Number(a.completed) - Number(b.completed) ||
        (a.due ?? "9999").localeCompare(b.due ?? "9999") ||
        a.summary.localeCompare(b.summary),
    );
  }

  /** Makes a task, or changes one (what the web doesn't know stays). */
  async saveTask(
    calendar: string,
    input: TaskInput,
    existing?: { name: string; etag: string },
  ): Promise<{ name: string; etag: string }> {
    let root: ICAL.Component;
    let todo: ICAL.Component;
    let name: string;
    if (existing) {
      const item = await this.store.item(calendar, existing.name);
      if (item.etag !== existing.etag)
        throw new CollectionError("this task was changed elsewhere meanwhile; open it again", 412);
      root = new ICAL.Component(ICAL.parse(item.text));
      const found = root.getAllSubcomponents("vtodo").find((c) => !c.hasProperty("recurrence-id"));
      if (!found) throw new CollectionError("not a task", 415);
      todo = found;
      name = existing.name;
    } else {
      root = new ICAL.Component(["vcalendar", [], []]);
      root.updatePropertyWithValue("version", "2.0");
      root.updatePropertyWithValue("prodid", PRODID);
      todo = new ICAL.Component("vtodo");
      const uid = `${randomUUID()}@allod`;
      todo.updatePropertyWithValue("uid", uid);
      todo.updatePropertyWithValue("created", ICAL.Time.now());
      root.addSubcomponent(todo);
      name = itemName(uid, ".ics");
    }
    todo.updatePropertyWithValue("summary", input.summary.trim() || "(no title)");
    if (input.description !== undefined) {
      todo.removeAllProperties("description");
      if (input.description.trim())
        todo.addPropertyWithValue("description", input.description.trim());
    }
    if (input.due !== undefined) {
      todo.removeAllProperties("due");
      if (input.due)
        todo.addPropertyWithValue(
          "due",
          /^\d{4}-\d{2}-\d{2}$/.test(input.due)
            ? ICAL.Time.fromDateString(input.due)
            : ICAL.Time.fromJSDate(new Date(input.due), true),
        );
    }
    if (input.completed !== undefined) {
      for (const p of ["status", "completed", "percent-complete"]) todo.removeAllProperties(p);
      if (input.completed) {
        todo.addPropertyWithValue("status", "COMPLETED");
        todo.addPropertyWithValue("completed", ICAL.Time.now());
        todo.addPropertyWithValue("percent-complete", 100);
      } else todo.addPropertyWithValue("status", "NEEDS-ACTION");
    }
    todo.updatePropertyWithValue("dtstamp", ICAL.Time.now());
    todo.updatePropertyWithValue("last-modified", ICAL.Time.now());
    const r = await this.store.put(calendar, name, root.toString(), {
      ...(existing ? { ifMatch: existing.etag } : { ifNoneMatch: true }),
    });
    return { name, etag: r.etag };
  }

  /** An .ics file (one calendar of Google's, an export) into a calendar: an item per event. */
  async importIcs(calendar: string, text: string): Promise<{ added: number; updated: number }> {
    let added = 0;
    let updated = 0;
    for (const part of splitCalendar(text)) {
      const r = await this.store.put(calendar, itemName(part.uid, ".ics"), part.text);
      if (r.created) added++;
      else updated++;
    }
    return { added, updated };
  }
}
