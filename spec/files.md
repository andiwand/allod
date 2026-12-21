# Files

Files shows folders on the server as they are: to browse, add to, rename, move and delete in.
There is no format of its own: a folder is the truth, and Files is a window onto it. Planned
parts are marked as such.

## Places

A user sees these places:

- **My files:** their own folder, `users/<name>/files/` below the data folder. Every account has
  one; accounts from before Files get theirs when the server starts. It counts towards the
  user's quota, also what others with access add to it.
- **Folders of their own:** an admin can give a user more folders as theirs (Add folder → Belongs
  to), Files, Photos or any other app. They show with the user's own libraries and count towards
  their storage, wherever they are (a disk of their own too), with the folder a Photos library
  reads in place. A file in two of them counts once.
- **Folders an admin gives them:** a Files library is a folder anywhere on the server (Admin →
  Libraries → Add folder, see below), shared with the people the admin adds, who can look
  ("can view") or change ("can add and delete"). It doesn't count towards anyone's quota.
- **What others share with them** (see [`sharing.md`](sharing.md)), to look at or change. Not over
  WebDAV or in search yet.
- **Their Photos libraries:** a library read in place (see "A folder read in place" in
  `spec/photos.md`) shows its folder, to change if the user may write to the library; Photos
  reads it again after every change. A library Allod lays out itself shows its folder to look
  at only (changes there go through Photos), without sidecars and Allod's own files.

## Adding a folder

An admin adds a folder on the server once (Admin → Libraries → Add folder), and Allod says which
apps can show it as it is. `GET /api/admin/survey?path=` looks at the names in it (never inside
files; hidden names and links left out; at most 50,000 names, 8 folders deep, then `partial`)
and answers `{path, name, apps, partial, notes}`, each of `apps` being `{app, path, found,
inPlace?, clashes?, existing?}`:

- **Files:** the folder itself, always (unless another app's library is the folder).
- **Allod's own layouts,** wherever they are in it: Photos (`allod.toml` beside `library/`),
  Messages (chats' `chat.toml`), Mail (an account's `account.toml`, or a folder holding an INBOX
  Maildir), Calendar (`calendar.toml`), Contacts (`addressbook.toml`); and Notes, a folder
  called Notes with Markdown in it. One library each, none inside another.
- **Photos read in place:** the photos and videos not in a library above. Allod's own data for it
  goes to `<data>/shared/<folder name>/photos`. A folder read in place can't hold another
  library but a Files one, so the apps found inside are either-or with it (`clashes`), and a
  library there already rules it out (said in `notes`).
- `existing`: a library that already is this one, `{id, name}`: it isn't added again.

With `owner=<user id>`, Photos' own data goes to `<data>/users/<name>/folders/<folder name>/photos`
instead, and the libraries are made as that user's (`ownerId` on POST and PATCH
`/api/admin/libraries`; null makes one shared).

The admin picks the apps, a name, whose it is and the people; the web app makes a library for each app
(Photos first) and gives each the same people. Admin → Libraries shows shared libraries by the
folder they are in, people set for all of them at once.

## What Files does

- **List** a folder: folders first, then files, by name (numbers in order: 2 before 10).
  Hidden files (starting with `.`) are not shown.
- **Addresses:** `/files/<place>/<folder path>`, and `?open=<name>` for the document, picture or
  video shown, so a copied address shows the same; Back closes it. A link page does the same
  with `?path=&open=`.
- **Add:** files and whole folders dropped on the page (or chosen) are uploaded in pieces, like
  imports, then put into the folder under their own names, with the folders they were dropped
  with. A taken name gets " (2)", " (3)", …; nothing is overwritten.
- **New folder, rename, move** (within a place: "Move to…", or drag onto a folder or a
  breadcrumb); a taken name is refused.
- **Delete** a file, or a folder with everything in it: it goes to the place's bin (see "Bin"),
  at once and without asking; a note offers to undo it.
- **Download** a file, or several things (chosen, a folder, everything shown) as one zip,
  streamed by the server as it is made (`POST /api/files/:id/zip`, then `GET /api/zip/<token>`,
  once, within 5 minutes); and **preview** photos and videos (thumbnails for HEIC and RAW too, cached in
  `<data>/.cache/files`, never in the folder).
