# Photos: library layout

Draft, 2026-11-29. How the Photos app keeps photos and videos on disk: the folders, the file
names, the sidecars and the albums. How data gets in is in [`sources.md`](sources.md).

## Principles

- **One real file per photo.** Every photo or video exists once, in `library/`.
- **Content is never changed.** Allod renames and moves files, but never rewrites their bytes.
  Edits are separate files (see "Pairs and versions").
- **Names are ours, and uniform.** Every file is named by the library's template, whatever the
  source called it. The original name is kept in the sidecar.
- **Albums are folders of hard links.** A photo in three albums takes the space of one, and
  every album is a plain folder any tool can open.
- **Everything can be rebuilt** from `library/`, the sidecars and the album folders. What is in
  `.allod/` (thumbnails, index, source state) is a cache.

## Folders

```
photos/                          the library root (any folder the user picks)
  allod.toml                     layout and sources (part of the data, not a cache)
  library/
    2024/2024-05/
      2024-05-01_143012.heic
      2024-05-01_143012.heic.xmp sidecar
      2024-05-01_143012.mov      Live Photo video, same base name
      2024-05-01_143012.mov.xmp
      2024-05-01_143012_2.jpg    second photo in the same second
    undated/                     files whose capture time is unknown (see "Capture time")
  received/
    messenger/                   media that did not come from the camera (see "Own photos and
      2024/2024-05/…             received media"), outside the timeline, same naming
      undated/
    download/
  albums/
    Italy 2024/
      .album.toml                album metadata
      2024-05-01_143012.heic     hard link to library/2024/2024-05/2024-05-01_143012.heic
    Family/Christmas 2023/       albums can be nested in folders
  .allod/                        cache: thumbnails, index, source state
```

## Configuration

`allod.toml` at the library root:

```toml
[layout]
# Path of every file in library/, without the extension.
library = "{taken:%Y}/{taken:%Y-%m}/{taken:%Y-%m-%d_%H%M%S}"
# Time zone for photos whose capture time has no offset. Default: the computer's zone when the
# library is created.
default_timezone = "Europe/Vienna"
```

Links in album folders have the same file name as the library file. A separate template for
them (`album = "…"`) is a later option.

### Template tokens

| Token              | Value |
| ------------------ | ----- |
| `{taken:<fmt>}`    | capture time in the photo's local time, strftime format (`%Y`, `%m`, `%d`, `%H`, `%M`, `%S`, `%f`) |
| `{device}`         | camera make and model as a slug (`apple-iphone-15-pro`), `unknown` if missing |
| `{original}`       | the original file name without extension, as a slug |
| `{hash:<n>}`       | first `n` hex characters of the SHA-256 of the file |
| `{source}`         | id of the source the file came from |
| `{kind}`           | `photo` or `video` |

A token can have a fallback: `{device|unknown}`. Templates may contain `/` to make folders.
Characters that are not allowed in file names on Windows, macOS or Linux are replaced by `_`.

The extension is always the original one in lower case, normalised (`.jpeg` → `.jpg`,
`.tif` → `.tiff`). It is never part of the template.

### Name clashes

If two different files get the same name, the first one keeps it and the next ones get
`_2`, `_3`, … before the extension. A file whose hash is already in the library is not added a
second time (see "Duplicates"). Names, once given, are stable: a new file never renames an
existing one.

## Capture time

A wrong date is worse than a missing one: it puts a photo in the wrong place in the timeline,
and hundreds of photos on the day they were uploaded or copied hide among the real ones. So
every capture time carries a **confidence**, and Allod never quietly treats an upload or copy
time as the capture time.

The capture time is taken from the first of these that exists. The sidecar records which one
was used (`allod:dateSource`) and how sure it is (`allod:dateConfidence`):

