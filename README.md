<h1 align="center">Allod</h1>

<p align="center"><b>Your photos, calendar, notes, documents, mail and messages, owned outright.</b><br>
Open-source apps that keep your data as plain files on your own devices, with an optional server
for sync and sharing.</p>

---

> Allod is at the idea stage. Nothing works yet; see [PLAN.md](PLAN.md). The name may change.

An *allod* (allodium) was land held outright, owned by no lord. Allod applies that idea to your
data. It gives you the everyday services Google offers, but:

- **Local first.** Every app works fully on one device, offline, with no account. Your data is
  plain files in a folder, in open formats (`.ics`, `.vcf`, `.eml`, Markdown, JPEG, …). To back up,
  copy the folder. To move to a new device, move the folder.
- **Cloud optional.** The same apps can sync through a server: one you host yourself, or maybe
  later a hosted subscription. The server is a sync peer and a way to share. Your data never
  depends on it.
- **One app at a time.** Each app stands alone. If you only want the calendar, install only the
  calendar. Nothing else is needed.
- **Standards at the edges.** Wherever a standard protocol exists (CalDAV, CardDAV, IMAP,
  WebDAV), Allod speaks it, so other clients and services keep working with your data.

| App       | What it is                                                       |
| --------- | ---------------------------------------------------------------- |
| Calendar  | Calendars and tasks (`.ics`), served over CalDAV                 |
| Contacts  | Address book (`.vcf`), served over CardDAV                       |
| Photos    | Photo and video library, backup from the phone, albums, sharing  |
| Notes     | Markdown notes                                                   |
| Documents | Office documents, built on [OpenDocument.core](https://github.com/opendocument-app/OpenDocument.core) |
| Mail      | An archive of your mailboxes: searchable and restorable. Not a mail server |
| Messages  | An archive of your chats (WhatsApp, Signal, Telegram, …). Not a messenger |
