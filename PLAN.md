# Plan

What Allod is, its borders, what is built and what comes next. Updated 2026-11-29. Anything can
still change, the name too.

## The idea

Open-source apps that keep everyday data as plain files the user owns: a replacement for Google
Photos, Contacts, Calendar, Notes, Documents, and archives of Mail and Messages.

- **Apps** you work in (Photos, Calendar, Contacts, Notes, Files, Documents) and **archives** that
  copy data in from services you keep using (Mail, Messages).
- **Local:** every app works on one device, no account; backup is copying a folder.
- **With a server** (self-hosted, maybe later hosted): sync, sharing, the web app, standard
  protocols. A peer, never the only copy.
- **Design:** calm, fast, easy to trust. Show where files are and came from, say what an action
  changes before it runs, ask when unsure, plain errors. Light and dark, phone to 4K.

## Borders

- No mail server, no messenger: Mail and Messages archive, they don't send.
- No office suite race: Documents views, converts, searches and edits lightly.
- No maps, no video calls, no home-made crypto, no lock-in, no telemetry, no ads.
- No cloud AI unless the user connects it.

## Built

What each does is in [README.md](README.md), the changes in [CHANGELOG.md](CHANGELOG.md), the
formats in the specs.

- **Photos** ([spec](spec/photos.md)): Takeout and plain imports, folders read in place, XMP
  sidecars, albums as hard links, undated and received media apart, stacks, tags and search by
  text (CLIP), "Needs you", phone backup over WebDAV; chats' pictures shown from Messages where
  they are, tagged by app and out of the timeline until asked (tags kept out of it in
  `[timeline]`).
- **Messages** ([spec](spec/messages.md)): WhatsApp exports and backups merged, Telegram,
  Signal Desktop and Signal's on-device backup, Threema; conversations across services;
  search.
- **Mail** ([spec](spec/mail.md)): Maildir, IMAP sync (presets, Gmail labels), mbox and Takeout,
  threads and search, HTML in a sandbox.
- **Files** ([spec](spec/files.md)) and **Documents** ([spec](spec/documents.md)): the server's
  folders, or all files by date and label whatever their folder; files released from their folder
  and put back, or shown in several; WebDAV (by label too), a bin, zips; Office files and PDFs
  shown, searched and edited, also together.
- **Notes** ([spec](spec/notes.md)): Markdown, notebooks, checklists, Keep import; changes made at
  once merged.
- **Calendar** ([spec](spec/calendar.md)) and **Contacts** ([spec](spec/contacts.md)): `.ics`
  and `.vcf`, CalDAV and CardDAV with sync tokens, month/week/day, tasks, invitations from Mail;
  kept in step with iCloud or any CalDAV/CardDAV account.
- **Search** across all apps.
- **Encryption** ([spec](spec/encryption.md)): a key per user made in the browser (age,
  post-quantum); Files, Photos, Mail and Messages; decrypt in the browser or on the server;
  sharing with members; `allod seal open`.
- **Sharing** ([spec](spec/sharing.md)): library members; files and folders with people here or by
  link, to view or edit; links to albums; a port of its own for the internet that opens only
  share links.
- **Server:** accounts, quotas, shared libraries, imports by drop-in, a PWA, one Docker image.

## Next

1. **Google and iCloud, kept in step** (choices for the user, see [spec/sources.md](spec/sources.md)):
   - Google sign-in (OAuth, a client the admin registers once), for Calendar and Contacts over
     CalDAV/CardDAV, scheduled Photos Takeouts fetched from Drive, and Gmail.
   - iCloud Photos through the iCloud website's API; or icloudpd's folder, read in place.
2. **Mail, further:** flags pushed back, IMAP IDLE, Gmail over OAuth, deletes mirrored by
   choice, restore with `APPEND`, `.eml` and `.pst` imports; then questions over mail (LLM) and
   an MCP server.
3. **More messengers:** voice-message transcripts, reactions and polls kept as such, iMessage.
4. **Phone app** (Swift, Kotlin): camera-roll backup.
5. **Phone backup, a desktop app** (Tauri 2, in `desktop/`; see [`spec/desktop.md`](spec/desktop.md)):
   a phone plugged in, or over Wi-Fi; nothing is installed on it. The user picks what they want
   (photos, WhatsApp chats, Signal chats, the whole iPhone, …) and the app guides them through
   it step by step: what to tap on the phone, checked by the app itself, which moves on when it
   is done (USB debugging on, the messenger's backup turned on with a key that can be read, a
   fresh backup made). Done again, it copies only what is new. It syncs to a folder (a plain
   copy of the phone, readable without Allod, which Allod can read in place) or straight to the
   server. Allod's sources do the decrypting and merging, so the app only lists, compares and
   copies; it never stores a key. Built: the Android tasks (photos, WhatsApp, Signal, voice memos
   and documents) to a folder or the server (WebDAV, leaving out what a Photos library has
   already, by hash), over USB; released as `desktop-vX.Y.Z`.
   - **Android** over the adb protocol (a Rust client in the app, straight over USB; wireless
     debugging through Google's `adb` for now): WhatsApp's end-to-end
     encrypted backup (with its 64-digit key) and `Media/`, Signal's on-device backup, the
     camera roll and screenshots, voice memos, downloads and documents. Not reachable without
     root: apps' own data (hence the messengers' backups).
   - **iPhone** over USB (libimobiledevice): the camera roll, and the full local backup, which
     holds Messages (iMessage, SMS), WhatsApp's database, call history and notes; an encrypted
     one needs its password.
   - **Later:** the server does the same with the phone plugged into it or over Wi-Fi.
   - **Open:** SMS and call history on Android (`content query` over adb, to try; else a helper
     installed, run and removed in one go, or left out); wireless debugging without Google's
     `adb` (pairing, TLS).
   - **And back:** media deleted from the phone put back from Allod; a history (exports and
     backups merged) written as a backup the messenger restores (WhatsApp's, Signal's), on a
     new phone or the same one. Also trimmed: only a time span (the last two years, or from a
     date on), only some chats, or without old media, so the phone stays small while Allod
     keeps everything. Open: whether the messengers take a backup they didn't write (their
     databases change with their versions; Signal's format is documented and versioned,
     WhatsApp's isn't), and how to keep that safe to try.