| # | Source                                                              | Confidence |
| - | ------------------------------------------------------------------- | ---------- |
| 1 | EXIF `DateTimeOriginal` with `OffsetTimeOriginal` (and `SubSecTimeOriginal`) | high |
| 2 | QuickTime `CreationDate` (videos; it carries an offset), else `CreateDate` (UTC) | high |
| 3 | time given by a source that knows it (PhotoKit, iCloud)             | high |
| 4 | a date and time in the original name (`IMG_20240501_143012.jpg`, `PXL_…`, `Screenshot_…`) | medium |
| 5 | `photoTakenTime` from a Takeout sidecar, if it is not the upload time (see below) | medium |
| 6 | a date only in the original name (`IMG-20240501-WA0003.jpg`): that day, 12:00 as a placeholder | low |
| 7 | none of these: the file's modification time, or the upload time      | **none** |

Rules:

- **Upload time is not capture time.** Takeout's `photoTakenTime` equals `creationTime`, the
  upload, when Google knew nothing better. If the two are within a minute of each other and the
  file has no EXIF date, the time counts as `none`.
- **A name can overrule the file.** When the original name has a date and time (row 4) and the
  file's own date (rows 1 and 2) is more than 30 hours from it, more than time zones explain,
  the file's date is wrong (some phones write one fixed date into every photo, the Acer Liquid
  2002-12-08 12:00): the name's time is used, with confidence `medium`. Photos dated before this
  rule are dated again when the index is rebuilt, and move where their new date puts them.
- **Clusters are suspicious.** If many files from one intake without a date in the file get the
  same time to the minute, they get `none` too, whatever the source claims.
- Times without an offset are read in `default_timezone`.
- The capture time is written into the sidecar (never into the file), so it stays fixed even
  if the template changes.

Files with confidence `none` go to `library/undated/` (or `received/<origin>/undated/`) instead
of the date tree, named by their original name (made safe for file names). They are not shown in
the timeline. The website's **Fix dates** view (planned) shows them in groups (same intake, same original
folder, neighbours by name) and lets the user set a date for a group, from a neighbouring photo,
or from a folder or album name. A fixed date gets confidence `user` and moves the file into the
date tree. `low` dates stay in the date tree but are listed in the same view for checking.

## Own photos and received media

A phone holds more than the photos taken with it: WhatsApp and Telegram images, memes,
screenshots, downloads, images saved from the web. Google Photos backs up all of it when backup
is on for those folders, and it ends up in the timeline between the real photos. Allod keeps them
apart.

Every item gets an **origin** (`allod:origin`) at intake:

| Origin       | Signals |
| ------------ | ------- |
| `camera`     | camera make and model in EXIF, a camera folder (`DCIM/Camera`), PhotoKit says it was taken on the device |
| `messenger`  | names like `IMG-20240501-WA0003.jpg`, `VID-…-WA…`; folders `WhatsApp Images`, `Telegram Images`, `Signal`; Takeout's `googlePhotosOrigin…deviceFolder` naming them |
| `screenshot` | `Screenshot_…`, `Screen Recording …`, PhotoKit's screenshot subtype |
| `download`   | folders `Download`, `Pictures/Instagram`, `Pictures/Twitter` and similar |
| `unknown`    | none of these, for example no EXIF at all and no telling name |

Rules in `allod.toml` say where each origin goes:

```toml
[origins]
camera = "library"
screenshot = "library"
unknown = "library"
messenger = "received"       # or "library", or "skip"
download = "received"
```

- `library`: the normal library and timeline.
- `received`: kept, but in `received/<origin>/` with the same naming, outside the timeline. The
  website's **Received** view shows them for sorting: keep (moves into `library/`, planned) or
  delete (for good; its fingerprint stays in `deleted.jsonl`). Keeping one photo from a chat, for example a group photo a friend sent,
  is one click.
- `skip`: not taken at all. The intake still notes the hash in the source state, so the file
  is not offered again.

Messenger media is best kept with its chat: the Messages archive holds it with the
conversation, and Photos shows it from there (below).

