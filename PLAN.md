# Plan

What Allod is, its borders, what is built and what comes next. Last updated 2026-11-29.
Everything here can still change, the name too.

## The idea

Open-source apps that keep everyday data as plain files the user owns, as a replacement for
Google Photos, Contacts, Calendar, Notes, Documents, and archives of Mail and Messages.

- **Apps** you work in: Calendar (with tasks), Contacts, Photos, Notes, Documents.
- **Archives** that copy data in from services you keep using: Mail, Messages. They import,
  keep plain files, make them searchable, and export or restore.
- **Local:** everything on the device, no account, no server. Backup means copying a folder;
  own devices sync with any folder-sync tool (Syncthing, iCloud Drive, a USB disk).
- **With a server:** self-hosted (one Docker image) or maybe later hosted. It adds always-on
  sync, sharing, the web app and standard protocols. It is a peer, never the only copy.
- **Sharing** needs a server on the sharer's side only. The receiver subscribes, imports once,
  or syncs server to server. Share links first (read-only, then contributions); federation later.
- **Design:** calm, fast and beautiful, and easy to trust. Show where files are and where they
  came from, say what an action changes before it runs, ask on "Needs you" when unsure instead of
  guessing, plain error messages. Light and dark, keyboard and touch, screen readers, RTL, phone
  to 4K. The command line too: clear progress, safe to run again.

## Borders

What Allod does not do:

- **No mail server.** Mail is an archive, maybe later a front end over the provider (IMAP/JMAP,
  their SMTP).
- **No messenger.** Messages archives chats; it doesn't send, bridge or replace a messenger.
- **No office suite race.** Documents views, converts, searches and edits lightly
  (OpenDocument.core). Collaborative editing is a direction, not a promise.
- **No maps, no video calls.** Point to good open tools instead.
- **No home-made crypto.** Existing open formats and audited libraries only.
- **No lock-in.** No proprietary formats, no account for local use, no telemetry, no ads. If
  Allod disappears, the folder still holds everything.
- **No cloud AI unless the user connects it.** See "Search and AI".

## Done

Details in [README.md](README.md), [CHANGELOG.md](CHANGELOG.md) and the specs.

**Photos** ([spec/photos.md](spec/photos.md))
- Google Takeout import (folders, `.zip`, `.tgz`, split parts), JSON sidecars merged.
- Plain photos, folders and zips (`allod photos import files`): folders become albums, Live
  Photos and RAW + JPEG stay paired.
- Uniform layout by template, XMP sidecars, albums as folders of hard links.
- Or an existing folder read in place (`allod photos scan`): its folders are albums, imports go
  to `Imports/`, deleting only hides unless allowed.
- No false dates: undated photos wait in `undated/`; received media goes to `received/`.
- Changes one at a time per library (imports, a folder read, edits in the app, tagging).
- Deleting is for good, with fingerprints in `deleted.jsonl`.
- Better copies win over re-encodes, also in older libraries.
- Stacks for versions of one picture (black and white edits stacked on their own).
- Automatic tags from metadata and a local CLIP model; the gallery filters by tag.
- Search by text ("a dog on the beach") with the same model's image vectors.
- Dates for undated photos, set on the Undated page; files move into place.
- Phone backup over WebDAV (PhotoSync, FolderSync, Files app, Finder) into a "Photos upload"
  folder, with app passwords.
- "Needs you" page for copies and tags; answers written into the files.
- Web: timeline, albums, viewer with details, album names apart from folder names.

**Messages** ([spec/messages.md](spec/messages.md))
- WhatsApp chat exports (any language) and full backups (Android crypt15/crypt14, unencrypted
  iPhone), merged without doubles.
- Telegram Desktop export, Signal Desktop database, Threema Android backup.
- One folder per chat with `messages.jsonl` and media; re-imports add only what is new.
- One conversation across services; search across all chats.

**Mail** ([spec/mail.md](spec/mail.md))
- Maildir per mail folder, one folder per account, `account.toml` without passwords; messages as
  they came, flags in the file names; each message once per account.
- IMAP accounts (app passwords; presets for Gmail, iCloud, Outlook, GMX, web.de, Posteo,
  mailbox.org, Fastmail): everything copied, then new mail and changed flags every 15 minutes;
  for Gmail All Mail once, labels kept as labels. Breaks resume; deletes on the server are kept.
- Google Takeout's Mail and other `.mbox` files, streamed, also from the Takeout `.zip`.
- Index with threads and search (`from:`, `subject:`, `has:attachment`, `before:` …), rebuilt
  from the files; deleting for good with fingerprints in `deleted.jsonl`.
- Web: accounts and folders, list, threads; HTML mail in a sandbox without scripts, remote images
  only when asked; attachments, documents opened as pages; sync status in plain words.

**Files** ([spec/files.md](spec/files.md))
- The server's folders as they are: own folder, admin-mapped folders (read or write), Photos
  library folders.
- Upload files and folders by drop, new folder, rename, move (also by drag), delete, download,
  previews; the same folders over WebDAV.
