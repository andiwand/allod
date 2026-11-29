# Plan

The idea, its borders, the technology we suggest, and an order of work. Written on 2026-11-22
from the first design discussion, updated on 2026-11-29 (Photos first, sources, layout, folders read in place, Files).
Everything here can still change, the name too.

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
- Apps depend on the `spec` and shared packages, **never on each other**.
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

### Design: a joy to use, easy to trust

Allod asks people to trust it with their memories and their history. The interface has to earn
that: modern, calm, fast and beautiful, as good as the services it replaces or better. Design
is part of every feature, not a coat of paint at the end.

- **Trust you can see.** Show where the files are, where each one came from (its provenance),
  and what an action will change before it runs (a re-layout, an import, a delete). Nothing is
  deleted without asking; what is deleted stays deleted. Errors say what happened and what to
  do, in plain words.
- **Ask when unsure.** Where Allod can't be sure (a possible duplicate, a tag, a missing date,
  later a face or two contacts that may be one person), it doesn't guess: it collects the
  question on one review page, "Needs you", with the evidence side by side. Sure cases are
  applied and listed; every answer is written into the files, so it is never asked twice.
- **Fast and calm.** Instant scrolling through years of photos, thumbnails from the cache,
  optimistic actions, no spinners where a skeleton or a progress bar can say more. Few
  settings, good defaults; the rest one level down.
