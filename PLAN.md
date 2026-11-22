# Plan

The idea, its borders, the technology we suggest, and an order of work. Written on 2026-11-22
from the first design discussion. Everything here can still change, the name too.

## The idea

Allod replaces the Google services one uses every day with open-source apps that keep the data
as plain files the user owns. It comes in two modes, with the same apps in both:

1. **Local.** Everything is on the device. There is no account and no server. Backup and
   transfer mean copying a folder. A user's own devices can sync with any folder-sync tool
   (Syncthing, iCloud Drive, a USB disk), or peer to peer on the home network later.
2. **With a server.** The apps sync through an Allod server: self-hosted (one Docker image, for
   example on a home server) or, maybe later, a hosted subscription. The server adds
   always-on sync, sharing with other people, access from the web, and standard protocols for
   other clients.

The device always holds the real copy. A server is a peer and a meeting point, never the only
place the data lives.

### Apps and archives

There are two kinds of things in Allod:

- **Apps** that you work in: Calendar (with tasks), Contacts, Photos, Notes, Documents.
- **Archives** that copy your data in from services you keep using: Mail and Messages. They
  import (continuously or once), keep the data as plain files, make it searchable, and can export
  or restore it.

### Each app stands alone

This is a hard rule, not a goal:

- Each app installs, runs, syncs and ships on its own. A user who only wants the calendar gets
  only the calendar: its own app, its own data folder, its own (optional) server.
- Apps depend on the shared `core` library and the `spec`, **never on each other**.
- Cross-app links degrade gracefully. An event's attendee is an email address. If Contacts is
  installed, the address shows as a contact. If it isn't, it stays an address. Links use open
  identifiers (email addresses, vCard/iCalendar UIDs, URLs), not internal IDs of another app.
- "The suite" is only a bundle: a launcher, one install, one server that hosts several apps, and
  optionally cross-app search. It adds convenience, never a requirement.

### Sharing

Sharing (an album, a calendar, a note) needs a place that others can reach. So the person who
shares needs a server, their own or a hosted one. The person who receives does not:

- **Subscribe**: their app pulls updates from the sharer's server whenever it is online. This
  works for a local-only user too.
- **Import once**: copy the shared items into their own library and keep them.
- **Server to server**: if both have servers, the servers sync with each other.

Start with share links, read-only first and then with contributions (for example adding photos to
a shared album). Federation between servers (ActivityPub-style) is a later direction, not the
first step.

## Borders: what Allod does not do