- A bin per place: deleting moves there (Undo, restore, empty), 30 days, also for WebDAV.
- Downloads of several things as one zip (Files, Photos, a message's attachments, a chat's
  media), streamed.
- Share links to a file, a folder or an album, for anyone who has one: read only, an end date
  and a password if wanted, taken back at once ([spec/sharing.md](spec/sharing.md)).

**Notes** ([spec/notes.md](spec/notes.md))
- Markdown with front matter, notebooks as folders, attachments next to the note; Google Keep
  import; cards, checklists, colours, labels, archive, bin.
- Several people on one note: changes made at once merged line by line, who else has it open,
  changes shown as they are saved.

**Calendar** ([spec/calendar.md](spec/calendar.md)) and **Contacts**
([spec/contacts.md](spec/contacts.md))
- An `.ics` per event, a `.vcf` per contact, a folder per calendar or address book; CalDAV and
  CardDAV for phones and Thunderbird, with sync tokens; month, week and day views, agenda,
  tasks; invitations from Mail into the calendar; contacts with cards; Takeout import.

**Search**
- One search across the apps: photos by what is in them and albums by name, mail, messages,
  files by name and document text (an index in the cache).

**Documents** ([spec/documents.md](spec/documents.md))
- Office files and PDFs open as pages in Files (OpenDocument.core, rendered on the server, shown
  in a sandbox), with find; locked files open with their password.
- Editing in the page and saving in the document's own format; document text in search.

**Encryption** ([spec/encryption.md](spec/encryption.md))
- A key per user, made in the browser: age post-quantum hybrid, 24 recovery words, a
  passphrase; the server keeps the public key and the locked key only.
- Unlock and lock; decrypt in the browser (service worker streams videos) or on the server
  (on the fly, in memory, 30 minutes).
- Files: folder rules, encrypting in the browser while uploading, WebDAV and plain uploads
  encrypted on arrival, names encrypted, Encrypt/Decrypt, the bin keeps them encrypted.
- Photos: library rule (imports encrypted on arrival with thumbnails), encrypting chosen
  photos, albums or everything as a job, encrypted albums, timeline merged while unlocked;
  photos added encrypted in the browser; tags and search by text while the server holds the
  key; copies found on the device.
- Mail and Messages: the archive encrypted (on arrival, and what is there as a job); read on
  the server while it holds the key, with the full index made in its memory; outlines only
  without it.
- WebDAV backup apps see what they sent under its own names, for as long as it is there.
- Sharing with a library's people (everything encrypted again for them); `allod seal open`
  (also Mail and chats).

**Server and web app**
- Accounts with quotas, own and shared libraries with read/write members, admin pages.
- Imports on the website: drop anything in, Allod detects what it is (Takeout, chat exports or
  backups, plain photos), then import in steps. Admins can pick from the server's import folder.
- Svelte 5 web app: light and dark, phone and desktop, installable as a PWA (opens offline with
  a kind word, keeps no data).
- Configuration (accounts, jobs, settings) in `/config`, apart from the data in `/data`.

