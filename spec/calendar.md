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
    .allod-sync.jsonl          the change log, for sync tokens (see CalDAV)
  Work/
```

- A file holds one UID: the event (or task) and its exceptions, and the VTIMEZONEs they use.
- What the web doesn't show (alarms, attendees, categories) stays as it is when it changes an
  event; the sequence goes up, DTSTAMP and LAST-MODIFIED are set.
- Writes go to a temporary file first, then into place, checked against the etag (size and
  time) they were read at, one at a time per calendar: never a silent overwrite.

## CalDAV

- `/.well-known/caldav` leads to `/dav/`, which names the user's principal
  (`/dav/principals/<user>/`), whose `calendar-home-set` is `/dav/calendars/`.
- Each calendar the user may see is `/dav/calendars/<library>~<calendar>/` (shared libraries
  too, their name after the calendar's), with `getctag` (changes with anything in it),
  `supported-calendar-component-set` (VEVENT, VTODO), `calendar-color`, privileges.
- Items: GET, PUT (`If-Match`, `If-None-Match: *`), DELETE; REPORT `calendar-multiget` and
  `calendar-query` (all items of the component asked for); PROPFIND with depth 1 for etags.
  MKCALENDAR makes a calendar in the user's own library; PROPPATCH renames and colours it.
- **Sync tokens** (RFC 6578, `sync-collection` REPORT): a phone asks what changed since its
  last token and gets only the items written or deleted since. Each calendar keeps a change
  log, `.allod-sync.jsonl` (`{"seq", "ctag", "name", "deleted"}` per line, its last thousand
  lines kept); tokens are `urn:allod:sync:<seq>`. A change made by another program straight to
  the files is noticed by the ctag: tokens from before it are refused (403 `valid-sync-token`)
  and the client syncs from the start, as it does without tokens.
- Signing in: the username and an app password, as for WebDAV.

## Web

- A month, a week or a day (on a phone, what comes in the next three months), each calendar in
  its colour, shown or hidden. The week and the day show the hours, events at the same time
  side by side, the time now; a double-click makes an event at that hour.
- Events made and changed in a dialog: all day or with times, where, notes, repeating daily,
  weekly, monthly or yearly (other repetitions set elsewhere are kept).
- **Tasks** (VTODO, in the calendars' files, so task apps that sync over CalDAV see them): open
  ones first by when they are due, overdue ones marked; made with a title and a due date,
  ticked done (STATUS:COMPLETED, COMPLETED, PERCENT-COMPLETE) and back, changed or deleted.
- **Invitations:** an invitation in Mail (a `text/calendar` part, or an `.ics` attachment) has
  "Add to calendar": its events go into the user's own calendar, updated if they are there
  already. Replies to the organiser aren't sent (Allod sends no mail).
- Events are found by the search across apps.

## Import

- `.ics` files (Google Takeout's Calendar, one per calendar, or the Takeout `.zip`): each
  becomes a calendar of its name, an item per UID; importing again updates, never doubles.

## Planned

- Answering invitations (iTIP replies), once Allod can send mail.
- Tasks with subtasks and repetitions in the web (they are kept as set elsewhere).