- **Step through a folder** in the preview: the arrows at its sides (← → on a keyboard) or in a
  document's header go to the folder's previous or next file that shows here, in the folder's
  order; on a phone a swipe does it. In a document the page tells the app of the swipe, not
  where it moves sideways itself (a wide sheet, a zoomed page), nor while writing or marking.
  The address changes in place: Back leaves the preview.
- **Zoom a picture** in the preview: pinch on a phone and move it with one finger, tap twice (or
  double-click) to zoom in there and back out, a trackpad's pinch or the wheel on a computer.
  Zoomed in, a picture a browser shows itself (JPEG, PNG, GIF, WebP, AVIF) is loaded whole
  instead of the large thumbnail; zoomed, a swipe moves the picture, not to the next file.
  Photos' viewer is the same stage (`MediaStage` in web-ui: the picture or video, the arrows,
  ← →, the swipe, the zoom), with its own header, details and versions around it.

## Search

- File and folder names, and the text of documents (what OpenDocument.core renders of them;
  text, Markdown and CSV as they are, up to 200,000 characters), are found by the app-wide
  search (`GET /api/search?q=`).
- The index is a cache, `<data>/.cache/search/files-<library>.sqlite` (SQLite, FTS5), never in
  the folder: made by reading the folder, then kept up to date by each file's size and date. It
  is read again when Files changed something, or when it is older than two minutes at a search.
- Hidden files and encrypted items (their names are encrypted) are not indexed.

## Bin

What is deleted in a place that can be changed (in Files, or with WebDAV DELETE) goes to the
place's bin, a hidden folder at its root. It is on the same disk, so deleting is a rename:
instant, even for a big folder. A library Allod lays out itself has no bin (Files only looks
at it), and people who can only look can't delete, see or change the bin.

- **On disk:** `<place>/.allod-bin/<id>/` per item, holding `content/<name>` (the file or folder
  as it was) and `item.json`:

  ```json
  { "name": "2024.pdf", "path": "Taxes/2024.pdf", "deletedAt": "2026-11-29T10:00:00.000Z",
    "by": "anna", "size": 48213, "dir": false }
  ```

  `path` is where it was in the place, `by` who deleted it (a username), `size` its bytes (for a
  folder, of everything in it). An id is the time in base 36, a dash and 12 hex digits; ids
  from requests are checked against that form, so they can't lead out of the bin. The bin's
  folder must be a real folder (a link is refused), and is hidden and unreachable like every
  dot name. Photos skips it when it reads a folder in place, as it skips every hidden folder.
- **Restore** puts an item back where it was; folders that are gone are made again (each step
  checked like any path). A taken name gets " (restored)", then " (restored 2)", …
- **Delete for good** removes one item, **Empty the bin** all of them.
- **After 30 days** an item is removed for good: the server looks on start and once a day, in
  every Files library and folder read in place. An item without a readable `item.json` counts
  from its folder's date.
- **Quota:** the bin is in the place's folder, so in someone's own folder it counts towards their
  quota until it is emptied. Files says how much emptying it frees.
- **API:** GET `/api/files/:id/bin` (`items` with id, name, path, deletedAt, by, size, dir;
  `bytes`; `days`; `quota`: "yours", the owner's username, or null), POST
  `/api/files/:id/bin/:item/restore` (answers the new `path`), DELETE `/api/files/:id/bin/:item`,
  DELETE `/api/files/:id/bin` (empties it). DELETE `/api/files/:id/item?path=` answers the new
  bin `item`.

## Safety

Every path is relative to its place and checked after resolving links: a symbolic link that leads
out of the place can't be opened or written through. Hidden files and folders (names starting
with `.`) are not only left out of listings but can't be reached at all, and new names can't
start with a dot. Files are served as downloads or in a
sandbox, never as pages of the app. Run as root, what Allod creates in a place gets the owner
and group of the place's folder.

## WebDAV