- **Joy in the details.** Smooth transitions, good typography, a timeline that feels like
  flipping through an album, moments of delight (an import that ends with "38,210 photos are
  now yours") without getting in the way.
- **For everyone.** Light and dark, keyboard and touch, screen readers, right-to-left, works
  on a phone screen and a 4K monitor.
- **The command line too.** Clear progress, a readable summary, safe to run again.
- A small design system (tokens, components, motion) shared by the web UIs, and native
  components on iOS and Android where they feel better.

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
- **No cloud AI unless the user connects it.** Models run on the device or the user's server by
  default. A cloud model is used only when the user connects one, per feature, and Allod shows
  what data leaves. See "Search and AI".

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

The first app (see "Order of work"): getting photos and videos off Google matters most.
Details in [`spec/photos.md`](spec/photos.md).

- **A uniform layout the user configures.** Each photo has exactly one real file, in a
  date-based library tree, named by a template (for example
  `2024/2024-05/2024-05-01_143012.heic`). Content is never changed; only the name is ours.
- **Albums are folders of hard links** to the library files: a photo in three albums takes the
  space of one, and every album is a plain folder that any file manager or photo tool shows.
- Metadata that is not in the file (albums, descriptions, the original name, where it came from)
  goes into an XMP sidecar next to it (`<file>.xmp`).
- Live Photos, RAW+JPEG and edited versions keep one shared base name.
- **Stacks:** versions of one picture (a colour photo and its black and white edit, two crops)
  stay together, one of them in the gallery. Built 2026-11-29, see "Stacks" in `spec/photos.md`.
- **Or the user's own folder, read in place:** a library can show an existing photo folder as
  it is (its folders are the albums, imports go to a subfolder, Allod's notes stay outside it).
  Built 2026-11-29, see "A folder read in place" in `spec/photos.md`.
- **No false dates.** Every capture time has a confidence. Upload or copy times are never
  taken as capture times; such files go to `library/undated/` instead of piling up on one day
  in the timeline. A "Fix dates" view on the website is planned.
- **Own photos apart from received media.** Each file gets an origin (camera, messenger,
  screenshot, download). Rules decide where each goes: by default WhatsApp and Telegram media
  and downloads land in `received/`, outside the timeline, to keep or delete. The Messages
  archive also keeps messenger media with its chat; whether Photos should still take it in by
  default is open.
- Thumbnails and previews are a cache that can be rebuilt.
- **Deleting is for good:** the file goes, a fingerprint (its hash) stays in `deleted.jsonl`, so
  no other backup or import brings it back.
- **Better copies win:** when an original turns up for a photo Google re-encoded, the
  better copy replaces the worse one, keeping all details (see "Duplicates" in
  `spec/photos.md`).
- **Automatic tags:** phone, camera, people, meme, internet, animal, landscape, …, from
  metadata and a local CLIP model (see "Automatic tags" in `spec/photos.md`). Built 2026-11-29,
  with better copies and the "Needs you" page.
- Built: a timeline, albums and a viewer on the website. Planned: backup from the phone (the
  hard part on iOS: background limits), a map, sharing, shared albums.
- Search by text ("dog on a beach"), text in images, faces and duplicates, through the model
  slots in "Search and AI".
- **From Google:** since March 2025 the Google Photos API can't read a user's existing library,
  so there is no official continuous sync. The history comes from Takeout, once or scheduled
  (every two months for a year), downloaded or delivered to Google Drive, where the server can
  fetch it through the Drive API. Takeout's JSON sidecars hold dates, places and descriptions;
  the source merges them. Staying in step while still using Google Photos (album changes,
  edits, shared albums others add to) needs a web source: the browser extension reads Google
  Photos' website.
- **From iCloud:** Apple has no public API. Options, in order of robustness: the phone app
  (PhotoKit reads the whole library with albums), a small Mac helper that reads Photos.app,
  and the unofficial iCloud web API (as icloudpd does: Apple ID password and 2FA on the server,
  Advanced Data Protection off, sessions expire). The last one is good for a first copy only.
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
- Documents are plain files in a folder (like a drive). Sync and sharing come from the shared
  packages and the server.
- **Files** (built 2026-11-29, see [`spec/files.md`](spec/files.md)): folders on the server as
  they are (each user's own, folders an admin maps to people, and the folders of their Photos
  libraries), to browse, add to and tidy up. Documents will add viewing and search on top.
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

- Storage: one folder per chat, messages as JSON Lines, media next to them. Details in
  [`spec/messages.md`](spec/messages.md). *Started 2026-11-29:* WhatsApp chat exports
  (`allod messages import whatsapp`); Telegram exports, Signal Desktop and Threema backups since
  the same day; full WhatsApp backups (Android crypt15/crypt14, unencrypted iPhone) too, merged
  with exports. They still need a check against real backups.
- Search across all chats and services, with attachments.
- **One conversation across services:** the same person on WhatsApp and Signal shows as one
  timeline; sources can be switched on and off, linked and separated (see
  `spec/messages.md`).
- Export to readable formats (HTML, JSON, text) always. Restoring into the original messenger
  only where the service allows it (best effort, per service; their backup formats change).

## Search and AI

Having all of one's data in one place is what makes search across it possible: "the email about
the deposit", "photos of the whiteboard", "when did we last meet Anna". Search is part of every
app, and AI models make it better. The rules:

- **Optional and pluggable.** Every app works with no model at all (keyword search). Models sit
  in **slots** that the user fills, swaps or leaves empty.
- **Local by default.** Models run on the server, or later on the device. A cloud model is used
  only if the user connects one, for the features they choose, and the app shows what data
  leaves.
- **Machine output is a cache, user decisions are data.** Embeddings, face clusters, OCR text and
  transcripts live in `.allod/` and can be rebuilt, with the same or a better model. What the
  user confirms (a name for a face, a tag, a corrected date) goes into the files and sidecars
  (XMP face regions, `dc:subject`), where other tools see it too.

### What it is for

| Feature                 | Where                           | How |
| ----------------------- | ------------------------------- | --- |
| Keyword search          | every app: mail, messages, notes, calendar, contacts, documents, photo descriptions and places | full-text index; attachments through OpenDocument.core |
| Search by meaning       | every app                       | text embeddings, combined with keyword search |
| Photos by text          | Photos                          | image-text embeddings (CLIP/SigLIP family) |
| Text in images          | Photos, attachments             | OCR, so screenshots, receipts and documents in photos are found by their text |
| Faces                   | Photos                          | detection, face embeddings, clusters the user names; linked to Contacts when installed |
| Speech                  | voice messages, videos          | transcription (Whisper class) |
| Sorting help            | Photos                          | memes against photos, duplicates, blurry shots: suggestions only, never automatic deletes |
| Ask questions           | across apps                     | an LLM over the search results; every answer links the mails, messages, events or photos it comes from |
| Let assistants in       | across apps                     | an MCP server, so an assistant the user picks (local or cloud) can search Allod: read-only by default, allowed per app |

### Model slots

Each slot has one job and a fixed interface: `text-embedding`, `image-embedding`, `faces`,
`ocr`, `transcribe`, `llm`. The server's configuration says what fills each one:

```toml
[ai.image-embedding]
runtime = "onnx"                    # in the server process
model = "…"

[ai.llm]
runtime = "openai-compatible"       # Ollama, llama.cpp, vLLM, or a cloud API the user connects
url = "http://localhost:11434/v1"
model = "…"
```

- Runtimes: ONNX Runtime inside the server, a separate inference service (for a machine with a
  GPU), or any OpenAI-compatible endpoint. Models are downloaded when a slot is filled, not
  shipped with Allod.
- The index records which model made each vector. Swapping a model re-indexes in the
  background; search keeps working on the old index until the new one is done.
- Model licences matter: many face models (InsightFace's, for example) forbid commercial use.
  The defaults must be openly licensed; users can slot in others.

### Search across apps

Each app indexes its own data in its own `.allod/` and answers the same search API: a query in;
results with app, id, title, snippet, time and link out. The suite's search box asks every
installed app and merges the results. With one app installed, it is that app's search. Questions
that cross apps ("photos from the day of the meeting with Anna") join on time and open
identifiers (email addresses, UIDs), never on another app's internal ids, so "each app stands
alone" still holds.

## Architecture

### Data on disk

The files are the truth. Every index, thumbnail and cache can be rebuilt from them and lives in
a hidden `.allod/` folder that backups may skip.

```
Allod/                       one folder per app; any of them can be used alone
  calendar/<calendar>/<uid>.ics
  contacts/<uid>.vcf
  photos/allod.toml          layout templates and sources (see spec/photos.md)
  photos/library/2024/2024-05/2024-05-01_143012.heic (+ .xmp sidecar)
  photos/albums/<album>/…    hard links into library/
  notes/**/*.md
  documents/**
  files/**                   a user's own folder in Files (on the server: users/<name>/files/)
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
- Users and devices, share links, server-to-server sharing. *Built 2026-11-29:* accounts with
  quotas, each user's own libraries plus shared ones with read/write members, Files places,
  uploads and import jobs on the website (upload, or pick from the server for admins). Accounts,
  jobs and settings are the server's configuration, in their own folder (`ALLOD_CONFIG`), apart
  from the data; user data stays plain files.
- A hosted subscription later would be the same server, ideally end-to-end encrypted so the host
  can't read the data.

### Sources

Data comes in through **sources** (this replaces the earlier "importers"). Details in
[`spec/sources.md`](spec/sources.md). There are three kinds:

- **Import**: a one-off archive is handed over (a Takeout zip, a WhatsApp chat export).
- **Pull**: the server fetches on a schedule or holds a connection open (Takeout zips in
  Google Drive, iCloud web, IMAP with IDLE).
- **Push**: an app on a device sends data to the server without being asked (the phone's camera
  roll, a Mac helper reading Photos.app, later webhooks such as Gmail's push notifications).

Where a service has no usable API (Google Photos, iCloud), **web sources** read its website,
first through the Allod browser extension in the user's own logged-in browser. They are
read-only, rate-limited and built to fail loudly; one adapter per service sits behind the normal
source interface. A daily check against a test account notices breaks, and a coding agent helps
to repair the adapter, which a person reviews. No model runs during a sync. Takeout stays the
fallback. Details in [`spec/sources.md`](spec/sources.md).

Every source hands items to the same intake step of the app: hash, skip what is already there,
merge metadata, place the file by the layout rules, write the sidecar. Sources are separate from
the apps, so they can grow without touching them, and they write only the app's file format.
Deletes at the source are not copied by default: leaving a service must never lose data.

Planned sources: Google Takeout (photos, calendar, contacts, Keep, Drive, mail), Takeout via
Google Drive, iCloud Photos, the Allod phone app, Gmail and IMAP, Google Calendar and People
APIs, WhatsApp, Signal, Telegram, iMessage.

Accounts: Google sources sign in with OAuth (the consent screen on the Allod website; the
server keeps the refresh token). A self-hosted server uses an OAuth client the user creates once
in Google Cloud Console; API keys can't read private data. Credentials live in the server's
state, never in the data folder.

## Privacy from the server's admin

A server run by family or a friend still means trusting whoever runs it: today the admin can
read every file. Allod should let a user keep their data from the admin, by encrypting and
decrypting it on their own devices (client-side, end-to-end). Planned; nothing of it is built.

- **Per library, by choice.** A library is either plain (as now: files anyone with the disk can
  read, and everything the server does for you) or sealed. Sealed is for what must stay private;
  plain stays the default, because files-as-the-truth matters most for most people.
- **What sealed means:** files and sidecars are stored encrypted (one key per file, wrapped with
  the library's key; names encrypted too). The library key never reaches the server unwrapped:
  it is wrapped with a key derived from the user's passphrase (Argon2id) and with a recovery key
  the user prints or keeps. Lose both, and the data is gone; Allod says so plainly when sealing.
- **What moves to the devices:** the server can't look into sealed files, so the clients do what
  it does now: dates, thumbnails, copies and stacks (by keyed hashes, so the server can't tell
  which photos are the same), tags and faces (the local models run on the phone or in the
  browser), search (an encrypted index the client downloads). The phone app does it while
  charging; the web app for what is uploaded through it.
- **Sharing** works with public keys: each account has a key pair, and a shared library's key is
  wrapped for every member. Taking someone out means a new library key for what comes after.
- **The web app's weak spot:** the server sends the web app's code, so a malicious admin could
  send one that steals the passphrase. The phone and desktop apps don't have that problem
  (their code comes from a store or a signed release); for the browser, a small extension that
  checks the web app against the signed release, or a downloadable web app, closes it.
- **What the admin still sees:** how much each user stores, how many files, when they change;
  not what they are. Backups of sealed libraries stay sealed.
- **Formats:** sealed files are age-encrypted (X25519, ChaCha20-Poly1305), one file per file,
  so that tools outside Allod can open them with the user's key. The spec comes before the code.

## Technology

Decided on 2026-11-29: **TypeScript** for the server and the website. With the server first,
the phone is a thin uploader and all the logic (intake, naming, dating, sources) runs on the
server, so there is no need yet for one core library shared by every platform. The heavy work
is done by proven native tools; TypeScript wires them together. The specs, not the code,
define the formats, so any part can be rewritten in another language later without moving a
file.

| Part              | Choice                                       | Why |
| ----------------- | -------------------------------------------- | --- |
| Server            | **TypeScript on the current Node LTS**, Docker | one language with the website, shared types for sidecars, sources and the upload protocol; libraries exist for every source (Google APIs, IMAP, tus, tar/zip streams); fast to build. Immich shows it holds up for large photo libraries |
| Web front end     | TypeScript, Svelte 5 with Vite (decided)     | the same language as the server; small, fast, no virtual DOM |
| Photo metadata    | exiftool                                     | the most complete EXIF/XMP/QuickTime reader and writer, in any language |
| Thumbnails, video | libvips (through sharp), ffmpeg              | fast, native, widely used |
| Hashing           | Node's built-in crypto (SHA-256)             | native speed |
| Formats           | iCalendar, vCard 4, `.eml`/Maildir, Markdown, JSON Lines, XMP | open, long-lived, other tools read them |
| Search index      | SQLite FTS5 for keywords, sqlite-vec for vectors | one file per app in `.allod/`, rebuildable |
| Mobile            | native Swift (iOS) and Kotlin (Android), one phone app per Allod app, clients of the API in `spec/api/` | reliable background upload on iOS needs native code anyway |
| Desktop (later)   | the same server running locally, the web UI in a window | keeps "the server is optional" true without a second code base |
| Documents (later) | OpenDocument.core (C++) through a Node binding, WebAssembly or its command-line tool | to be decided when Documents starts |
| CRDT (later)      | Automerge                                    | local first, has a JavaScript implementation |
| Models            | ONNX Runtime in the server; any OpenAI-compatible endpoint for LLMs (Ollama locally) | runs on a home server without a GPU; the user picks the LLM |
| Assistants        | an MCP server                                | assistants the user chooses can search Allod with permission |

**A shared core is decided later.** What is common between the apps (storage, index, sync,
sharing, the source framework) will show once a second app exists. Until then, shared code is
an ordinary TypeScript package in the monorepo, and a shared native core (for example in Rust,
for offline phone or desktop apps) is only considered if an app needs the logic without a
server.

## Repository layout

One monorepo for everything: specs, the server parts, web UIs, the phone apps, sources and the
project's homepage. Planned; what exists today is marked with ✓:

```
spec/                 ✓ formats and protocols: the contract every part follows
  photos.md           ✓
  messages.md         ✓
  files.md            ✓
  sources.md          ✓
  api/                the HTTP API as OpenAPI; TypeScript, Swift and Kotlin types are generated
                      from it (before the phone app; today the API lives in server/src/api.ts)
packages/             ✓ shared code: archive (folder/zip/tgz reader), web-ui (look, client)
apps/
  photos/
    server/           ✓ the Photos part of the server: intake, layout, tags, API (TypeScript)
    web/              ✓ the Photos web UI (TypeScript)
    ios/              the Photos iPhone app (Swift)
    android/          the Photos Android app (Kotlin)
  messages/           ✓ server/ and web/
  files/              ✓ server/ and web/: the server's folders as they are
  calendar/           the same shape for every app; each part only once it is needed
  contacts/
  notes/
  documents/
  mail/
sources/              ✓ one package per source: files, google-takeout, whatsapp, telegram, signal,
                      threema; later google-drive-takeout, google-photos-web, icloud-web, …
browser-extension/    runs the web sources in the user's browser (TypeScript, Chrome and
                      Firefox); the adapters themselves live in sources/
server/               ✓ the Allod server: hosts the server parts of the enabled apps, users,
                      imports, the web app's shell (server/web/); later devices, sharing, the
                      AI model slots
desktop/              later: the local server with the web UI in a window
brand/                ✓ logos, colours, type
website/              ✓ the project's homepage (GitHub Pages; not the apps' web UI)
Dockerfile, compose   ✓ the server image (ghcr.io) and how to run it
```

- **Workspaces.** All TypeScript (server parts, web UIs, sources, packages, the server) is one
  pnpm workspace. The iOS and Android apps are an Xcode and a Gradle project inside their app's
  folder and build on their own.
- **The API is the bridge.** Native apps share no code with the server. They follow
  `spec/api/`, and their API types are generated from it, as the TypeScript ones are. A change
  to the API is a change to the spec first.
- **Each app builds alone.** `apps/photos` with `spec/` and the `packages/` it uses gives a
  Photos server, web UI and phone apps with no trace of the other apps. Phone apps are one per
  Allod app (Calendar and Contacts may not need one: phones speak CalDAV and CardDAV); a suite
  app that bundles them is a later option.
- CI checks and tests everything in one job today; later each part separately, so a change to
  Photos never waits on Mail.

## Order of work

Photos comes first: getting photos and videos off Google is the most urgent need. The server
with its web UI comes first, the phone apps with Photos (step 5), desktop later.

1. **Specs.** [`spec/photos.md`](spec/photos.md) (layout, naming, sidecars, albums) and
   [`spec/sources.md`](spec/sources.md) (import, pull, push). Drafted; the language is
   TypeScript (see "Technology").
2. **Photos from Takeout.** A server command that turns a Google Photos Takeout into the
   configured layout. Useful alone: it gets the library off Google. *Built 2026-11-29:*
   `allod photos import google-takeout` (see README); since then also plain photos, folders
   and zips (`allod photos import files`) and folders read in place (`allod photos scan`).
3. **Photos on the web.** A gallery (timeline, albums, undated, received, viewer with details)
   served by the server, with thumbnails in the cache. *Built 2026-11-29*, together with the
   Messages web app, imports on the website and the admin pages.
4. **Push and more sources.** The upload API for push sources, Takeout via Google Drive, the
   browser extension with `google-photos-web` and its daily check, iCloud Photos (Mac helper or
   iCloud web).
5. **Phone app.** Camera-roll backup for iOS and Android as a push source.
6. **Photo search and review.** Automatic tags (metadata and local models), better copies
   replacing re-encoded ones, stacks, and the "Needs you" page for what Allod isn't sure of
   (*built 2026-11-29*); then keyword search over descriptions and places, search by text
   (image embeddings), OCR, faces.
7. **Mail archive**, on the same source model (IMAP with IDLE, Gmail), with keyword and meaning
   search from the start. The second app, so also: search across apps, asking questions (LLM
   slot) and the MCP server.
8. **Calendar + Contacts.** Small formats, CalDAV/CardDAV make the server useful immediately,
   and a good test of "one app alone".
9. **Notes.** Small, and the first app where conflicts matter.
10. **Messages archive.** One service at a time, starting with what has an official export.
    *Started 2026-11-29:* WhatsApp chat exports and full backups, Telegram, Signal Desktop,
    Threema, the web app with conversations across services. Next: voice messages get
    transcribed; Signal's Android backup, iMessage.
11. **Documents.** Wrap OpenDocument.core as an app on top of Files (built 2026-11-29), with
    sync and sharing.

## Directions for later

- Sharing between servers (federation), and families or groups on one server.
- A hosted subscription (with sealed libraries, see "Privacy from the server's admin").
- Peer-to-peer sync between one's own devices without any server.
- More archives on the same model: social-media takeouts (Instagram, Facebook, X), YouTube
  history, browser history and bookmarks, health data, voice memos.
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

## Licence

MIT (decided 2026-11-29), like the author's other projects. OpenDocument.core, used later
by Documents, is under its own licence; Documents links it as a separate library.

## Open questions

- What becomes the shared core, and in which language? Decide when a second app exists or an
  app needs the logic without a server.
- Is the Google Data Portability API (EU/EEA users, recurring access) a way to sync Google
  Photos continuously? Not confirmed: its scopes list only Maps photos so far.
- Which openly licensed models fill the slots by default (image-text, faces, OCR, speech)?
- Sync protocol: our own, or build on an existing one (for example WebDAV + sync tokens, or
  Automerge's sync for everything)?
- Name: Allod for now.
