# Files

Files shows folders on the server as they are: to browse, add to, rename, move and delete in.
There is no format of its own: a folder is the truth, and Files is a window onto it. Planned
parts are marked as such.

## Places

A user sees these places:

- **My files:** their own folder, `users/<name>/files/` below the data folder. Every account has
  one; accounts from before Files get theirs when the server starts. It counts towards the
  user's quota, also what others with access add to it.
- **Folders an admin gives them:** a Files library is a folder anywhere on the server (Admin →
  Libraries → Library or folder → Files), shared with the people the admin adds, who can look
  ("can view") or change ("can add and delete"). It doesn't count towards anyone's quota.
- **Their Photos libraries:** a library read in place (see "A folder read in place" in
  `spec/photos.md`) shows its folder, to change if the user may write to the library; Photos
  reads it again after every change. A library Allod lays out itself shows its folder to look
  at only (changes there go through Photos), without sidecars and Allod's own files.

## What Files does

- **List** a folder: folders first, then files, by name (numbers in order: 2 before 10).
  Hidden files (starting with `.`) are not shown.
- **Add:** files and whole folders dropped on the page (or chosen) are uploaded in pieces, like
  imports, then put into the folder under their own names, with the folders they were dropped
  with. A taken name gets " (2)", " (3)", …; nothing is overwritten.
- **New folder, rename, move** (within a place: "Move to…", or drag onto a folder or a
  breadcrumb); a taken name is refused.
- **Delete** a file, or a folder with everything in it: for good; there is no bin (planned).
- **Download**, and **preview** photos and videos (thumbnails for HEIC and RAW too, cached in
  `<data>/.cache/files`, never in the folder).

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
  space), GET and HEAD (byte ranges; served with nosniff and a sandbox, like Files), PUT
  (streamed to a hidden file next to the target and then put in place; If-Match and
  If-None-Match; the parent folder must be there, else 409; `X-OC-Mtime` or `Last-Modified`
  sets the file's date), MKCOL, DELETE, COPY and MOVE (Destination, Overwrite T/F, also between
  places: then copied over), PROPPATCH (answered, not stored, except a file's date:
  getlastmodified or Win32LastModifiedTime), LOCK and UNLOCK (tokens only, nothing is really
  locked: enough for Finder and Windows to write).
- **Rules as in Files:** paths are checked the same way; hidden names can't be reached, and
  what clients write there anyway (Finder's `._` files, `.DS_Store`) is let go: answered, not
  kept. A write into a Photos folder read in place makes Photos read it again.
- **Limits:** no size limit but the quota of the place's owner (507 when it is full; the
  Content-Length is checked first, a body without one while it comes). No request timeout, so
  big videos can take their time. No partial PUT (Content-Range), no real locks, no dead
  properties.

## Open points

- A bin for deleted files (a hidden folder per place, emptied after 30 days)?
- Sharing a link to a file or folder with someone without an account.
- Search across places, with the text of documents (see "Order of work" in PLAN.md).
