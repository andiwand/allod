# Calendar

Calendars are folders of iCalendar files, as CalDAV servers keep them (Radicale does the same):
phones and Thunderbird sync them over CalDAV, and any program that reads `.ics` reads them.

## On disk

```
calendar/                      users/<name>/calendar, or a library an admin makes
  Calendar/                    a calendar (its folder's name is its id)
    calendar.toml              name = "Calendar", color = "#c4532f", description
    2f1c…@allod.ics            an event or task: one UID per file, with its repetitions,
    weekly@google.com.ics        their exceptions (RECURRENCE-ID), alarms, the zones it uses
  Work/
```

- A file holds one UID: the event (or task) and its exceptions, and the VTIMEZONEs they use.
- What the web doesn't show (alarms, attendees, categories) stays as it is when it changes an
  event; the sequence goes up, DTSTAMP and LAST-MODIFIED are set.
- Writes go to a temporary file first, then into place, checked against the etag (size and
  time) they were read at: one writer at a time, never a silent overwrite.

## CalDAV

- `/.well-known/caldav` leads to `/dav/`, which names the user's principal
  (`/dav/principals/<user>/`), whose `calendar-home-set` is `/dav/calendars/`.
- Each calendar the user may see is `/dav/calendars/<library>~<calendar>/` (shared libraries
  too, their name after the calendar's), with `getctag` (changes with anything in it),
  `supported-calendar-component-set` (VEVENT, VTODO), `calendar-color`, privileges.
- Items: GET, PUT (`If-Match`, `If-None-Match: *`), DELETE; REPORT `calendar-multiget` and
  `calendar-query` (all items of the component asked for); PROPFIND with depth 1 for etags.
  MKCALENDAR makes a calendar in the user's own library; PROPPATCH renames and colours it.
- Signing in: the username and an app password, as for WebDAV. No sync tokens (clients use the
  ctag and etags).

## Web

- A month (on a phone, what comes in the next three months), each calendar in its colour,
  shown or hidden; events made and changed in a dialog: all day or with times, where, notes,
  repeating daily, weekly, monthly or yearly (other repetitions set elsewhere are kept).
- Events are found by the search across apps.

## Import

- `.ics` files (Google Takeout's Calendar, one per calendar, or the Takeout `.zip`): each
  becomes a calendar of its name, an item per UID; importing again updates, never doubles.

## Planned

- Week and day views; tasks in the web; invitations (iTIP); sync tokens.