## Chats' pictures

Photos shows the pictures and videos of its owner's chats in the Messages archive where the
archive keeps them; nothing is copied, nothing written there. On a server, only the owner's first
Photos library shows them, not the other folders an admin gave them.

- **Paths** are `linked/<source>/<chat folder>/media/<file>`, the source being the archive
  (`messages-<id>` on the server). Their sidecars are in the library, in `linked/<source>/`,
  mirroring them.
- **What they get:** the time the message was sent (a picture's own capture time wins), origin
  `messenger`, the app's tag (`whatsapp`, `telegram`, `signal`, `threema`; `chat` for others),
  and who sent it where as the description. Stickers and encrypted chats stay in Messages.
- **Once:** a picture the library has already (the same bytes, from the camera or another
  chat) is shown once, from the library. One imported later (a Takeout, a phone backup) is the
  library's own: it is kept, and the chat's copy leaves the gallery, so the picture stays when
  the chat goes.
- **Deleting** one in Photos hides it (its fingerprint goes into `deleted.jsonl`); the chat keeps
  it. Deleting the message or the chat in Messages takes it out of Photos.
- **When:** after every chat import, after deleting in Messages, and when the server starts.
- A shared library shows no one's chats, nor does an own library once it has members: they
  would see the owner's chats. Chats' pictures aren't encrypted with the library (the chat
  keeps them as they are).

## The timeline

```toml
[timeline]
hide_tags = ["whatsapp", "telegram", "signal", "threema"]   # the default
```

Photos with one of these tags stay out of the timeline and its counts; their tag's view, albums
and search still show them. The web sets it from a tag's view ("Keep out of the timeline").

The web shows photos in one of three looks, remembered on the device: rows that keep their shapes,
squares by day, and a mosaic, squares in two sizes in one wall without dates.

Origins are decided by the rules above, on the device or the server, with no cloud service.
Later a local model may sort `unknown` (memes and graphics against photos), but only to suggest,
never to delete.

## Sidecars

Every file in `library/` has an XMP sidecar named `<file name>.xmp` (with the original
extension in it, as darktable does), so `x.jpg` and `x.raw` never share one. XMP is a standard
other tools (darktable, digiKam, Lightroom, exiftool) read.

Standard fields where they exist:

| What              | XMP property |
| ----------------- | ------------ |
| capture time      | `exif:DateTimeOriginal`, `photoshop:DateCreated` |
| description       | `dc:description` |
| title             | `dc:title` |
| place             | `exif:GPSLatitude`, `exif:GPSLongitude`, `exif:GPSAltitude` (and `exif:GPSAltitudeRef`) |
| size as shown     | `exif:PixelXDimension`, `exif:PixelYDimension` |
| people, keywords  | `dc:subject`, `mwg-rs:Regions` for faces (later) |
| favourite, rating | `xmp:Rating` (favourite = 5) |

Allod's own namespace (`allod:`, `https://allod.app/ns/photos/1.0/`, URL to be fixed with the
name) for the rest:

| Property             | Meaning |
| -------------------- | ------- |
| `allod:sha256`       | hash of the file, the identity of the photo |
| `allod:originalName` | file name at the source |
| `allod:dateSource`   | `exif`, `quicktime`, `source`, `filename`, `takeout`, `upload`, `mtime` or `user` |
| `allod:dateConfidence` | `high`, `medium`, `low`, `none` or `user` |
| `allod:dateGuess`, `allod:dateGuessSource` | for `none`: a time known not to be the capture time (upload, copy), to help fixing the date |
| `allod:device`       | camera make and model |
| `allod:origin`       | `camera`, `messenger`, `screenshot`, `download` or `unknown` |
| `allod:albums`       | the albums the photo is in (paths below `albums/`) |
| `allod:rotation`     | turned clockwise by the user: `90`, `180` or `270`, on top of the file's own orientation; the file isn't changed. Thumbnails and the viewer show it turned, a download is the original |
| `allod:pair`         | base name shared with its Live Photo video, RAW or edit |
| `allod:role`         | `original`, `edited`, `live-video`, `raw` |
| `allod:provenance`   | list of (source id, id at the source, time of intake) |
| `allod:archived`, `allod:hidden` | Google's archive and iCloud's hidden flags |
| `allod:phash`        | perceptual hash of the picture, to find copies (see "Duplicates") |
| `allod:notSame`      | hashes of files the user said are a different picture |
| `allod:tags`, `allod:tagScores`, `allod:tagsRejected` | automatic tags (see "Automatic tags") |
| `allod:mono`         | `true` for a black and white (or toned) picture |
| `allod:stack`        | versions of one picture kept together: the hash of the version the gallery shows |