The server speaks WebDAV (RFC 4918, class 1 and 2) at `/dav/`, for backup apps (PhotoSync,
FolderSync), the Files app on iOS, Finder ("Connect to Server") and Windows ("Map network
drive").

- **Signing in:** HTTP Basic auth with the username and an **app password**, never the account
  password. A user makes app passwords under their name → Devices and apps, one per device:
  32 random bytes in lower-case base32, in groups of four (dashes, spaces and case don't matter
  when typed). The server keeps only a SHA-256 hash and when it was last used (to the minute);
  revoking one stops it at once. Wrong guesses are slowed down like logins: after five per
  address, or per username from other addresses, a while of 429; a right app password still
  passes a username's lock (it is too long to guess), so someone guessing doesn't stop a
  user's own devices. Behind a reverse proxy, `--trust-proxy` gives the client's address.
  Cookies and the X-Allod header play no part in `/dav/`, and the API takes no app passwords.
  The API at `/api/me/app-passwords`: GET lists, POST `{name}` answers the password once,
  DELETE `/:id` revokes.
- **Connecting an app** (the phone backup), so it gets an app password without anyone typing
  one: the app asks (`POST /api/connect` `{name}`, no sign-in) and gets a code (`ABCD-EFGH`, ten
  minutes), a secret and the page `/connect?code=…`, which it opens in the browser. There the
  user, signed in as usual, sees the app's name and the code (the app shows it too) and allows
  it or not (`POST /api/connect/:code` `{approve}`). The app asks for the answer with its secret
  every few seconds (`POST /api/connect-answer` `{secret}`: waiting, denied, or approved with
  the username and the password, given once). Such an app password ends 90 days after it was
  last used (or made); Devices and apps shows when, and revoking ends it at once. At most 100
  codes wait at once. The app never sees the account password.
- **The root** lists collections, named after the places (unique, ignoring case; of two with
  the same name the newer gets its id added, " (12)"):
  - each **place** as Files shows it, with the same rights: My files, folders an admin gives
    the user, the folders of their Photos libraries;
  - **"<library> upload"** for each Photos library the user may add to (for their own:
    "Photos upload"). A photo or video PUT there goes into Photos through its intake, like an
    import (source `webdav`): it waits in `<library>/.allod/sources/webdav/spool/` until a job
    takes it in, once the sending pauses for a moment (so a Live Photo's picture and video pair
    up). The folders it was sent in become its album, as in the `files` source (generic ones
    like `DCIM` or `2024-05` don't). Other files are refused (415); a file sent under a
    temporary name (`IMG_1.JPG.part`, `.tmp`, …) waits a day for its MOVE to a photo's name.
    Sending a photo again is harmless: the intake knows it. The collection lists what was sent
    since the server started (MKCOL makes folders there, DELETE only forgets an entry: a
    backup app tidying up never deletes photos); reading files back is done in Photos.
- **Methods:** OPTIONS (no sign-in needed; `DAV: 1, 2`), PROPFIND (Depth 0 or 1; infinity is
  refused with `propfind-finite-depth`; displayname, resourcetype, getcontentlength,
  getlastmodified, creationdate, getetag, getcontenttype, supportedlock, lockdiscovery, and when
  asked quota-used-bytes and quota-available-bytes: the owner's quota, or the disk's free
  space; the used bytes are the last sum walked, which can lag a change by the walk it starts), GET and HEAD (byte ranges; served with nosniff and a sandbox, like Files), PUT
  (streamed to a hidden file next to the target and then put in place; If-Match and
  If-None-Match; the parent folder must be there, else 409; `X-OC-Mtime` or `Last-Modified`
  sets the file's date), MKCOL, DELETE (into the bin; what PUT, COPY or MOVE overwrite is not
  kept), COPY and MOVE (Destination, Overwrite T/F, also between places: then copied over),
  PROPPATCH (answered, not stored, except a file's date:
  getlastmodified or Win32LastModifiedTime), LOCK and UNLOCK (tokens only, nothing is really
  locked: enough for Finder and Windows to write), and POST on an upload collection or in a
  Photos library's folder: `{"sha256": [...]}` (up to 10,000, lower-case hex, sent as JSON)
  answers `{"known": [...]}`, those the library has or let go, so an app (the phone backup)
  sends only the rest; elsewhere 405.
- **Rules as in Files:** paths are checked the same way; hidden names can't be reached, and
  what clients write there anyway (Finder's `._` files, `.DS_Store`) is let go: answered, not
  kept. A write into a Photos folder read in place makes Photos read it again.
- **Limits:** no size limit but the quota of the place's owner (507 when it is full; the
  Content-Length is checked first, a body without one while it comes). No request timeout, so
  big videos can take their time. No partial PUT (Content-Range), no real locks, no dead
  properties.

## Open points

- Links that only let people add files, without seeing what is there (see
  [`sharing.md`](sharing.md)).
