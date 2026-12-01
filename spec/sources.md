# Sources

Draft, 2026-11-29. How data gets into an Allod app. The first user is Photos (layout in
[`photos.md`](photos.md)); Messages and Mail use the same model, Calendar and Contacts will.

## Kinds

| Kind       | Who starts it        | Examples |
| ---------- | -------------------- | -------- |
| **Import** | the user, once       | a Takeout zip or folder, Apple's data copy, a WhatsApp chat export |
| **Pull**   | the server, on a schedule or over an open connection | Takeout zips in Google Drive, iCloud Photos web, IMAP with IDLE |
| **Push**   | a device or service, when it has something new | the phone app, a Mac helper reading Photos.app, webhooks (Gmail push) |

Push is the way to get data without polling. It is also the only kind that works the same for
every phone, whatever cloud it uses.

**Web sources** read a service through its website where it offers no usable API (Google Photos,
iCloud). They are pull or push depending on where they run: in the browser extension they push,
on the server they pull. They follow extra rules, see "Web sources" below.

## Configuration (planned)

Today imports are started by hand: on the command line or on the website (by upload, or from
the server's import folders), with their options there (`--album-prefix`, `--me`, …). Sources
that run by themselves will be listed in the app's `allod.toml`, next to the layout:

```toml
[[sources]]
id = "google-takeout"
type = "google-takeout"          # import
path = "/data/inbox/takeout"     # folder with the .zip / .tgz parts

[[sources]]
id = "takeout-drive"
type = "google-drive-takeout"    # pull
account = "me@gmail.com"         # credentials are in the server's state, not here
every = "1d"

[[sources]]
id = "iphone"
type = "push"                    # the phone app, paired on the website
device = "iPhone 15 Pro"
albums = "keep"                  # keep the source's albums, or "ignore"
```

Options every source has:

- `albums`: `keep` (create the source's albums under `albums/`) or `ignore`.
- `album_prefix`: put the source's albums in a folder, for example `"Google"`.
- `deletes`: `ignore` (default) or `mirror`. Leaving a service must never lose data, so a delete
  at the source is not copied unless the user asks for it.

## Intake

Every source turns what it reads into **items** and hands them to the app's intake. The intake is
the only part that writes to the library.

An item has:

- the bytes (a stream; it may be large)
- the original name, and the id at the source
- metadata the source knows that may not be in the file (capture time, place, description,
  favourite, archived, the albums it is in, what it pairs with)

The intake does, in order:

1. Hash the bytes (SHA-256) while writing them to a temporary file in the library's file system.
2. If the hash is already in the library: add the provenance and albums to the existing sidecar,
   then stop.
3. Merge the metadata: what is in the file wins, the source fills the gaps. Decide the capture
   time with its confidence and the origin (see "Capture time" and "Own photos and received
   media" in `photos.md`).
4. Apply the origin rules (`library`, `received` or `skip`), pick the name from the layout
   template, move the file into place, write the sidecar.
5. Create the album folders and links.

Every step can run again: a source that crashes halfway can start over without making
duplicates.

## Source state

Each source keeps its progress in `.allod/sources/<id>/`: cursors, the ids it has seen, the
parts of an archive it has finished. It is a cache: if it is lost, the source reads everything
again, and the hash check skips what is already there. Only time is lost.

Credentials a pull source needs to run by itself (today: a mail account's IMAP password; later
OAuth refresh tokens, Apple session cookies, device tokens) are kept in the server's
configuration (`ALLOD_CONFIG`, apart from the data), encrypted (AES-256-GCM, with a key in
`secret.key` that only the server's user can read), never in a library and never sent back to a
browser. Secrets given for one import (a backup password, a database key) are kept in memory
for that import only, never stored.

## Push protocol (planned)

For the phone app, the Mac helper, and anything else that sends data:

1. **Pairing.** The user adds a device on the website and gets a code (or QR code). The device
   exchanges it for a device token. Each device is its own source and can be revoked.
2. **Check.** The device sends a list of hashes it wants to upload (`POST /api/sources/<id>/check`)
   and gets back the ones the server does not have. Hashing on the phone costs battery, so the
   device may send a cheap key first (size + capture time + its local id) and the server answers
   which it has seen.
3. **Upload.** Resumable uploads ([tus](https://tus.io/)), because phones lose the connection.
   Metadata goes along as JSON.
4. **Done.** The server answers with the final name, so the device can show what is backed up.

Webhook sources (Gmail's push notifications, later) use the same idea: the notification only says
"something changed", and the source then pulls the changes.

## Web sources (planned)

Some services have no API that gives a user their own data (Google Photos since March 2025,
iCloud always). Takeout and similar exports get the history out; staying in step while the user
still uses the service needs reading the service's website. That is brittle by nature, so web
sources are built to break safely and to be fixed fast.

### Rules

- **Read-only.** A web source never uploads, deletes, edits or changes settings at the service.
- **The user's own session.** It runs as the user, logged in the normal way (password, 2FA,
  passkeys). Allod never stores the service's password.
- **Gentle.** Requests are rate-limited, back off on errors, and stop on a captcha or a
  security challenge. The source then tells the user instead of retrying harder. The risk is the
  service restricting the account; the user is told so when they add the source.
- **The service's web API, not its page layout.** Web front ends load their data through
  internal calls that return structured data (ids, times, albums). They change less often than
  the HTML, so adapters use them where they can and read the page only where they must.
- **One adapter per service**, behind the normal source interface: `list(cursor)` gives item
  references with metadata, `fetch(ref)` gives the bytes. Everything after that is the normal
  intake: hashing, dates, origins and layout rules stay the same, so a broken adapter cannot
  damage the library.
- **Fail loudly.** Every response is checked against a schema. Something unexpected stops the
  source with "adapter out of date"; it never guesses. Takeout remains the fallback.

### The browser extension (first)

Web sources run first in the **Allod browser extension** (Manifest V3, Chrome and Firefox):

- It is paired with the server like a device (see "Push protocol") and pushes what it reads.
- It uses the browser's existing login for the service, so Google or Apple see an ordinary
  session, and 2FA and passkeys just work.
- It asks for host permissions only for the services the user enables.
- It syncs on a schedule while the browser is open, and on demand from its popup. Progress and
  errors show in the popup and on the server's website.
- Before downloading, it asks the server which items it already has by the service's item id
  (the cheap key of the push protocol), so a run only fetches what is new.

Adapters ship inside the extension (stores do not allow loading code remotely), so an adapter
fix is an extension release. Store review can take days; Firefox also allows signed
self-distribution, which is faster.

Later, the same adapters can run on the server in a headless browser (Playwright), after the
user logs in once through a browser window on the server's website. That syncs without a
browser open, but sessions expire sooner and bot detection is more likely.

### Keeping adapters working

LLMs help to maintain the adapters; they are never in the data path:

- **Daily check.** CI runs each adapter against a test account and compares the result with
  recorded examples. A break is known within a day, usually before users notice.
- **Repair.** On a break, a coding agent gets a fresh recording of the web traffic (HAR) and the
  failing tests, updates the adapter, and a person reviews and releases the fix.
- **Not at runtime.** No model drives the browser during a sync: it would be slow,
  unpredictable, and would send the user's private pages to a model.

## Photo sources

### `google-takeout` (import)

Takes the `.zip` or `.tgz` parts of a Google Photos Takeout, without unpacking them first.

What the source must handle:

- Year folders (`Photos from 2019/`, `Fotos von 2019/`, in the account's language) are not
  albums. Other folders are albums, with a `metadata.json` holding the title; their files are
  copies of files in the year folders, so the hash check makes them links. A folder that looks
  like a year but has an album `metadata.json` ("Italy 2024") is an album.
- The trash folder and items with `trashed: true` are not imported; the archive folder and
  `archived: true` set `allod:archived`.
- Google's time (`photoTakenTime`) is `medium`, except when it is within a minute of the upload
  time (`creationTime`), or when more than 25 files share it to the minute: then it is only a
  guess (see "Capture time" in `photos.md`). The device folder
  (`googlePhotosOrigin.mobileUpload.deviceFolder`) feeds the origin.
- The source remembers what it imported (`.allod/sources/<id>/done.txt`, by path and size),
  so running it again on the same parts skips them without hashing.
- Each file has a JSON sidecar with `photoTakenTime` (UTC seconds), `geoData`, `description`,
  `favorited`, `archived`, `people`. Its name is not reliable: it is cut to about 46 characters,
  may be called `.supplemental-metadata.json` (also cut), and for `IMG(1).jpg` it is
  `IMG.jpg(1).json`. Match by every known pattern, then by the title inside the JSON.
- Edited versions come as `…-edited.jpg` (in the account's language); Live Photos as a `.heic`
  or `.jpg` plus a `.mp4` or `.mov`.
- Photos stored as "storage saver" are re-encoded; there is no original to get back.

### `files` (import)

Photos and videos as they are: loose files, folders, `.zip`, `.tgz`. Everything goes through
the normal intake (dates from the files, copies, tags).

- **Albums from folders:** a file's album is its nearest folder that isn't one every camera,
  phone or computer makes (`DCIM`, `100APPLE`, `Camera`, `2024`, `2024-05`, `Downloads`,
  `WhatsApp Images`, …). Files at the top of an archive go to the archive's album, its name
  without what a download adds (`Summer-20240501T101010Z-001.zip` → "Summer").
- **Pairs:** files with the same name in the same folder are one item (a Live Photo's picture
  and video, RAW and JPEG); loose files only within the folder they come from.
- **Unreadable files** are reported (`errors`) and the rest is imported.
- **Skipped:** hidden files, `__MACOSX/`, NAS thumbnail folders (`@eaDir`), and files that are
  no photo or video (counted as "ignored").
- **Dates:** a file's modification time is only a hint (`dateGuess`); in the web app it is the
  file's date on the uploader's computer.

## What was dropped in

The web app's import page takes anything and asks the server what it is
(`POST /api/imports/detect`), by names only, never by reading files:

| Found | Import (source) |
| ----- | --------------- |
| anything below `Takeout/Drive/` (pictures too) | `google-drive` (into a Files library) |
| `Google Photos/` (or `Google Fotos/`), `*.supplemental-metadata.json` | `google-takeout` |
| `msgstore*.db` (`.crypt15`, `.crypt14` or decrypted), `ChatStorage.sqlite`, `Manifest.db` at the top | `whatsapp-backup` |
| `_chat.txt`, `WhatsApp Chat …txt` | `whatsapp` (`whatsapp-export`) |
| `result.json` | `telegram` (`telegram-export`) |
| `sql/db.sqlite` | `signal` (`signal-desktop`) |
| `signal-backup-…/main` | `signal-backup` |
| `message_*.csv`, `group_message_*.csv` | `threema` (`threema-backup`) |
| `*.mbox`, `*.mbx`, `X.mbox/mbox` (Takeout's `Takeout/Mail/`, Apple Mail, exports from Thunderbird) | `mbox` |
| photos and videos | `files` |

The import names are what the API and the job queue use; the source ids (in brackets where they
differ) are what the libraries record.

**Uploads are kept.** An upload an import has read (done or failed) leaves the page's batch and
is kept 7 days (`doneAt`, `expiresAt`), then removed with the bins' daily round. What the page
couldn't tell is set aside (`POST /api/uploads/aside`) and kept until the user removes it. The
page lists both as Recent uploads: back into the batch (`POST /api/uploads/again`), into the
user's Files (the Files upload route), or removed. A file chosen again with the name and size of
a recent upload is compared by the SHA-256 of three 1 MiB pieces (start, middle, end;
`POST /api/uploads/<id>/same`); the same, the kept upload is used and nothing is sent. They
count towards the user's space; when the quota needs room, kept (imported) ones go first, the
oldest first; set-aside ones only by the user. Expiry skips an upload an import is about to
read.

One archive may hold several of these (a Takeout part with Contacts and Calendar): it goes into
each import, and photos count only when nothing else is found. Each import takes only its own:
anything below `Takeout/Drive/` is Drive's, and Google Photos leaves pictures in a folder with a
vCard (contacts' photos). A zip's names are read in full
(they cost nothing); a `.tgz` is read from start to end, so there the first thing found is what
it is. The page starts the imports together (`POST /api/jobs/batch`), and an upload stays until
the last import that reads it has run. A Takeout part with nothing to import says what it holds
(`Mail/User Settings`) instead of "can't tell".

**Google Drive** (`google-drive`): the files below `Takeout/Drive/` with their folders, into a
folder of a Files library ("Google Drive" unless the user names another), encrypted on arrival
where that folder encrypts. Google Docs, Sheets and Slides come as Office files. Importing again
leaves a file that is there with the same bytes, and puts one that changed next to it
("todo (2).txt"), as Files never overwrites.

**From a link.** Instead of an upload, the user may give download links; the server fetches each
into an upload of its own (`POST /api/uploads/link`), which is then told and imported like any
other. The link is opened at once, so what is wrong with it is said before anything is stored:
a web page instead of a file (`text/html`), a sign-in page or 401/403, nothing there. The name
comes from `Content-Disposition`, else the address; a name without an extension gets the one its
first bytes show (`.zip`, `.tgz`, `.tar`). A size not given is 0 until the file is all there.
Rules: `http` and `https` only, no user name in the link; every address on the way (redirects
too) must be public, checked on connecting, so a name that resolves into the server's network is
refused like the address itself; the quota and the free disk are limits. A dropped connection
goes on from the bytes on disk with a range request (`If-Range` with the ETag), up to six tries; after a restart of the
server it goes on by itself, unless the user paused it (`POST /api/uploads/<id>/pause`); a link
that failed or was paused goes on with `POST /api/uploads/<id>/retry`. Google Drive's and Dropbox's
sharing pages are turned into their downloads. Google Takeout's own links need the user's
Google sign-in, so they don't work here: Takeout delivered to Drive and shared does.

An archive is looked at for its first 5,000 names. A dropped folder comes as many uploads, one per
file, each knowing where it was in the folder; the server tells it by all its names together and,
for the import, puts it together again with hard links (no copies). The user then only says which
library each part goes to (when there is a choice) and what the source needs (a key, a password).

### `google-drive-takeout` (pull, planned)

A scheduled Takeout (every two months for a year) delivered to Google Drive. The source signs in
with OAuth (`drive.readonly`, or `drive.file` if that suffices), waits for new Takeout parts,
downloads them and runs them through `google-takeout`. Google counts the parts against the Drive
quota, so the source can delete them after a successful intake if the user allows it.

### `google-photos-web` (web source, extension, planned)

Reads Google Photos through its website, for the time a user still uses it. It adds what Takeout
can only give every two months and the phone app cannot give at all:

- changes to albums and album membership,
- edits made in Google Photos,
- shared albums, including what other people add to them,
- photos from devices without the Allod phone app,
- descriptions, favourites and archived flags.

Items are matched by Google's media id first, then by hash, so items already imported from
Takeout are not downloaded again. Deletes in Google Photos are not copied (`deletes = "ignore"`).

To verify against a Takeout of the same items before relying on it: whether web downloads give
the original bytes with all metadata (location in particular), and how Live Photos and edits
come out.

### `icloud-web` (web source, planned)

A web source like `google-photos-web`. A first version can use the unofficial iCloud web API (as [icloudpd](https://github.com/icloud-photos-downloader/icloud_photos_downloader)
uses). Needs the Apple ID password and a 2FA code on the website, Advanced Data Protection off
and web access on. Sessions expire after a few weeks and need a new 2FA code. Gives originals,
albums, Live Photos and edits. Good for a first copy; it may break when Apple changes things.
Later it moves into the browser extension, which avoids keeping the Apple ID password and 2FA
on the server.

### `apple-photos` (push, Mac helper, planned)

A small Mac program that reads the Photos.app library through PhotoKit (or the library database,
as osxphotos does) and pushes to the server. Needs "Download Originals" on that Mac. Reliable,
with albums, pairs and edits.

### `push` (the phone app, planned)

The camera roll of the phone: PhotoKit on iOS (the whole iCloud library, with albums), MediaStore
on Android. Comes with the phone app; the hard part is background upload on iOS.

## Message sources

### `whatsapp-export` (import)

WhatsApp's "Export chat" (with media), from iPhone or Android, in any language: a `.zip`, the
unpacked folder, or the `.txt` with the media beside it. One export is one chat.

- Lines start with a date and time: `[01.05.24, 14:30:12] Name: …` on iPhone,
  `01/05/2024, 14:30 - Name: …` on Android, with 12- or 24-hour times. Day and month order is
  read from all dates of the chat; when every date fits both, day/month is assumed and the
  user told (`--date-order` overrides).
- Lines without a date continue the previous message.
- System lines: iPhone marks them with U+200E, Android writes them without "name: ".
- Media: a line that names a file of the export ("<attached: NAME>", "NAME (file attached)"
  in the phone's language), or a WhatsApp media name (`IMG-20240501-WA0003.jpg`) whose file the
  export lacks; then the message is `omitted`, as with "<Media omitted>".
- The chat's title comes from the export's name ("WhatsApp Chat with Anna", "WhatsApp Chat
  mit Anna", "WhatsApp Chat - Anna") or `--title`.
- Times are the phone's local time without a zone: read in the archive's `default_timezone`.
  Ids use the time as written, so a change of zone doesn't duplicate messages.
- Exports have limits (fewer messages with media) and carry no reactions, replies or edits.
  The backup source below has the replies and all media.

### `telegram-export` (import)

Telegram Desktop's export (Settings → Advanced → Export Telegram data, or a chat's Export chat
history) in machine-readable JSON, as a folder or `.zip`. One `result.json` holds one chat, or
in a full export all chats under `chats.list` (and `left_chats`).

- Times from `date_unixtime` (UTC seconds), shown in the archive's zone.
- Message ids from the chat's id and Telegram's message id: stable across exports.
- The chat's id goes into `chat.toml`, so a renamed chat stays one folder.
- `text` is a string or a list of pieces (bold, links …): flattened to plain text.
- Media: `photo` and `file` paths relative to `result.json`; "(File not included …)" when the
  export left them out → `omitted`. Polls, places and contacts become text.
- Your own messages: `from_id` is `user<id>` of `personal_information`.
- Replies (`reply_to_message_id`), edits and forwards are kept.

### `signal-desktop` (import)

The data folder of Signal Desktop (`~/Library/Application Support/Signal`, `~/.config/Signal`,
`%APPDATA%\Signal`): `config.json`, the SQLCipher database `sql/db.sqlite` and
`attachments.noindex/`. Continuous in principle: run it again for what is new.

- The database key: `key` in `config.json` (older versions), or `encryptedKey` encrypted with
  Electron's safeStorage: on macOS with the Keychain item "Signal Safe Storage" (PBKDF2, 1003
  rounds), on Linux with libsecret or the fallback password; else the user gives it (`--key`).
  The import has to run where Signal Desktop is, or get the key.
- Conversations and messages are JSON rows; names from the contact, the profile, or the number.
- Attachments of newer versions are encrypted on disk (`version: 2`, `localKey`): IV,
  AES-256-CBC, HMAC-SHA256; checked, decrypted, padding cut to `size`.
- Kept: text, media, stickers, voice messages, replies (`quote`), edits, calls (as system
  lines), group changes. Left out: key changes, safety-number and profile updates, erased and
  deleted-for-everyone messages.

### `signal-backup` (import)

Signal's on-device backup (Signal → Settings → Chats → Chat backups, on Android or iPhone), the
format Signal also uses for its own cloud backups: a folder `SignalBackups` with snapshots
(`signal-backup-<time>/`: `metadata`, `main`, `files`) and the attachments in `files/<2 hex>/`.
The newest snapshot is read. Run it again for what is new.

- **The key** is the account's recovery key (the Account Entropy Pool): 64 letters and digits,
  shown in groups when backups are turned on, in capitals, with the letter O shown as `#` and
  the digit 0 as `=` (Signal does this so they can't be mixed up); read back the same way. It is
  asked for, never stored.
- **Keys** as libsignal derives them: backup key = HKDF-SHA256(recovery key,
  `"20240801_SIGNAL_BACKUP_KEY"`); the backup id from `metadata` (AES-256-CTR with the key
  HKDF(backup key, `"20241011_SIGNAL_LOCAL_BACKUP_METADATA_KEY"`)); HMAC and AES keys =
  HKDF(backup key, `"20241007_SIGNAL_BACKUP_ENCRYPT_MESSAGE_BACKUP:"` ‖ backup id, 64).
- **`main`**: an optional forward-secrecy prefix (`SBACKUP\x01`), then IV ‖ AES-256-CBC ‖
  HMAC-SHA256 over the rest; inside, gzip of length-delimited protobufs (`Backup.proto`):
  `BackupInfo`, then frames with the account, recipients, chats and chat items in order.
- **Attachments**: a file named hex(SHA-256(plaintext hash ‖ local key)), encrypted with the
  attachment's local key (IV ‖ AES-256-CBC ‖ HMAC); checked, decrypted, padding cut to its size,
  and its content checked against the plaintext hash. One that isn't in the backup (never
  downloaded) or doesn't match is `omitted`.
- **Kept:** text (long texts from their file), media, stickers, voice messages, view-once media
  still there, contact cards and polls as text, replies, edits (marked), calls and group
  changes as system lines, reactions (`Reaction{emoji, author, sent, sortOrder}` in a standard
  message's field 6, a contact's, sticker's or view-once message's field 2, in Signal's order).
  Left out: messages deleted for everyone, payments, badges, other updates.
- **Chats:** contacts by the name Signal shows (nickname, the phone's contact, the profile),
  groups by their title, "Note to Self"; a contact's chat is found again by its ACI, a group's
  by a hash of its master key. Message ids: the chat, the author and the time it was sent;
  a reply finds its message by the same two (the quote names both).
- **Checked:** the backup's version (a newer one is refused, not misread), and how far it
  unpacks.
- **Open:** a chat imported from Signal Desktop and from a backup isn't merged yet (Desktop's
  messages have ids of their own, its groups another id): the same messages would be there
  twice.

### `threema-backup` (import)

Threema's data backup on Android (Settings → Backups → Data backup): a ZIP encrypted (AES) with
the backup password, or the unpacked folder.

- `contacts.csv` and `groups.csv` name people and groups; `message_<identity>.csv` is a direct
  chat, `group_message_<id>-<creator>.csv` a group (with the sender in `identity`).
- Columns are read by name; times may be epoch milliseconds or text (read in the archive's
  `default_timezone` when they carry no offset).
- Media in `message_media_<uid>` / `group_message_media_<uid>`, described by JSON in the body
  (file name, MIME type, caption).
- The backup doesn't say who the user is: `--me` names them.
- Threema on iPhone has no export of messages; only a move to another phone.

The Signal and Threema formats are read as documented by their apps and by the tools that read
them; they change with app versions, so real backups are the test that counts.

### `whatsapp-backup` (import)

The full history from a phone backup, including replies and all media, without the limits of
exports. It goes into the same `whatsapp/<chat>/` folders; how it merges with chats from exports
is in [`messages.md`](messages.md) ("Exports and backups").

- **Android:** `msgstore.db.crypt15` from `Android/media/com.whatsapp/WhatsApp/Databases/`,
  decrypted with the 64-digit key of the end-to-end encrypted backup (Settings → Chats → Chat
  backup; `--key`, spaces allowed, or the path of `encrypted_backup.key`); media from the
  WhatsApp folder's `Media/`. Older `.crypt14` with the `key` file from a rooted phone (next to
  the backup or as `--key`). An already decrypted `msgstore.db` works too. The path can be the
  WhatsApp folder, a folder above it, `Databases/` or the database file; the newest dated
  backup (`msgstore-YYYY-MM-DD.1.db.crypt15`) is used when there is no `msgstore.db.crypt15`.
- The format (as read by wa-crypt-tools): a varint-sized protobuf header (`BackupPrefix`; the IV
  in field 3 for crypt15, field 2 for crypt14), AES-256-GCM of the zlib-compressed database, the
  16-byte tag, and an MD5 of everything before it (checked; missing in multifile backups). The
  crypt15 key is the root key through HMAC-SHA256 (zero salt, "backup encryption", counter 1).
  The decrypted copy lives in `.allod/tmp` during the import and is deleted after it.
- The database in WhatsApp's schema since about 2022 (`message`, `chat`, `jid`,
  `message_media`, `message_quoted`, `message_system`, `jid_map`); the older one (`messages`) is
  refused with a message. LIDs are mapped to phone numbers where `jid_map` has them.
- msgstore.db has no names for people: `wa.db` next to it (from a rooted phone) names them;
  else the number ("+43…"). Groups have their subject. The user is `--me` (default "Me").
- **iPhone:** `ChatStorage.sqlite` with `Message/Media/`, as WhatsApp's shared container folder
  or inside an unencrypted iTunes/Finder backup (found through `Manifest.db`, domain
  `AppDomainGroup-group.net.whatsapp.WhatsApp.shared`, file at `<fileID[0:2]>/<fileID>`).
  Encrypted backups are refused: make an unencrypted one or decrypt it first. Names come from
  the chat (`ZPARTNERNAME`), the group member or the push name.
- Kept: text, captions, media (images, video, voice and other audio, documents, stickers),
  replies, locations, contacts (as a line), group events with a readable text (created,
  renamed, added, removed, left …), and on Android reactions (`message_add_on` with
  `message_add_on_reaction`: the emoji, who, when; an empty one was taken back). Left out:
  deleted messages, status updates, broadcasts and channels, security-code and encryption
  notices, edits, polls, calls, and reactions from an iPhone (kept in a protobuf blob not read
  yet).
- Message ids from the chat's jid and WhatsApp's key id (`key_id` on Android, `ZSTANZAID` on
  iPhone): the same on both, stable across backups. The chat's jid is its `id` in `chat.toml`.
- Times: Android has milliseconds since 1970, iPhone seconds since 2001 (UTC).

The tables and columns are read as WhatsApp-Chat-Exporter reads them and looked up before use;
they change with WhatsApp versions, so real backups are the test that counts.

## Mail sources

Both put each message once per account (by its fingerprint, see "Dedupe" in
[`mail.md`](mail.md)), never bring back mail deleted in Allod, and skip what isn't mail
(counted as `damaged`) without stopping.

### `imap` (pull)

Copies an IMAP account into the archive and keeps it in step. Settings in the account's
`account.toml` (host, port, TLS or STARTTLS, user, how often); the password in the server's
configuration, encrypted (see "Source state"). Gmail, iCloud, Outlook and most others need an
app password; OAuth is not supported yet. Uses [imapflow](https://github.com/postalsys/imapflow)
(MIT).

- **Folders:** every folder that can hold mail (not `\Noselect`), laid out as folders on disk.
  **Gmail** (the server has `X-GM-EXT-1`): only "All Mail" (`\All`), once, with `X-GM-LABELS`
  as labels and the folder chosen by them (see "labels.jsonl" in `mail.md`); Spam and Trash are
  left out, as All Mail leaves them out.
- **New mail** by UIDVALIDITY and the last UID per folder (`.allod/sources/imap/<account>.json`):
  flags, size, date and Message-ID first, then the bodies of what isn't there yet, 50 at a time.
  The state is saved after each batch, so a sync that broke off goes on from there. When a
  folder's UIDVALIDITY changes, it is read again (nothing is stored twice).
- **Flags:** for messages seen before, the server's flags (and Gmail's labels) are fetched again
  (only what changed since the last MODSEQ when the server has CONDSTORE); they replace the local
  ones only where they changed on the server. Flags changed in Allod are not sent back yet.
- **Deletes on the server** are not copied: an archive keeps what it has.
- **Runs** as a job: when the account is added (after the login is tried), on "Sync now", and
  on its schedule (every 15 minutes by default; the server looks once a minute which accounts
  are due). One sync per account waits at a time; mail jobs run apart from imports, so a first
  sync of many years doesn't hold up a photo import. A broken connection is tried twice more;
  a refused password is not tried again until the settings change. Errors are kept in plain
  words for the web app ("the server refused the username or password …").
- `allod mail sync --library <folder> --account <name>` does the same from the command line.

### `mbox` (import)

`.mbox` files, read as a stream (a Takeout's 30 GB "All mail Including Spam and Trash.mbox"
takes the memory of its largest message), also straight out of a Takeout `.zip` or `.tgz`, or a
folder of them.

- Messages start at a `From ` line (with a time) after an empty line; `>From ` lines lose one
  `>` (mboxrd). The `From ` line's date is when the message arrived.
- **Google Takeout:** `X-Gmail-Labels` decide the folder and are kept as labels, as for Gmail
  over IMAP; Opened, Unread and Starred are the flags.
- **Other mbox files** go to a folder named after the file (`Inbox.mbox` → `INBOX`,
  `Work.mbox/mbox` from Apple Mail → `Work`); flags from `Status`, `X-Status` and
  `X-Mozilla-Status`; without any, archived mail counts as read.
- **The account** is given (`--account`, or on the import page), else the address most of the
  first 200 messages were delivered to (`Delivered-To`).
- Importing the same file again adds nothing.

## Calendar and contacts accounts

### `caldav`, `carddav` (pull)

Keeps a Calendar or Contacts library in step with an account elsewhere: iCloud, Fastmail,
Nextcloud, any CalDAV or CardDAV server, with an app password (Google needs OAuth: planned, see
below).

- **Settings** in the library's `accounts.toml` (`[[account]]` with name, url, username, every,
  deletes); the password in the server's configuration, encrypted, as for mail. The state (sync
  tokens, etags, which item is which file) in `.allod/sources/dav/`, a cache.
- **Found:** the principal from the server's address (`/.well-known/caldav` or `/carddav`), its
  calendar or address book home, the collections in it (calendars without events or tasks left
  out). Each becomes a collection here, its name and colour followed, marked
  `source = "<account>"` in its `calendar.toml` / `addressbook.toml`.
- **Copied:** what changed since the last sync, by the collection's sync token (RFC 6578) when
  the server has one, else by etags; items fetched with multiget, 50 at a time. An item keeps its
  name there if it is a fine file name, else it is named after its UID.
- **One way.** Changes are made there (on the phone); here the collection is read only (the web
  app, and CalDAV and CardDAV, refuse changes and say where to make them). Deleted there:
  deleted here too, or kept, as the account says. A collection gone there stays here as an
  ordinary one. Removing the account keeps its collections, or removes them too.
- **Runs** as a job when added (after signing in and finding collections), on "Sync now", and on
  its schedule (every 30 minutes by default), as mail does. Only admins may use a server that
  isn't HTTPS.
- **Addresses:** every request, redirects and item addresses too, goes to a public HTTPS server
  (no loopback, private or link-local addresses), and items only to the collection's own
  server; an answer is read up to 32 MB. An admin's account with an `http://` address may reach
  the server's own network.

## Later sources on the same model

- Mail: `gmail` (pull, OAuth, Gmail push notifications), `.eml` files, Outlook's `.pst`.
- Google, with one sign-in (OAuth, a client the admin registers once): Google Calendar and
  Contacts over CalDAV and CardDAV (as above); scheduled Photos Takeouts (every two months for a
  year, only what changed after the first) fetched from Drive; Gmail over IMAP.
- iCloud Photos through the iCloud website's own API (as icloudpd does: sign-in with two-factor,
  sessions renewed now and then; not with Advanced Data Protection), or icloudpd's folder read in
  place.
- Messages: Telegram's API (continuous), iMessage `chat.db`, Signal's Android backup.

## Open points

- Which browsers beyond Chrome and Firefox (Safari needs an Xcode project and the App Store)?
- Exact wire format of the push API: plain JSON over HTTPS, versioned under `/api/v1/`?