Parked: the browser extension (reading Google Photos' website). Not possible: Google Photos'
API and the Data Portability API don't give the library (2025, 2026); the Picker gives up to
2,000 chosen items.

## Open items

Known gaps of what is built, by app. Details in each spec's open points.

- **Calendar:** answering invitations (needs sending mail); a cancelled invitation from Mail is
  added like any other, not removed; subtasks and repeating tasks in the web.
- **Calendar and contacts accounts:** one way only (changes made here aren't sent there); Google
  needs its sign-in (see Next).
- **Mail:** see Next; Gmail labels pushed back; exporting a folder as mbox.
- **Messages:** reactions, edits and polls from backups; Signal Desktop and Signal's backup
  merged (now the same messages twice); attachments opened as documents, as in
  Mail.
- **Notes:** changes shown letter by letter as typed; a rich editor.
- **Photos:** AV1 videos get no preview (the image's small ffmpeg has no AV1 decoder); a better
  date arriving later doesn't move the file; open questions in [spec/photos.md](spec/photos.md).
- **Files:** who a folder is shared with sees what it only shows, if its owner says so; a label
  given or taken over WebDAV; a label renamed or removed everywhere at once; an encrypted file
  replaced over WebDAV loses its labels (the server can't read them).
- **Encryption:** Mail and Messages read in the browser (now on the server only); encrypting per
  mail account or chat; matching a WhatsApp export with a backup isn't done for encrypted chats;
  command-line imports into an encrypting Messages archive (the server names its chats).
- **Sharing:** links that only let people add files; links to a note or a calendar; things shared
  with a user over WebDAV and in search.
- **Server:** syncs (mail, calendar and contacts accounts) don't check the owner's quota.
- **Apps:** phone and desktop apps (they close the web app's weak spot).

## Search and AI

- Every app works without a model; models fill slots (`text-embedding`, `image-embedding`,
  `faces`, `ocr`, `transcribe`, `llm`).
- Local by default (ONNX Runtime on the server, or an OpenAI-compatible endpoint like Ollama). A
  cloud model only if the user connects one, and the app shows what leaves.
- Machine output is a cache in `.allod/`; what the user confirms goes into the files.
- **Text in scans:** PDFs and images in Files and Documents that carry no text are read in the
  `ocr` slot, whatever brought them in (a scanner, an upload, a folder read in place), so they are
  searched; the text is a cache in `.allod/`. The `llm` slot can then suggest a name,
  labels and a folder, which the user confirms.
- Defaults must be openly licensed.

## Architecture

- **Files are the truth;** indexes, thumbnails and sync state are caches in `.allod/`.
- **Each app stands alone:** apps depend on `spec/` and `packages/`, never on each other; links
  between them use open identifiers (addresses, UIDs, URLs).
- **Sources** bring data in: import (a handed-over export), pull (the server fetches), push (a
  device sends). One intake step; deletes at the source are not copied
  ([spec/sources.md](spec/sources.md)).
- **Sync:** one file is one unit; structured items merge field by field, else both are kept.
- **Google and iCloud:** Google Photos comes through Takeout (scheduled, fetched from Drive);
  iCloud Photos through its website's API. Calendars and contacts over CalDAV and CardDAV.
- **The web app's weak spot:** its code comes from the server. Native apps close it.

## Technology

TypeScript on Node (run directly), Svelte 5 + Vite, a pnpm monorepo. exiftool, sharp, a small
ffmpeg, SQLite FTS5. Later: Swift and Kotlin apps on `spec/api/`, a desktop app, Automerge for
co-editing. Layout: see [AGENTS.md](AGENTS.md).

## Later

- Federation between servers, groups on one server, a hosted subscription.
- Peer-to-peer sync without a server.
- More archives: social-media takeouts, browser history, health data, voice memos.
- Passwords as KeePass (KDBX 4) vaults, maybe.
- **Scanner** (phone camera), a project of its own (name open): pages found and straightened,
  cleaned up, several into one PDF with the text in it (OCR on the phone), named by date and what
  it says. Standalone, saving on the phone or to any WebDAV folder (Nextcloud, a NAS); Allod is
  one place to save to, into Files or Documents, where the text is searched and a model can
  file it.

## Open questions

- A shared core (maybe Rust), and when?
- Our own sync protocol, or WebDAV + sync tokens, or Automerge's?
- Which openly licensed models by default?

MIT licence; OpenDocument.core keeps its own.