The sidecar is written by Allod. If another tool edits the standard fields, Allod keeps those
edits. (Today Allod keeps the fields it knows; keeping other tools' fields it doesn't know when
it rewrites a sidecar is still to do.)

The library also sets each file's modification time to its capture time, so file managers sort
it right. Only the time changes, never the bytes.

## Albums

- An album is a folder below `albums/`. Nested folders group albums (`Family/Christmas 2023`).
- Its contents are **hard links** to files in `library/`. Only the media files are linked, not
  the sidecars.
- A link has the library file's name; if a different file in the album has that name, `_2`,
  `_3`, … before the extension.
- `.album.toml` holds what the folder can't: title (if it differs from the folder name),
  description and the album's id at each source; cover and sort order are planned.
- Membership has two records that Allod keeps in step: the links in the album folder and
  `allod:albums` in the sidecar. On a scan of the album folders (planned), the folder wins: a
  file the user drops into an album folder joins the album, a link the user deletes leaves it.
- **When a link becomes a copy.** Hard links only work on one file system, and some tools
  (Syncthing, plain `cp`, many cloud drives) copy them as separate files. A file in an album
  folder whose hash matches a library file is treated as a member, and Allod turns it back into a
  link when an import adds the file to that album again (and, with the scan, always). A file
  with an unknown hash is added to the library first, then linked (planned, with the scan).
- On a file system without hard links, album folders hold copies; Allod warns once.
- Backups must keep hard links (`rsync -H`, restic, Borg and Time Machine do). Otherwise the
  album folders take extra space, but nothing is lost.
- Smart albums (favourites, videos, a person) are not folders; they are queries in the app.

## Pairs and versions

Files that belong together share one base name and differ in extension or suffix:

| Pair                 | Names |
| -------------------- | ----- |
| Live Photo           | `…143012.heic` + `…143012.mov` |
| RAW + JPEG           | `…143012.dng` + `…143012.jpg` |
| Edited version       | `…143012.jpg` + `…143012_edited.jpg` |
| Burst (planned)      | `…143012.jpg`, `…143012_2.jpg`, … with `allod:pair` set to the burst |

Pairs are found by the source (iCloud and PhotoKit know them, Takeout gives `-edited` names) or
by matching capture time and content identifiers (`ContentIdentifier` in Apple files, planned).
Albums link every file of a pair. A base name counts as taken when any file has it, whatever its
extension, so a new group never looks like part of an existing pair. The gallery shows one file
per pair: the original, else the edit, else the RAW, else the video.

## Duplicates

The identity of a file is the SHA-256 of its bytes. A file already in the library is not added
again; its sidecar only gains a provenance entry and any albums.

**Better copies replace worse ones.** The same photo often exists twice: re-encoded by Google
("storage saver", smaller) or an app, and as the original from the camera or an old backup.