- **No mail server.** Mail is an archive, and later possibly a front end over existing providers
  (IMAP/JMAP, sending through the provider's SMTP). Receiving and delivering mail stays with the
  provider. With your own domain you can change providers without losing your address.
- **No messenger.** Messages is an archive of chats from WhatsApp, Signal, Telegram and others:
  searchable and exportable. We don't send messages, bridge networks or replace a messenger.
- **No office suite race.** Documents builds on OpenDocument.core (view, convert, search, light
  editing). Full Google-Docs-style collaborative editing is a direction, not a promise.
- **No maps, video calls.** Good open-source tools exist (OpenStreetMap apps, Jitsi). Point to
  them instead.
- **No home-made crypto.** If Allod ever stores secrets (see Passwords under "Directions for
  later"), it uses an existing open format and audited libraries.
- **No lock-in by us.** No proprietary formats, no account required for local use, no telemetry,
  no ads. If Allod disappears, the folder still holds everything in formats other tools read.
- **No mandatory cloud AI.** Features like photo search or faces run on the device or the user's
  server.

## Apps

### Calendar (with tasks)

- Events and tasks as iCalendar: one `.ics` file per item (`VEVENT`, `VTODO`), one folder per
  calendar.
- The server speaks **CalDAV**, so phones' built-in calendars, Thunderbird and DAVx⁵ work
  as clients too.
- Subscriptions to `.ics` URLs (holidays, schedules) and sharing a calendar with others.
- Import from Google: continuous through the Google Calendar API or CalDAV during the move, or
  once from Takeout.

### Contacts

- One `.vcf` (vCard 4) file per contact. The server speaks **CardDAV**.
- Calendar, Mail, Messages and Photos (faces) can link to contacts when Contacts is installed.
- Import from Google: continuous via the People API, or once from Takeout.

### Photos

- Originals stay untouched in a date-based folder tree. Metadata that is not in the file
  (albums, edits, Google's descriptions) goes into a sidecar file next to it (XMP or JSON;
  to be decided).
- Thumbnails and previews are a cache that can be rebuilt.
- Backup from the phone (the hard part on iOS: background limits), albums, a map, timeline,
  sharing, shared albums.
- Later: search by content (CLIP-like models), faces, duplicates. Run on the device or the
  server.
- Import from Google: **once, from Takeout**. Since March 2025 the Google Photos API can't read a
  user's existing library, so continuous sync is not possible. Takeout's JSON sidecars hold
  dates, places and descriptions; the importer merges them.
- Study [Immich](https://immich.app/) for what works and what we would do differently (local
  first, files as the truth).

### Notes

- Markdown files with front matter, in folders. Compatible with other tools that open plain
  Markdown folders (Obsidian, any editor).
- Attachments next to the note. Checklists. Links between notes.
- Import from Google Keep via Takeout.
- Live co-editing of a shared note needs a CRDT (Automerge or Yjs); for a first version,
  sharing is read-only or one writer at a time.

### Documents

- Reuse [OpenDocument.core](https://github.com/opendocument-app/OpenDocument.core): it turns
  ODF, OOXML, PDF and more into HTML. It gives Documents its viewer and light editing, and the
  text for search.
- Documents are plain files in a folder (like a drive). Sync and sharing come from the core.
- **The same library previews and indexes attachments** in Mail, Messages and Notes. A PDF in a
  2014 email becomes viewable and searchable.
- Import from Google Drive: Takeout, or continuous through the Drive API while moving (Google
  Docs exported as ODF/OOXML).

### Mail (archive)

- Import from any IMAP account, Gmail included (OAuth). Continuous, because a read-only copy is
  harmless. Old history once from a Takeout mbox.
- Storage: one `.eml` per message in Maildir-style folders, readable by other mail tools for
  decades.
- Full-text search including attachments (through OpenDocument.core).
- **Restore** to any IMAP server with `APPEND`, which also makes Mail a tool for moving between
  providers.
- Later, maybe: a full front end (reply and send through the provider's SMTP), on the same
  storage.

### Messages (archive)

Getting the data out of each service is the hard part:

| Source         | How                                                                 | Continuous? |
| -------------- | ------------------------------------------------------------------- | ----------- |
| WhatsApp       | per-chat export (text + media), or the Android backup with the 64-digit key | mostly once |
| Signal         | the Desktop database (key in the OS keychain), or the Android backup (passphrase) | Desktop: yes |
| Telegram       | the official JSON export, or the API                                | yes         |
| iMessage / SMS | `chat.db` on a Mac; SMS export on Android                           | Mac: yes    |

- Storage: one folder per chat, messages as JSON Lines, media next to them.
- Search across all chats and services, with attachments.
- Export to readable formats (HTML, JSON, text) always. Restoring into the original messenger
  only where the service allows it (best effort, per service; their backup formats change).

## Architecture

### Data on disk

The files are the truth. Every index, thumbnail and cache can be rebuilt from them and lives in
a hidden `.allod/` folder that backups may skip.

```
Allod/                       one folder per app; any of them can be used alone
  calendar/<calendar>/<uid>.ics
  contacts/<uid>.vcf
  photos/2024/2024-05-01/IMG_1234.jpg (+ sidecar)
  notes/**/*.md
  documents/**
  mail/<account>/<folder>/{cur,new}/…eml
  messages/<service>/<chat>/messages.jsonl + media/
  <app>/.allod/              index, thumbnails, sync state (disposable)
```

Each app also accepts any folder the user points it at, so a standalone calendar is just a
folder of `.ics` files.

### Sync

- Unit of sync: one file. Each item (event, contact, note, photo, message batch) is a file, so
  sync means moving files with content hashes and version vectors.
- Conflicts: for structured items, merge field by field where the format allows (iCalendar,
  vCard), otherwise keep both and show a conflict. For notes and documents that people edit
  together, a CRDT (Automerge) layer later.
- Without a server, a plain folder-sync tool works because the data is just files. The Allod
  sync protocol adds what folder sync lacks: partial sync (thumbnails only on the phone),
  sharing, and access control.

### Server

- One binary, one Docker image. It hosts the apps the user enables; each app's server part can
  also run alone.
- Speaks the Allod sync protocol plus the standards: CalDAV, CardDAV, WebDAV (documents, notes),
  and serves the web front end.
- Users and devices, share links, server-to-server sharing.
- A hosted subscription later would be the same server, ideally end-to-end encrypted so the host
  can't read the data.

### Importers

Separate from the apps, so they can grow without touching them: Google Takeout (photos,
calendar, contacts, Keep, Drive, mail), Gmail IMAP, Google Calendar and People APIs, WhatsApp,
Signal, Telegram, iMessage. Each importer writes the app's file format, nothing else.

## Technology (suggested)

| Part              | Suggestion                                   | Why |
| ----------------- | -------------------------------------------- | --- |
| Core library      | **Rust**, with OpenDocument.core linked through its C interface | one core for every platform; safe, fast parsing of untrusted imports; good bindings (UniFFI) to Swift and Kotlin. C++ is the alternative, since OpenDocument.core already is C++ |
| Search index      | Tantivy (Rust) or SQLite FTS5                | rebuildable, in `.allod/` |
| Formats           | iCalendar, vCard 4, `.eml`/Maildir, Markdown, JSON Lines, XMP | open, long-lived, other tools read them |
| Server            | Rust (axum), one binary, Docker              | shares the core, low CPU and memory on a home server |
| Web front end     | TypeScript with a light framework (Svelte or Solid) | one UI for web and desktop |
| Desktop           | Tauri                                        | the web UI with the Rust core, small installs |
| Mobile            | Tauri mobile for the UI, native plugins where needed (photo backup, background sync); fully native Swift/Kotlin over the core if that falls short | Photos needs real native access on iOS |
| CRDT (later)      | Automerge                                    | Rust core, local first |
| Photo ML (later)  | ONNX models (CLIP, faces) run locally        | no cloud AI |

The language of the core is the first decision to make (see below). Everything else follows
from it.

## Repository layout

One monorepo. Planned, nothing exists yet:

```
spec/         file formats per app, the sync protocol, the app isolation contract
core/         shared library: storage, index, sync, sharing, importer framework, odr binding
apps/
  calendar/   one folder per app: its logic (on top of core) and its UI
  contacts/
  photos/
  notes/
  documents/
  mail/
  messages/
server/       the Allod server: sync, sharing, CalDAV/CardDAV/WebDAV, web hosting
shells/
  web/        hosts one or all apps in the browser
  desktop/    Tauri
  mobile/     iOS and Android
importers/    google-takeout, gmail, google-calendar, whatsapp, signal, telegram, imessage, …
website/
```

Each app builds alone: `apps/calendar` plus `core` gives a calendar app with no trace of the
others.

## Order of work

1. **Specs.** The data folder layout and file formats per app, the isolation contract, and a
   first draft of the sync protocol. Decide the core language.
2. **Core + Mail archive.** It is useful right away (continuous Gmail/IMAP copy), stresses the
   core where every app needs it (storage, search, attachments through OpenDocument.core), and
   needs no sync yet. Desktop and CLI first.
3. **Calendar + Contacts.** Small formats, CalDAV/CardDAV make the server useful immediately,
   and a good test of "one app alone". The first app with sync.
4. **Notes.** Small, and the first app where conflicts matter.
5. **Photos.** The biggest app: phone backup, thumbnails, sharing, then search.
6. **Messages archive.** One service at a time, starting with what has an official export
   (Telegram, WhatsApp chat export).
7. **Documents.** Wrap OpenDocument.core as an app with a file browser, sync and sharing.

Mobile shells come with the first app that needs the phone (Calendar or Photos).

## Directions for later

- Sharing between servers (federation), and families or groups on one server.
- End-to-end encryption for hosted servers; a hosted subscription.
- Peer-to-peer sync between one's own devices without any server.
- More archives on the same model: social-media takeouts (Instagram, Facebook, X), YouTube
  history, browser history and bookmarks, health data, voice memos.
- A files/drive app (Documents may grow into it).
- Bookmarks and RSS, location sharing with family.
- A mail front end on top of the archive.
- Collaborative editing of notes and documents (CRDT).
- **Passwords (stretch goal).** Vaults as KeePass files (KDBX 4): open, encrypted on the device,
  readable by KeePassXC, KeePassDX and KeePassium, which already do autofill. A first version
  would only sync the `.kdbx` file and import the Google Password Manager CSV export; our own app
  only if those clients fall short. Sync must merge vaults entry by entry, since a vault is one
  file. For Bitwarden users, run Vaultwarden next to the Allod server instead of reimplementing
  its protocol: Bitwarden's apps need a server and keep data in a database, which breaks "files
  are the truth" and "the server is optional".

## Open questions

- Core language: Rust with OpenDocument.core over FFI, or C++ throughout?
- Sidecar format for photos: XMP (standard, other tools read it) or JSON (simple)?
- Licence: AGPL for the server and MPL or GPL for the apps? It must fit OpenDocument.core's licence.
- Sync protocol: our own, or build on an existing one (for example WebDAV + sync tokens, or
  Automerge's sync for everything)?
- Name: Allod for now.