**Sources** ([spec/sources.md](spec/sources.md))
- `files`, `google-takeout`, `whatsapp` (export and backup), `telegram`, `signal`, `threema`,
  `mbox`, `imap` (pull, scheduled; its password encrypted in the server's configuration).
- Drop-in detection of what was handed over.

**Container**
- One image (`ghcr.io/andiwand/allod`, amd64 and arm64), two volumes; a small ffmpeg of its
  own (video previews).
- Runs as uid 1000, as your user (`PUID`/`PGID`), as root, or with a shared group (`UMASK`).
  See "Run the server with Docker" in the README.

## Order of work

Next, in this order:

1. **Mail, further:** flags pushed back and IMAP IDLE; Gmail over OAuth; deletes mirrored by
   choice; restore with IMAP `APPEND`; `.eml` and `.pst` imports. Then asking questions (LLM
   slot) and the MCP server.
2. **More messengers:** voice-message transcripts, Signal Android backup, iMessage (`chat.db`).
3. **Native phone app** (Swift, Kotlin): camera-roll backup as a push source.

Parked, to think about again: Google Photos and iCloud kept in sync continuously (beyond
Takeout), push sources and the browser extension (see "Sources" under Architecture and
[spec/sources.md](spec/sources.md)).

### Loose ends

- Answering calendar invitations (needs sending mail).
- Upload links (people without an account adding files to a folder).
- Changes to a note shown letter by letter as they are typed.

## Search and AI

Search is part of every app; models make it better.

- **Optional and pluggable.** Every app works with no model (keyword search). Models sit in
  slots: `text-embedding`, `image-embedding`, `faces`, `ocr`, `transcribe`, `llm`.
- **Local by default.** Models run on the server (ONNX Runtime) or later on the device. A cloud
  model is used only if the user connects one, per feature, and the app shows what leaves.
- **Machine output is a cache, user decisions are data.** Embeddings, faces, OCR and transcripts
  live in `.allod/` and can be rebuilt; what the user confirms goes into the files and sidecars.
- Uses: keyword and meaning search everywhere, photos by text, text in images, faces (linked to
  Contacts), speech, sorting help (suggestions only, never automatic deletes), questions over
  search results with links to the sources, and an MCP server for assistants (read-only by
  default, per app).
- Runtimes: in the server, a separate inference service (GPU), or any OpenAI-compatible endpoint
  (Ollama). Models are downloaded when a slot is filled.
- The index records which model made each vector; swapping re-indexes in the background.
- Defaults must be openly licensed (many face models forbid commercial use).
- Search across apps: each app answers the same search API; the suite merges results and joins
  on time and open identifiers, never on another app's internal ids.

## Architecture

- **Files are the truth.** Open formats (iCalendar, vCard, `.eml`, Markdown, JSON Lines,
  originals plus XMP). Indexes, thumbnails and sync state are disposable caches in `.allod/`.
- **The server is optional.** Nothing requires it for one user on one device.
- **Each app stands alone.** Apps depend on `spec/` and `packages/`, never on each other.
  Cross-app links use open identifiers (email addresses, UIDs, URLs) and degrade gracefully.
  "The suite" is only a bundle.
- **Data on disk:** one folder per app (`photos/`, `messages/<service>/<chat>/`, `files/`,
  `calendar/<calendar>/<uid>.ics`, `contacts/<uid>.vcf`, `notes/**/*.md`, `mail/<account>/…`).
  Each app also accepts any folder the user points it at.
- **Sync:** one file is one unit; content hashes and version vectors. Structured items merge
  field by field, otherwise keep both. Folder-sync tools work today; the Allod protocol adds
  partial sync, sharing and access control.
- **Server:** one image hosting the enabled apps; speaks the Allod API plus CalDAV, CardDAV and
  WebDAV.
- **Sources** bring data in: import (a handed-over archive), pull (the server fetches), push (a
  device sends). Where a service has no usable API, web sources read its website through the
  browser extension. All share one intake step; deletes at the source are not copied. See
  [spec/sources.md](spec/sources.md).
- **Google and iCloud:** the Google Photos API can't read existing libraries since March 2025,
  so history comes from Takeout and staying in step needs the extension. iCloud has no public
  API: phone app, Mac helper, or the iCloud web API (first copy only).

## Privacy from the server's admin

Built; see "Encryption" under Done and [spec/encryption.md](spec/encryption.md). Open:

- Mail and Messages read in the browser (now on the server only); encrypting per account or chat.
- Phone and desktop apps, which close the web app's weak spot (its code comes from the server).

## Technology

- **TypeScript** for the server and web (Node, current LTS, run directly without a build step).
  All logic runs on the server, so phones can start as thin uploaders.
- **Svelte 5 + Vite** for the web app; **pnpm monorepo** for all TypeScript.
- Native tools do the heavy work: exiftool, libvips (sharp), ffmpeg, Node crypto (SHA-256).
- Search index: SQLite FTS5 and sqlite-vec, one file per app in `.allod/`.
- Models: ONNX Runtime in the server; any OpenAI-compatible endpoint for LLMs.
- Later: native **Swift** and **Kotlin** apps, clients of `spec/api/`; a desktop app as the
  local server in a window; OpenDocument.core through a binding, WebAssembly or its CLI;
  Automerge for co-editing.
- Specs, not code, define the formats, so any part can be rewritten. A shared core (maybe Rust)
  only if an app needs the logic without a server.

## Repository layout

See "Layout" in [AGENTS.md](AGENTS.md). In short: `spec/` (formats; `spec/api/` planned),
`packages/` (archive, web-ui), `apps/<app>/{server,web,ios,android}/` (photos, messages, files,
documents, mail today), `sources/`, `server/` (with the shell in `server/web/`), `brand/`, `website/`, and later
`browser-extension/` and `desktop/`. Native apps share no code and follow `spec/api/`; each app
builds alone.

## Directions for later

- Federation between servers; families or groups on one server; a hosted subscription (with
  sealed libraries).
- Peer-to-peer sync without a server.
- More archives: social-media takeouts, YouTube and browser history, health data, voice memos.
- A mail front end; collaborative editing (CRDT); bookmarks and RSS.
- **Passwords (stretch goal):** KeePass (KDBX 4) vaults, synced and merged entry by entry, read
  by KeePassXC, KeePassDX and KeePassium; Google Password Manager CSV import. For Bitwarden, run
  Vaultwarden next to Allod.

## Licence

MIT. OpenDocument.core keeps its own licence and is linked as a separate library.

## Open questions

- What becomes the shared core, and in which language? Decide when an app needs it.
- Can the Google Data Portability API (EU/EEA) sync Google Photos? Its scopes list only Maps
  photos so far.
- Which openly licensed models fill the slots by default (image-text, faces, OCR, speech)?
- Sync protocol: our own, or built on WebDAV + sync tokens or Automerge's sync?
- Should Photos also take in messenger media that the Messages archive keeps?
- Name: Allod for now.