- **Same picture:** every photo gets a perceptual hash at intake (`allod:phash`, a 64-bit
  difference hash; from the camera's embedded preview for HEIC and RAW). Two single photos (not
  part of a pair) taken within 2 seconds of each other, whose hashes differ in at most 6 bits
  and whose shapes match, are taken for the same picture, unless the user said they aren't
  (`allod:notSame`, the other file's hash).
- **Which one to keep:** clearly better is 40 %+ more pixels; or the same size and the
  camera's own format (HEIC, RAW) with camera details against a JPEG; or the same size and a
  file at least 1.6× larger that still has its camera details. Anything else is unclear.
- **Clear:** the better copy stays (or takes the other's place, when it comes later). It gets
  everything the other knew (albums with their links, people, descriptions, place, rating,
  provenance, a more trustworthy date), and the other goes, its fingerprint in `deleted.jsonl`
  with `"supersededBy": "<hash of the better copy>"`, so it doesn't come back with a later
  import. The import reports it ("replaced", "worse copy").
- **The same picture, its details rewritten:** two JPEGs whose picture is the very same (the
  same tables, frame and scan; EXIF, XMP, ICC, Photoshop blocks and comments left out, wherever
  they stand) are one, as Google Photos gives back a file with its details moved around. The one
  that was here first stays, as for a clear case, without asking; when copies from before are
  found (after a rebuild, after looking at photos), they are folded the same way.
- **Only resized:** two copies of different size (pixels more than 2 % apart) that, brought to
  64 × 64 in grey, differ by less than 3 of 255 on average, are the same picture resized (a
  burst differs where something moved). The larger one stays, as for a clear case, without
  asking (unless the larger one is a chat's and the other the library's own: then the user is
  asked); when such copies from before are found, they are folded the same way.
- **On its side:** a camera often stores a photo on its side, with an EXIF orientation that turns
  it; Google Photos gives it back with that orientation lost (or turned into its pixels). Two
  single photos taken within 2 seconds of each other whose shapes are swapped (width for
  height), where one turned 90° or 270° has a hash at most 6 bits from the other's, are the
  same picture. When they are only resized (as above, after the turn) and the larger one has
  its camera details, the larger one stays, as for a clear case, without asking: its turn is
  the camera's own. Otherwise the user is asked, with the better copy suggested where there is
  one. Copies from before are found the same way.
- **Unclear:** both stay, and the user is asked on the "Needs you" page.
- **Black and white versions are stacked, not replaced.** Two copies where one has no colour
  to speak of (black and white or toned like sepia, `allod:mono`) and the other has colour are
  versions of one picture: both stay, in one stack, the colour one on top. A filter changes the
  tones too, so for this the hashes may differ in up to 12 bits (with the same time and shape).
- Photos imported before this existed get their hash when the tagging job looks at them; it then
  searches the whole library for copies and asks about them (it replaces on its own only
  copies whose details were rewritten, and resized ones).
  A rebuilt index does the same search.

## Stacks

Versions of one picture can be kept together as a stack: the colour photo and its black and
white edit, an export and its original, two crops the user likes. Every version is a file of its
own, where it is; their sidecars share `allod:stack`, the hash of the version the gallery shows
(the cover). The others are a click away in the viewer, which can show another one on top or
take one out. Stacks come from black and white versions found at intake or by the copy search,
and from the answer "Keep both as versions" on the "Needs you" page. When the cover is deleted,
the next version takes its place; a stack of one is no stack. When the cover's file is missing
(gone from a folder read in place, or offline), the next version shows. A better copy that
replaces a version takes its place in the stack.

## Deleting

Deleting is for good: the file, its sidecar and its album links go (with `withPair`, also its
Live Photo video, RAW or edit). There is no trash folder. What stays is a fingerprint in
`deleted.jsonl` at the library root, one JSON object per line:

```json
{"sha256":"…","path":"library/2024/2024-05/2024-05-01_143012.jpg","originalName":"IMG_1001.JPG","deletedAt":"…","by":"anna"}
```

The intake skips content whose hash is listed, whichever source or backup it comes from. The
file is part of the data (not a cache): copying the library copies the decisions.

## Automatic tags

Tags describe a photo; the gallery filters by them. They live in the sidecar, apart from the
user's own keywords (`dc:subject`):

| Property            | Meaning |
| ------------------- | ------- |
| `allod:tags`        | the tags the photo has |
| `allod:tagScores`   | a model's scores, `tag=0.734` |
| `allod:tagsRejected`| tags the user said don't fit; never given again |

Where tags come from:

| Tag | From |
| --- | ---- |
| `phone`, `camera` | the camera's make and model (a list of phone makers and models) |
| `screenshot`, `internet` (downloads), `video` | origin and kind |
| `people`, `animal`, `landscape`, `city`, `plant`, `food`, `document`, `meme`, `internet`, `vehicle`, `art`, `night`, `sport` | an image-text model (CLIP ViT-B/32, run on the server with ONNX Runtime) comparing the picture with a few phrases per tag; a tag's score is the sum of its phrases' shares |

The user changes them: a tag taken away from a photo (in the viewer, or from photos chosen in
the gallery: "Not <tag>" in a tag's view, or "Tag…") goes into `allod:tagsRejected` and is never
given again, by rules or a model; one given goes into `allod:tags`. Chats' pictures get their
app's tag (`whatsapp`, …; see "Chats' pictures").

Rules always apply. The model runs when an admin turns on automatic tags (after each photo
import) or when someone asks for it ("Look for tags now"); it is downloaded once (about 160 MB)
into the server's config folder, and pictures never leave the server. From a score of 0.45 a
tag is given; between 0.25 and 0.45 the user is asked. Later, faces (who is in a photo) will
come from a separate model slot.

## A folder read in place

A library can read a folder the user already has instead of laying out its own. `allod.toml`:

```toml
[in_place]
folder = "/photos/anna"   # absolute, or relative to the library
imports = "Imports"        # the subfolder imports go into
write = false              # may Allod delete and replace files in the folder?
```

- **Nothing in the folder is renamed, moved or written**, except imports. Allod's own data stays
  in the library's folder: sidecars in `sidecars/` (mirroring the folder: the sidecar of
  `Trips/Italy/IMG_1.jpg` is `sidecars/Trips/Italy/IMG_1.jpg.xmp`), `deleted.jsonl`,
  `albums.toml`, the index. Paths in the library are `folder/Trips/Italy/IMG_1.jpg`.
- **Reading it** (`allod photos scan`, on server start, and "Look for new files"): new and
  changed files get a sidecar; a file whose sidecar is newer than it is not read again. A file
  moved within the folder keeps its sidecar's details (found by its hash), its stack and its
  albums from imports; only its folder's album changes. Files no longer there
  leave the gallery, but their sidecars stay, so a file that comes back keeps everything. An
  empty or missing folder (an unmounted drive) changes nothing.
- **Setting it up** (Admin → Libraries → One library → Photos): first a choice, "Allod lays it
  out" (one folder, the library's) or "A folder I already have" (one folder, read in place;
  Allod picks its own folder, `<data>/shared/<folder name>/photos` or a user's
  `<data>/users/<name>/folders/…`, shown under More). A folder given for Allod to lay out that
  holds photos and no Allod layout offers to be read in place instead, also when editing a
  library made that way. A library's own folder must take writing: the server refuses one Allod
  can't write to (a read-only mount), saying to read the photos in place instead.
- **Which folder:** it can't overlap the library's own folder, another library (but a Files
  one), or Allod's own folders, nor contain the data folder. A change of the setting takes
  effect after the jobs already waiting.
- **Albums are folders:** a file's album is the path of its nearest folder that isn't generic
  (`Trips/Italy/DCIM` → `Trips/Italy`; see `files` in spec/sources.md). Names given in the app
  are kept in `albums.toml`; the folder keeps its own. Albums from imports (a Takeout's) live
  only in the sidecars; there is no `albums/` folder of links.
- **Areas:** received media (messenger, download origins) shows as received, files without a
  trustworthy date as undated, wherever they are in the folder.
- **Imports** go to `<imports>/<year>/<original name>` (`<imports>/Undated/…`), with `_2` for a
  name that is taken. Files Allod imported there are its own: deleting them deletes them. A file
  the user already had in that folder is treated like any other of theirs.
- **Deleting and better copies:** with `write = false`, deleting a file in the folder only hides
  it (its fingerprint in `deleted.jsonl`, its sidecar gone); the file stays and later reads leave
  it out. A better copy then hides the worse one. With `write = true`, both work as in a library
  Allod lays out; on a disk that takes no writing after all (a read-only mount), a file that
  can't be removed is only hidden, as with `write = false`, and the scan goes on.
- **Ownership:** run as root, Allod gives files and folders it creates in the folder the
  folder's owner and group. Otherwise they belong to whoever runs Allod; a shared group and
  setgid folders (with umask 002) keep them usable for the folder's owner.

## Search by text

Photos are found by what is in them ("a dog on the beach", "red car", "birthday cake"):

- The model that makes the tags (CLIP ViT-B/32, on the server) also gives each photo a vector
  in the same look; a search phrase gets one too, and photos whose vectors are close match.
- A photo matches when its similarity is at least 0.24 and within 0.06 of the best match.
- Vectors are a cache: `.allod/index.sqlite` (table `vectors`, by content hash and model, one
  byte per value, about 0.5 KB a photo). They survive index rebuilds and moves; a new model
  means looking at the photos again.
- Photos are looked at with the tags: after each import when the admin turned that on, or with
  "Look at photos now". Search tells how many of the photos it can see yet.

## Fixing dates

On the Undated page the user chooses photos and gives them the day (and, if known, the time)
they were taken, read in the library's time zone. It is written into their sidecars as
`dateSource = user`, `dateConfidence = user`, for their pairs too. In a library Allod lays out,
the files then move to where the template puts that date (`_2` when taken; album links stay, as
they are hard links). In a folder read in place, nothing moves; the photos only leave Undated.

## Changing the layout

(Planned.) When the templates in `allod.toml` change, `allod photos relayout` first prints every move it
would make and runs only when confirmed. It moves files in `library/` together with their
sidecars and recreates the links in `albums/`. Capture times come from the sidecars, so the
result does not depend on when files were imported.

## Needs you

One page collects what Allod isn't sure of, for the user to decide:

- **The same picture?** Two copies side by side, with what tells them apart (size, file size,
  camera, date, where each came from) and which one looks better. Keep one (it gets everything
  the other knew; the other is deleted for good with its fingerprint), keep both as versions (a
  stack, see "Stacks"), or say they are different pictures (`allod:notSame`). A large library
  has hundreds of these (mostly bursts), so all can be answered at once: every pair kept as
  versions (nothing is deleted), or the better copy kept in the pairs where Allod can tell
  (after a confirmation, since the others are deleted). Only these count in the tab's badge.
- **Tags to check** (optional, no badge): one tag at a time ("Is this a document?"), its photos
  in a grid, the likely ones (score from 0.35) ticked already. The user ticks or unticks and
  saves the page: ticked ones get the tag, the others reject it for good; the next photos follow.
- **Undated photos:** a link to them, where they can be dated (see "Fixing dates").

The answers go into the sidecars and `deleted.jsonl`; the open questions themselves are a cache
in the index, found again by the copy search after a rebuild. Later: faces to name, contacts
that may be one person.

## Open points

- Default templates: is `YYYY/YYYY-MM/YYYY-MM-DD_HHMMSS` right, or should `{device}` be in it?
- Do we also write a `.album.toml` member list, so album order survives tools that drop links?
- Should deleting keep a short grace period (undo for a minute) before the file goes?
- A duplicate that comes in later with a better date (for example from the phone, after a
  Takeout without EXIF) does not move the file yet. Should it, with the move shown to the user?
