# Sources

Draft, 2026-11-29. How data gets into an Allod app. The first user is Photos (layout in
[`photos.md`](photos.md)); Mail, Calendar, Contacts and Messages use the same model later.

## Kinds

| Kind       | Who starts it        | Examples |
| ---------- | -------------------- | -------- |
| **Import** | the user, once       | a Takeout zip or folder, Apple's data copy, a WhatsApp chat export |
| **Pull**   | the server, on a schedule or over an open connection | Takeout zips in Google Drive, iCloud Photos web, IMAP with IDLE |
| **Push**   | a device or service, when it has something new | the phone app, a Mac helper reading Photos.app, webhooks (Gmail push) |

Push is the way to get data without polling. It is also the only kind that works the same for
every phone, whatever cloud it uses.

## Configuration

Sources are listed in the app's `allod.toml`, next to the layout:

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
- `album_prefix`: put the source's albums in a folder, for example `"Google/"`.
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

Credentials (OAuth refresh tokens, Apple session cookies, device tokens) are kept in the
server's own state, encrypted, and never in the data folder, which users copy and back up freely.

## Push protocol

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

## Photo sources

### `google-takeout` (import)

Takes the `.zip` or `.tgz` parts of a Google Photos Takeout, without unpacking them first.

What the source must handle:

- Year folders (`Photos from 2019/`) are not albums. Other folders are albums, with a
  `metadata.json`; their files are copies of files in the year folders, so the hash check makes
  them links.
- Each file has a JSON sidecar with `photoTakenTime` (UTC seconds), `geoData`, `description`,
  `favorited`, `archived`, `people`. Its name is not reliable: it is cut to about 46 characters,
  may be called `.supplemental-metadata.json` (also cut), and for `IMG(1).jpg` it is
  `IMG.jpg(1).json`. Match by every known pattern, then by the title inside the JSON.
- Edited versions come as `…-edited.jpg` (in the account's language); Live Photos as a `.heic`
  or `.jpg` plus a `.mp4` or `.mov`.
- Photos stored as "storage saver" are re-encoded; there is no original to get back.

### `google-drive-takeout` (pull)

A scheduled Takeout (every two months for a year) delivered to Google Drive. The source signs in
with OAuth (`drive.readonly`, or `drive.file` if that suffices), waits for new Takeout parts,
downloads them and runs them through `google-takeout`. Google counts the parts against the Drive
quota, so the source can delete them after a successful intake if the user allows it.

### `icloud-web` (pull)

The unofficial iCloud web API (as [icloudpd](https://github.com/icloud-photos-downloader/icloud_photos_downloader)
uses). Needs the Apple ID password and a 2FA code on the website, Advanced Data Protection off
and web access on. Sessions expire after a few weeks and need a new 2FA code. Gives originals,
albums, Live Photos and edits. Good for a first copy; it may break when Apple changes things.

### `apple-photos` (push, Mac helper)

A small Mac program that reads the Photos.app library through PhotoKit (or the library database,
as osxphotos does) and pushes to the server. Needs "Download Originals" on that Mac. Reliable,
with albums, pairs and edits.

### `push` (the phone app)

The camera roll of the phone: PhotoKit on iOS (the whole iCloud library, with albums), MediaStore
on Android. Comes with the phone app; the hard part is background upload on iOS.

## Later sources on the same model

- Mail: `imap` (pull, IDLE for push-like updates), `gmail` (pull, Gmail push notifications),
  `mbox` (import, for Takeout).
- Calendar and Contacts: `google-calendar`, `google-people` (pull), `caldav`, `carddav` (pull),
  Takeout `.ics` and `.vcf` (import).
- Messages: Telegram export and API, WhatsApp chat export, Signal Desktop, iMessage `chat.db`.

## Open points

- Should the website be able to import an upload directly (dragging a Takeout zip into the
  browser), or only a folder on the server?
- Exact wire format of the push API: plain JSON over HTTPS, versioned under `/api/v1/`?
