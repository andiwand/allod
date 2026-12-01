// Calendar and Contacts on the web: calendars and their events between two dates, address books
// and their contacts; making, changing (with the etag it was read at) and deleting. The same
// files phones and Thunderbird reach over CalDAV and CardDAV (see caldav.ts).

import { CollectionError } from "@allod/collections";
import type { Context } from "./context.ts";
import { HttpError, intParam, type Request, type Router, readJson } from "./http.ts";
import type { User } from "./state.ts";

const wrap = async <T>(work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CollectionError)
      throw new HttpError(error.status === 412 ? 409 : error.status, error.message);
    throw error;
  }
};
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const labelled = (v: unknown) =>
  Array.isArray(v)
    ? v
        .map((x) => x as { value?: unknown; type?: unknown })
        .map((x) => ({
          value: String(x.value ?? ""),
          ...(typeof x.type === "string" && x.type ? { type: x.type } : {}),
        }))
        .filter((x) => x.value.trim())
    : [];

export function groupwareRoutes(
  router: Router,
  ctx: Context,
  userOf: (req: Request) => User,
): void {
  const calendar = (req: Request, write = false) => {
    const lib = ctx.access(userOf(req), intParam(req.params.id, "library"), write);
    if (lib.app !== "calendar") throw new HttpError(404, "no such calendar library");
    return { lib, cal: ctx.calendarLibrary(lib) };
  };
  const contacts = (req: Request, write = false) => {
    const lib = ctx.access(userOf(req), intParam(req.params.id, "library"), write);
    if (lib.app !== "contacts") throw new HttpError(404, "no such address book library");
    return { lib, book: ctx.contactsLibrary(lib) };
  };

  // ---------- calendar ----------

  router.get("/api/calendar/:id", async (req) => {
    const { lib, cal } = calendar(req);
    return { calendars: await wrap(() => cal.calendars()), writable: lib.role !== "read" };
  });

  router.get("/api/calendar/:id/events", async (req) => {
    const { cal } = calendar(req);
    const from = req.query.get("from") ?? "";
    const to = req.query.get("to") ?? "";
    if (Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to)))
      throw new HttpError(400, "from and to, as dates");
    if (Date.parse(to) - Date.parse(from) > 400 * 86_400_000)
      throw new HttpError(400, "at most a year at a time");
    return { events: await wrap(() => cal.occurrences(from, to)) };
  });

  router.get("/api/calendar/:id/event", async (req) => {
    const { cal } = calendar(req);
    const { text: _text, ...event } = await wrap(() =>
      cal.event(req.query.get("calendar") ?? "", req.query.get("name") ?? ""),
    );
    return { event };
  });

  router.post("/api/calendar/:id/event", async (req) => {
    const { cal, lib } = calendar(req, true);
    const b = await readJson<Record<string, unknown>>(req);
    await ctx.checkLibraryQuota(lib, JSON.stringify(b).length);
    const start = String(b.start ?? "");
    const end = String(b.end ?? start);
    if (Number.isNaN(Date.parse(start))) throw new HttpError(400, "start, as a date");
    const name = str(b.name);
    const saved = await wrap(() =>
      cal.save(
        String(b.calendar ?? ""),
        {
          summary: String(b.summary ?? ""),
          start,
          end,
          allDay: b.allDay === true,
          ...(str(b.location) !== undefined ? { location: str(b.location) as string } : {}),
          ...(str(b.description) !== undefined
            ? { description: str(b.description) as string }
            : {}),
          ...(str(b.rrule) !== undefined ? { rrule: str(b.rrule) as string } : {}),
        },
        name ? { name, etag: String(b.etag ?? "") } : undefined,
      ),
    );
    return saved;
  });

  router.delete("/api/calendar/:id/event", async (req) => {
    const { cal } = calendar(req, true);
    await wrap(() =>
      cal.delete(
        req.query.get("calendar") ?? "",
        req.query.get("name") ?? "",
        req.query.get("etag") ?? undefined,
      ),
    );
    return { ok: true };
  });

  router.get("/api/calendar/:id/tasks", async (req) => {
    const { cal } = calendar(req);
    return { tasks: await wrap(() => cal.tasks()) };
  });

  /** A new task, or a change to one (with the etag it was read at). */
  router.post("/api/calendar/:id/task", async (req) => {
    const { cal, lib } = calendar(req, true);
    const b = await readJson<Record<string, unknown>>(req);
    await ctx.checkLibraryQuota(lib, JSON.stringify(b).length);
    const name = str(b.name);
    const due = str(b.due);
    if (due && Number.isNaN(Date.parse(due))) throw new HttpError(400, "due, as a date");
    return wrap(() =>
      cal.saveTask(
        String(b.calendar ?? ""),
        {
          summary: String(b.summary ?? ""),
          ...(str(b.description) !== undefined
            ? { description: str(b.description) as string }
            : {}),
          ...(due !== undefined ? { due } : {}),
          ...(typeof b.completed === "boolean" ? { completed: b.completed } : {}),
        },
        name ? { name, etag: String(b.etag ?? "") } : undefined,
      ),
    );
  });

  router.post("/api/calendar/:id/calendars", async (req) => {
    const { cal } = calendar(req, true);
    const b = await readJson<{ name?: string; color?: string }>(req);
    const name = String(b.name ?? "").trim();
    if (!name) throw new HttpError(400, "the calendar needs a name");
    const id = await wrap(() => cal.store.create(name, b.color ? { color: String(b.color) } : {}));
    return { calendar: await cal.store.info(id) };
  });

  // ---------- contacts ----------

  router.get("/api/contacts/:id", async (req) => {
    const { lib, book } = contacts(req);
    return {
      books: await wrap(() => book.books()),
      contacts: await wrap(() => book.contacts()),
      writable: lib.role !== "read",
    };
  });

  router.post("/api/contacts/:id/contact", async (req) => {
    const { book, lib } = contacts(req, true);
    const b = await readJson<Record<string, unknown>>(req, 2 * 1024 * 1024);
    await ctx.checkLibraryQuota(lib, JSON.stringify(b).length);
    const name = str(b.name);
    const input = {
      fullName: String(b.fullName ?? ""),
      ...(str(b.given) ? { given: str(b.given) as string } : {}),
      ...(str(b.family) ? { family: str(b.family) as string } : {}),
      ...(str(b.org) ? { org: str(b.org) as string } : {}),
      ...(str(b.title) ? { title: str(b.title) as string } : {}),
      ...(str(b.birthday) ? { birthday: str(b.birthday) as string } : {}),
      ...(str(b.note) ? { note: str(b.note) as string } : {}),
      emails: labelled(b.emails),
      phones: labelled(b.phones),
      addresses: labelled(b.addresses),
    };
    const saved = await wrap(() =>
      book.save(
        String(b.book ?? ""),
        input,
        name ? { name, etag: String(b.etag ?? "") } : undefined,
      ),
    );
    ctx.contactsChanged();
    return { contact: await book.contact(String(b.book ?? ""), saved.name) };
  });

  router.delete("/api/contacts/:id/contact", async (req) => {
    const { book } = contacts(req, true);
    await wrap(() =>
      book.delete(
        req.query.get("book") ?? "",
        req.query.get("name") ?? "",
        req.query.get("etag") ?? undefined,
      ),
    );
    ctx.contactsChanged();
    return { ok: true };
  });
}
