# Changelog

## Unreleased

- **No lock button next to your name any more.** Lock and unlock under your name → Encryption;
  opening something encrypted still asks to unlock.

## 0.26.0 — 2026-12-22

- **Files opens on all your files.** Every file whatever its folder, newest first (or by name,
  size or when it was added), narrowed by label, kind and words. The folders are one tap away, as
  they were. Looking moves nothing on disk. A folder can be kept out of the list, a phone backup say.
- **Labels in Files.** On files and folders (a folder's count for everything in it), one at a time
  or on several chosen, and on files added while the list is narrowed to a label. They are kept in
  a small hidden file in each folder and go along when things are moved, copied, deleted and
  restored; encrypted files' labels are encrypted.
- **Unsorted.** Files needn't be in a folder. Those in none are behind one entry, and new files
  added without a folder go there (on disk into `Unsorted/`, by month). Files already lying at the
  top stay until you press Tidy up.
- **Out of a folder and back.** A file or folder can be released from the folder structure and put
  back where it was, also when that folder is gone by then. A folder stays together or is taken
  apart into its files, with its name as their label. If the folder is shared, Allod asks first.
- **One file in several folders.** "Show here too" in "Move to…" lets a folder show a file or
  folder that is in another one. It is the same file everywhere; taking it out of a folder leaves
  the others as they are. People a folder is shared with don't see what it only shows. Over WebDAV
  it is in every folder too: a shown file can be opened and saved, not renamed, and what is in a
  shown folder can only be looked at.
- **Labels over WebDAV.** Beside My files, "My files by label" has a folder for each label with its
  files, to open and to save. Labels themselves are changed in Allod.
- **Files are known by more than their path.** One with labels keeps them when another program
  moves it, or saves it by deleting and writing it anew.
- **Importing Google Drive again knows files you moved,** renamed or edited since (those imported
  from this version on), and can label what it brings.
- **Files' index is on the config disk,** and is brought up to date when something changed instead
  of every two minutes, so idle data disks can sleep. It is made again once after the update.
  Listing by date goes by the file's own date, not by when it was moved here.
- **Fixed:** a new folder at the top of a place that encrypts everything had its name in the clear.
- **Photos: a wall of squares.** A third look beside the rows and the squares by day: every photo
  a square, large ones among the small, without dates in between. The rail still says where you
  are and goes to a month.
- **Upright pictures fit the screen.** In Photos and in Files' preview, a picture taller than the
  window was only fitted to its width and ran off the bottom; now all of it is shown.

## 0.25.5 — 2026-12-21

- **WebDAV tells which photos a library has.** A POST with the SHA-256 of files, on "Photos
  upload" or in a Photos folder, answers which of them the library has (or deleted), so the
  phone backup sends only the rest. See "WebDAV" in spec/files.md.
- **Connecting an app through the browser.** The phone backup asks for a code and opens Allod;
  you allow it there, signed in as usual, and it gets an app password of its own without anyone
  typing one. Such a password ends 90 days after it was last used; Devices and apps shows when,
  and revoking it ends it at once. See "Connecting an app" in spec/files.md.

## 0.25.4 — 2026-12-21

- **A photo folder that turns out to be read-only no longer fails its scan.** A library told it
  may change a folder read in place (`write = true`), on a mount that takes no writing, failed
  the whole scan when it folded a worse copy into a better one: the copy couldn't be deleted,
  and was left marked deleted but still shown, so every later scan failed at it again. Such a
  file is now only left out, as with `write = false`.
- **Reading a photo folder in place is about three times as fast.** A few files are read ahead
  (each one whole for its hash, and what it says about itself) while what was read is written,
  in the folder's order as before; a disk that had one read at a time to do has several. 400
  photos took 2.4 s instead of 7.9 s on an SSD; spinning disks should gain too.

## 0.25.3 — 2026-12-21

- **Zoom in Photos and in Files' preview.** Pinch a picture on a phone (one finger moves it),
  tap twice or double-click to zoom in and out, pinch on a trackpad or use the wheel on a
  computer. Zoomed in, Files loads the picture itself instead of its preview, so the detail is
  there (Photos shows the picture itself already).
- **One viewer for pictures.** Photos and Files' preview show a picture or video the same way:
  the same arrows, keys, swipe and zoom.

## 0.25.2 — 2026-12-21

- **Storage counts every folder of yours.** A folder of a user's own outside the data folder
  (a disk of their own), and the photo folder a Photos library of theirs reads in place, count
  towards their storage, as they did not since 0.25.0 (nor read in place before).
- **Home first on a phone.** The tabs are Home and up to four apps with something in them
  (Photos, Messages, Mail and Files first); the others are under More, the empty ones greyed.
- **One frame for every page.** Home, Photos, Files, Notes, Calendar, Import and Admin take the
  whole width beside the side bar, with the same margins and the title at the same height (Home,
  Import and Admin each had a width of their own; Notes' title sat below its controls when there
  was more than one notes library).
- **Contacts like Messages and Mail.** The list is a column of its own, the height of the window,
  in the same colour as theirs; the person shows beside it.
- **Pages stay quick during a long import.** File work waits for one of a few threads; a big
  import held them all, and Contacts or Messages took a minute to open meanwhile. The image now
  has more of them.
- **Messages and Contacts open at once.** The list of chats is kept on the config disk with the
  sizes and times of each chat's files; it is read again only for a chat that changed, so a
  restart no longer means reading every message of every chat. Contacts keep each card as read
  the same way. Encrypted chats aren't kept: what a key opened stays in memory.
- **Previous and next in Files' preview.** Pictures, videos and documents step to the folder's
  previous or next file: arrows at the sides (and ← →) as in Photos, buttons in a document's
  header, and on a phone a swipe, also across a document's page where it doesn't scroll sideways.
- **A library folder that can't be made says so.** A mistyped path (`/herber`) gave a server
  error; now it says Allod can't make the folder, and no library is added.

## 0.25.1 — 2026-12-21

- **A file replaced while it downloads comes whole.** The server took a file's size, then opened
  it again by name: one replaced in between (a photo's details while Allod looks at it) came cut
  to the old length, and an encrypted one then wouldn't open. It now sends the file it measured.
- **Edit a library: one button.** Done saves what was changed and closes; a refusal keeps the
  dialog open, saying why. The Save button beside it is gone.

## 0.25.0 — 2026-12-21

- **A text file in Allod's type.** The viewer shows it in IBM Plex Mono on Allod's paper colours
  (light and dark) instead of the browser's mono on white, and the file's name in the app's sans.
- **Photos: a library Allod lays out, or a folder you have.** Admin → One library → Photos asks
  that first, with one folder each; for a folder read in place Allod picks where its own notes go
  (under More). A folder that already holds photos offers to be read in place, also in Edit for a
  library made on such a folder, which then works. A library folder Allod can't write to (a
  read-only mount) is refused with what to do instead, and refusals show in the dialog by the
  form.
- **Share from the document.** A document open in Files has a Share button by Download: the
  same dialog as in the list, for a link to look at it or to write in it together.
- **Admin → Libraries, quieter.** Each user's own libraries are one row in a table: their folder,
  the apps in it, who they share them with. Only libraries somewhere else are named, and Edit
  lists the user's libraries. Apps with something in them come first; empty ones are greyed and
  say "Nothing yet".
- **The apps you use first.** In the side bar (and the tabs on a phone), apps with something in
  them come first; those with nothing yet follow, greyed. They still open.
- **Shared folders in a table.** Shared libraries are shown by the folder they are in (a Notes
  library in `family/notes` with the Files library of `family`): its apps and its people. Who
  may look or change is set once for the whole folder; each app can still be edited alone.
- **Add folder.** Give Admin → Libraries one folder on the server, and Allod looks at the names
  in it and offers the apps that can show it as it is: Files, Photos reading its pictures in
  place, and Notes, Mail, Messages, Calendar and Contacts folders it finds (Allod's own layout,
  as in another server's `users/<name>`). Pick the apps and the people, and it is added in one
  go. "One library" still makes a single, empty one.
- **More folders per user.** A folder can belong to one user (Add folder → Belongs to, or "Folder
  for …" in their row): several Photos or Files folders each, shown with their own, without
  sharing. A shared folder can be given to someone, and back. Folders outside the data folder,
  such as a disk of their own, no longer count towards the owner's quota; chats' pictures show
  only in their first Photos library.

## 0.24.0 — 2026-12-21

- **Documents: the tools of OpenDocument.web.** The edit strip is in the order the apps have it:
  highlighter, text colour (both with the apps' forty colours), bold, italic, underline, then
  groups that fold into a button each on a narrow screen: Aa (strikethrough, superscript and
  subscript, font, size steps, alignment), lists (bulleted, numbered, indent, the label, numbering
  started again), insert (a picture, a table, a comment), table (rows and columns of a sheet, or
  of a table in a text, and deleting it) and slides.
- **Reading documents.** Text size (AA, from 75% to 300%, wraps anew, remembered), page by page
  for pdfs and text documents (a book button, then previous and next; remembered apart for each),
  and print (also Ctrl+P), which prints the whole document, not only what was laid out.
- **Signing a pdf.** Draw your signature once and place it with a tap, as ink on the page; marking
  up a pdf can also turn, move, add and delete its pages, saved with the marks.
- **Anonymous animals.** Someone writing in a document through a link without signing in is shown
  as "Anonymous Squirrel", "Anonymous Otter" and so on, as Google does, instead of "Guest 1".
- OpenDocument.core 7.16.1.

## 0.23.0 — 2026-12-21

- **Share links from the internet, the rest of Allod not.** A second port
  (`--public-port`, `ALLOD_PUBLIC_PORT`) opens share links and nothing else: no sign-in, no app,
  no WebDAV, no session even with its cookie. Put that port behind an HTTPS proxy on the internet
  and keep the app's own port at home. With `--public-url` (`ALLOD_PUBLIC_URL`), new links are
  given with the address it is reached at. A link opens on either port, so which one is outside
  can change later without breaking links given out. A share page no longer installs the app's
  service worker.

## 0.22.1 — 2026-12-21

- **Allod opens at once again.** Before showing anything, the app waited for the server to add up
  the space your files take, a walk over every file (seconds on a big library), at most every
  ten minutes and after every import. It now shows the last sum straight away and adds up again
  behind it; the walk itself is about four times faster. The last sum is kept over restarts.
- **Idle disks may sleep.** The server watches your folders for changes instead of adding up
  their size again every hour: the sum is walked again only after something changed (or once a
  day, to be safe), and only when someone opens Allod. Watching doesn't touch the disks.

## 0.22.0 — 2026-12-05

- **Files: a calmer page.** The list of places on the left is gone; when you have more than one
  (your files, a Photos library, a folder shared with you), a menu by the buttons switches
  between them. Encryption moved into its own dialog behind a lock button, as in Photos: the
  lock shows closed only when something here is encrypted. The bin is a button like the others,
  and "Folder" is now "New folder", apart from "Add a folder". Pointing at a row lights up all of
  it, and its actions take the place of its size and date.

## 0.21.2 — 2026-12-05

- **Photos opens before it has looked for copies.** After the index is built again (on an update
  that changes it), Photos opens at once; the search for copies, which reads the photos from
  disk, runs behind it. Before, Photos waited for it, many minutes on a big library.

## 0.21.1 — 2026-12-05

- **Search reads documents beside the server, not in its way.** The text of documents for search
  is read in a thread of its own, one at a time, none for longer than a minute. Before, the
  first reading of a big folder held up every page (Photos waited minutes after the home page
  started it). The home page no longer waits for a folder read for the first time.
- **Photos: a faster index rebuild.** Sidecars are read 32 at a time, not one after another: on
  spinning disks each read waited for the disk.

## 0.21.0 — 2026-12-05

- **A home page.** Allod now opens on Home, not on Photos: one large search across the apps, and
  below it the latest photos, the files changed lately and the notes written in last. Home takes
  Search's place in the side bar (results still open on their own page). `GET /api/recent`
  gives what it shows.
- **Photos: a richer timeline.** Months get large headings, days read "Today", "Yesterday", a
  weekday within the week or "Sat, 14 Feb"; a circle by a day chooses all its photos at once. On
  the right, a rail shows the whole timeline, each month as tall as its photos are many: point
  at it to see the month, click or drag to go there, and a thumb shows where you are. A button by
  the search switches to squares, every photo cut square in even columns (a phone starts there).
  The summary gives photos per month for it.
- **Photos: a level header.** The search, the buttons and the tabs sit on the title's line, the
  search box as tall as the tabs; the count and notes run below.

- **Photos: copies on their side.** A camera often stores a photo on its side with a note to turn
  it; Google Photos gives such a photo back with the note lost. Allod now knows the two as the
  same picture: the camera's larger original stays and gets what the other knew, without
  asking; where it can't tell which to keep, "Needs you" asks. Copies found in the library from
  before are folded the next time Allod looks for copies.
- **Photos: a wrong camera date gives way to the name.** Some phones write one fixed date into
  every photo (the Acer Liquid: 8 December 2002) while naming the file by the right time, as in
  `IMG_20120625_131226.jpg`. When the two are more than 30 hours apart, Allod now takes the time
  in the name. Photos already in the library are dated again once, when Allod next starts, and
  move to their right place in the timeline.
- **Photos: a year in the timeline goes both ways.** After a click on a year, scrolling up
  brings the newer photos back above it, not only the older ones below.

## 0.20.0 — 2026-12-05

- **A new document viewer.** Documents open in a lighter frame in Allod's own colours, with
  zoom, page-by-page text documents, sheet tabs, and a search that counts its matches.

- **Tools for editing.** Undo and redo, bold, italic, underline, strikethrough, size, colour,
  highlight and alignment; rows, columns and sheets of a spreadsheet; slides and text boxes of a
  presentation. When an edit can't be made, it says why. Click someone's picture to follow
  where they are in the document.

- **Mark up PDFs.** Highlight, underline, strike out or draw on a PDF in Files or through a link
  that allows changes, and save the marks into the file.

- **Links to open files.** The address now names the document, picture or video open in Files or
  in a shared folder, so a copied link opens it, and Back closes it.

- **Fixed:** PDFs didn't open since 0.19.0.

## 0.19.0 — 2026-12-04

- **Write in documents together.** Several people can edit the same Word, Excel, PowerPoint,
  OpenDocument, CSV or text file at once: everyone's edits show as they are typed, with their
  names and cursors, and the file is saved by itself. Encrypted documents are still edited alone.

- **Share files and folders with people here.** Share on a file or folder in Files now also takes
  people who have an account, to view or to edit; they find it in their Files under "Shared with
  me". What you share, and taking it back, is under your name → Shared.

- **Links that let people edit.** A link to a folder can let anyone who has it add, rename and
  delete files (deleted ones go to your bin) and edit documents, without an account; a link to a
  document can let them write in it. Documents now also open as pages through links. Links follow
  a file or folder that is renamed or moved in Files.

## 0.18.1 — 2026-12-01

- **Photos: a resized copy goes without asking.** When two copies are the same picture at
  different sizes (a resized or "storage saver" copy), the larger one stays and gets what the
  other knew; "Needs you" no longer asks about them. Copies found in the library from before
  are folded the same way the next time Allod looks for copies. The tag chips under "Tags to
  check" look like the other pills, without a button's frame.

## 0.18.0 — 2026-12-01

- **Photos: "Needs you" all at once.** Possible copies can be answered together: keep every
  pair as versions (nothing is deleted), or keep the better copy wherever Allod can tell. Tags
  to check go one tag at a time, as a grid with the likely photos ticked already, saved a page
  at a time. They are optional now and no longer count in the "Needs you" badge.

## 0.17.0 — 2026-12-01

- **Messages: reactions.** The emoji people put on messages are kept and shown under them
  (how many, and who in the tooltip), from a WhatsApp backup from Android and from Signal's
  on-device backup. Chats imported before get theirs when the same backup is imported again.

- **Messages: names from your contacts.** Chats from a backup know many people only by their
  number; Messages now shows the name your contacts give that number, in the chat list, as the
  sender and in notes like "… added you" (the number is in the tooltip), and a search for the
  name finds them. The archive keeps the number, so a contact added or renamed shows at once.

- **Import: back to imports that are going on.** The import page shows the imports still
  running or waiting ("See them", or step 3), also those started earlier or elsewhere, instead
  of only under "Earlier imports". Its notes are spaced as they should be.

## 0.16.0 — 2026-12-01

- **Messages: Signal's on-device backup.** Signal → Settings → Chats → Chat backups (Android or
  iPhone) makes a SignalBackups folder: zip it (or put it in a folder on the server) and import
  it with your recovery key, as Signal shows it (with its `#` and `=`). All chats, groups and
  notes to self, with replies, edits, media, voice messages, long texts and polls; calls and
  group changes as notes. Importing a newer backup again adds what is new.

- **Photos: albums by date, with their dates.** Albums are in the order of their newest photo
  with a date (an undated photo's guess, often the day it was imported, no longer moves an old
  album to the top), encrypted ones among the others, and each shows when its photos were taken
  ("October 2018", "2015 – 2026").

- **"Looking at photos" shows how far it is.** It counts the photos to look at first; a job
  that can't tell how far it is shows a moving bar instead of one that stands still.

## 0.15.0 — 2026-11-30

- **Photos: the same photo from Google Photos and from elsewhere is kept once.** Google gives
  back files with their details moved around, so they looked like different files and waited in
  "Needs you". Now a JPEG whose picture is the very same is folded into the one that came first,
  albums and all, without asking; copies already in the library are folded the next time Allod
  looks for copies.

- **An import the server stopped during starts again by itself** (after an update or a
  restart), instead of failing; imports are safe to repeat. Not one that needs a password, and
  not one the server stopped during twice already.

- **Photos: turn photos.** In the viewer (the turn button, or R; Shift+R turns left) or for
  chosen photos ("Turn"). The turn is kept in the photo's details; the file stays as it is, and
  a download is the original.
- **Photos: set the date of any chosen photos,** not only undated ones: for old pictures that
  came through WhatsApp and carry only the day they were sent.
- Photos: dates from more file names: bursts (`…BURST20181018191011.jpg`) and WhatsApp on a
  computer ("WhatsApp Image 2025-02-07 at 20.14.55", the day it was sent, and counted as from a
  messenger).

## 0.14.0 — 2026-11-30

- **Photos shows your chats' pictures.** The pictures and videos of your WhatsApp, Telegram,
  Signal and Threema chats (in Messages) show in Photos where Messages keeps them, nothing
  copied: dated when sent, tagged by app, with who sent them. A picture you have already shows
  once. They stay out of the timeline: open their tag (WhatsApp, …) and choose "Show in the
  timeline", or keep any other tag out the same way. Deleting one in Photos hides it there; the
  chat keeps it.
- Photos: a picture no tool can read no longer stops "Look at photos".
- Photos: "Encrypt every photo" went only through the first few hundred photos when some
  couldn't be encrypted (a folder Allod may not change); it goes through all now.
- Photos: deleting chosen photos that fails halfway lets go of those already gone.

## 0.13.3 — 2026-11-30

- **Photos: tags are yours to fix.** In the viewer's details a wrong tag goes with its ✕ and
  another comes from "+ Tag"; for many photos at once, choose them and use "Not <tag>" (in a
  tag's view) or "Tag…". A tag taken away is never given again.
- **Photos: choose straight from the gallery.** Each photo has a circle on hover; once one is
  chosen all circles show and a click chooses. The chosen photos' bar floats at the bottom, with
  Tag…, Download, Encrypt, Delete and (undated) Set the date. Esc lets go.

- **Contacts: importing Google's contacts again no longer doubles them.** Google's cards have
  no UID; each import made new ones. Now a card's UID comes from what it says, and a card the
  same as one already there isn't added again.

## 0.13.2 — 2026-11-30

- **Faster uploads over a VPN or a long way.** A file now goes up in up to four pieces at once
  (over all files being uploaded), each over its own connection, and the server takes them in
  any order: one connection through a VPN often gets only a few MB/s, however fast the line is.
  A piece that breaks off is sent again on its own. Over HTTP/2 the pieces share one connection
  again: the README says how to set up the proxy.
- **Import: the speed on a line of its own.** The note below it no longer moves as the speed and
  the time left change.

## 0.13.1 — 2026-11-30

- **Review and fixes:** a Takeout part with Google Photos and Contacts or Drive no longer puts
  contacts' pictures or Drive's files into Photos, and calendars, contacts, mail and notes in
  Drive are left to Files. Kept uploads make room when the quota needs it (oldest first), and
  an expiring one an import is about to read stays. The import page starts its imports all or
  none. Links: a server that stalls is tried again, a redirect without a target is refused,
  odd characters in file names are replaced, and older ways to write a local IPv6 address
  (`::127.0.0.1`, NAT64 to a private address) are refused too. The Drive import refuses an
  archive that unpacks to far more than its size.

## 0.13.0 — 2026-11-30

- **Uploads are kept, to import again.** What you upload for an import stays a week after the
  import (failed or not), under Recent uploads on the Import page: **Import again** without
  sending it again, **Keep in Files**, or remove it. What Allod couldn't tell stays until you
  remove it. Choosing a file again that is still there (same name and size, and the same bytes
  at its start, middle and end) isn't sent again: the import goes straight on.
- **Google Drive from Takeout, into Files.** A Takeout part with Drive goes into Files, with its
  folders (under "Google Drive"), instead of being taken for photos and leaving every document
  out. Importing again adds only what is new or changed.
- **Every part of a Takeout part is found.** A part with Contacts and Calendar goes into both
  (before, only the first was seen and the calendars were left out); the upload stays until
  both imports ran. A part with nothing to import (only Gmail's settings) says so.
- **Import: speed and pause.** While files upload or links come in, the Import page shows how
  fast it goes and about how long is left. Pause stops uploads and links alike; what came
  stays, and Go on continues from there. A paused link stays paused, also across a restart of
  the server.

## 0.12.0 — 2026-11-30

- **Import from a link.** On the Import page, "From a link" takes download links (one per
  line) and the server fetches them itself: nothing goes through your computer, which matters
  for a Takeout of many gigabytes. For links that work without signing in: a file shared with
  anyone who has the link on Google Drive or Dropbox (their sharing pages are turned into the
  download), a Nextcloud share, a backup on a web server. What's wrong with a link (a web page,
  signing in, nothing there) is said right away. A dropped connection goes on from where it
  was, and so does a restart of the server. Only public addresses, never the server's own
  network. Google Takeout's own links need you signed in; have Takeout put the export into
  Google Drive and share the files from there.
- **Review and fixes:** calendar and contacts accounts reach only public HTTPS servers (also
  through redirects and item addresses), and read at most 32 MB of an answer; items named with
  an upper-case extension there are copied too.
- The plan collects the open items of every app in one place.

## 0.11.0 — 2026-11-29

- **Calendars and contacts from iCloud** (and Fastmail, Nextcloud, any CalDAV or CardDAV
  server): Calendar or Contacts → Accounts, with an app password. They are copied in and kept
  in step every 30 minutes (only what changed); they are read only here, as you change them
  there. What is deleted there is deleted here too, or kept, as you choose.
- Opening Calendar or Contacts for the very first time no longer shows an error.
- **Review and fixes:** a share link's password can't be guessed quickly (after 5 wrong ones, a
  wait); opening Mail and the search across apps do less work when nothing is encrypted; an
  import from the command line into a Messages archive that encrypts says to use the server.
- README, plan and website shorter, and up to date.

## 0.10.0 — 2026-11-29

- **Calendar: week and day views, and tasks.** Besides the month, a week and a day with the
  hours (events at the same time side by side, the time now; double-click an hour for a new
  event). Tasks (open ones first, by when they are due) made, ticked done and back, with a
  due date; they are kept in the calendars, so task apps that sync over CalDAV see them.
- **Invitations:** an invitation in Mail has "Add to calendar".
- **Faster sync for phones:** calendars and address books answer "what changed since last
  time" (sync tokens), so a phone no longer compares everything.
- **Encrypted Mail and Messages.** Turn on Encryption in Mail or Messages: every message (and
  every chat, with its media and its name) is kept encrypted for your key, what is there as a
  job, what comes in as it arrives. Mail syncs and imports go on while you are away. Reading
  and search need your key on the server (unlock with "decrypt on the server"); without it the
  app shows only when each message came. Nothing of what they say stays on disk readable: not
  the files, not the search index. `allod seal open` writes plain copies of both.
- **Share links.** A file, a folder or an album, for anyone you give the link to: they look and
  download (also everything as a zip), nobody can change anything. A link can end after a
  day, a week, a month or a year, and ask for a password. Your links are under your name →
  Shared links, where you take one back. Encrypted things aren't shared this way.
- **Notes, together:** two people (or two devices) changing a note at once no longer lose
  anything: the changes are merged line by line, and where both changed the same line both
  versions are kept. The note shows who else has it open, and changes made elsewhere.
- **Backup apps over WebDAV** see what they sent into an encrypting folder under the names they
  sent, for as long as it is there, so they don't upload it again (it was an hour).
- **A chat's media as a zip** (the chat's ⋯ → Media as a zip).
- A message deleted from a chat that came from a WhatsApp export stays deleted when a phone
  backup of the same chat comes in later.
- Photos: changes to a library run one at a time (an import, a folder being read, edits in the
  app), so none of them sees another half done.
- The Docker image brings an ffmpeg of its own, built for taking a frame of a video: 5 MB in
  place of some 385 MB.
- **Review and fixes:**
  - Notes, Calendar and Contacts (also over CalDAV and CardDAV) keep within the owner's quota.
  - A contact's picture at a web address isn't loaded (it would tell its host when you look);
    pictures in the card itself show, also from older phones' cards.
  - Zips made in the browser keep every name inside the zip's folder, whatever a file is called.
  - Reading documents for search no longer keeps documents you open waiting.

## 0.9.0 — 2026-11-29

- **Search everything at once** (Search, at the top of the side bar; on a phone in the tab bar):
  photos by what is in them and albums by name, mail, messages, notes, events, contacts, and
  files by name and by what documents say (Word, Excel, PDF, text and more). Each app shows a
  few of its best and leads into its own search. Files keeps its search index in the server's
  cache, never in your folders, and notices changes at once.
- **Calendar and Contacts.** Two new apps: a month of your calendars (on a phone, what comes
  next), each in its colour, with events made and changed in the app (all day or with times,
  where, repeating); contacts by name with their phones, emails, addresses and birthdays.
  Phones and Thunderbird sync both over **CalDAV and CardDAV** with an app password (the server
  tells them where with `/.well-known/caldav` and `/carddav`). On disk, an `.ics` file per event
  and a `.vcf` per contact, as other CalDAV servers keep them; a change made elsewhere is never
  overwritten. **Google Takeout's Calendar and Contacts** come in from Import.
- **Notes.** Notes and checklists as cards, pinned ones first, colours, labels, notebooks, the
  archive; tick a list's items right on the card; pictures and files attached. Each note is a
  Markdown file in your folder (`users/<name>/notes`), readable by Obsidian or any editor; a
  change made elsewhere is never overwritten. Deleting goes to a bin, with Undo. **Google Keep**
  comes in from a Takeout (Import), with lists, pictures, colours and labels.
- **Edit documents.** Word, Excel, PowerPoint, OpenDocument and text files open with an Edit
  button where you may change them: type in the page, Save, and the file is saved in its own
  format, in place (an encrypted one while you decrypt on the server, and it stays encrypted).
  Locked files aren't edited here, so saving can't drop their password.
- **Download several things as one zip:** in Files, Choose (then Download or Delete), "Download
  all", and folders; in Photos, the chosen photos with their Live Photo videos and RAW files; in
  Mail, all of a message's attachments. Encrypted things go in decrypted.
- **Encryption, further:**
  - **Add photos encrypted on this device:** they never reach the server plain; their date
    (from a JPEG's EXIF), size and thumbnails are made in your browser.
  - **Tags and search by text for encrypted photos**, while you decrypt on the server: it looks
    at each one once, in its memory, and keeps what it saw encrypted with the photo.
  - **The same photo encrypted twice** (from two imports) is kept once, with the albums of both.
  - **Share encrypted things** with the people of a library ("Who can open them"): everything
    there is encrypted again for them, on the server while it holds your key.
  - **`allod seal open <folder> --out <new folder>`** makes a plain copy of a folder with
    encrypted things in it, without the app.
- **Review and fixes** of encryption: an encrypted file is shown in the page only as a picture,
  video or sound, never as a page of Allod (where your key is); someone may add to another
  person's encrypted folder without keys of their own; copying a folder keeps its encrypted
  files' names; WebDAV won't copy an encrypted item to another place; unlocking while Photos is
  loading no longer hides encrypted photos; the bin works across disks on Linux too.
- On a phone, the tab bar has Photos, Messages, Mail, Files and Search; Notes, Calendar,
  Contacts and Import are under More. "Choose" in Photos and Files sits in the toolbar.
- Caches (indexes, thumbnails in `.allod/`) no longer count towards a user's quota.
- CI builds the image and starts it on every push (a package missing from the image had kept
  it from starting since the zip downloads, before this release).

## 0.8.0 — 2026-11-29

- **Encryption, the first part: your key.** Under your name → Encryption, set up a key of your
  own: it is made in your browser, with 24 recovery words shown once (three are asked back) and
  a passphrase you choose. The server keeps only your public key and your key locked with the
  passphrase, never the passphrase or the words. The app says plainly what this keeps from the
  server's admin and what not, and that without the passphrase and the words nobody can get
  your data back.
- **Unlock and lock** with the lock next to your name: with the passphrase, or the recovery
  words if you forgot it. Choose to decrypt in this browser (the default; the key never leaves
  the device) or on the server (the key stays in its memory only, for 30 minutes after the last
  use, and is forgotten on lock and sign-out). The device forgets the key after 12 hours
  without use, or with "Keep unlocked on this device" after 30 days. Change the passphrase and
  check your recovery words there too.
- **Encrypted files.** In Files, "Encrypt what comes into this folder": what you add there is
  encrypted in your browser before it leaves the device, names included; what arrives from
  elsewhere (a phone backup over WebDAV) is encrypted by the server as it comes in, and only
  your key opens it again. "Encrypt" and "Decrypt" work on single files and whole folders too.
  Encrypted things show a small lock and, while locked, only "Encrypted file"; unlocked, their
  names, previews and downloads, decrypted on your device (videos stream and seek). On disk each
  is a standard age file, readable without Allod.
- **Encrypted photos.** In Photos (the lock next to the search): "Encrypt what comes in" for the
  library, so imports and phone backups are kept only encrypted; "Encrypt" on chosen photos, an
  album (its name too), or everything already there. Encrypted photos show in the timeline and
  in albums with a small lock while you are unlocked, and not at all while locked (a note says
  how many there are). Their thumbnails and details are encrypted as well; search by text and
  automatic tags don't look at them yet.
- **Decrypting on the server**, if you choose it when unlocking: encrypted files, thumbnails,
  previews and documents shown as pages are decrypted by the server on the fly, in memory only,
  never written to its disk; it forgets your key 30 minutes after its last use, on lock and on
  sign-out.
- **Review and fixes** for Mail and the bin:
  - A mail account's stored password is only ever sent to the server it was given for: a new
    server, port, username or turning off TLS needs it again.
  - Attachments with a made-up type are downloaded, never shown in the app.
  - Mail deleted in one account no longer keeps the same mail out of another account; a
    deletion is remembered before the file goes, so a crash can't bring it back.
  - A message the mail server sends back empty is asked for again on the next syncs instead of
    being skipped for good; removing an account while it syncs stops the sync.
  - Flags set by other mail programs (Dovecot's keywords) are kept; folders named only `/` or
    `.` on the server no longer stop a sync; huge or broken `.mbox` files no longer fill the
    memory.
  - Restoring from the bin never overwrites or removes what is at the name now, also across
    disks; a delete across disks that can't remove everything keeps the bin's copy; a bin item
    made by hand can't pull in files from elsewhere. The bin's size is measured.
  - Mail: dialogs open again after Esc, "Show more" no longer mixes lists, and switching archive
    no longer shows the old one's counts.

## 0.7.0 — 2026-11-29

- **Mail.** A new archive for your mail, next to Photos, Messages and Files. Every message is a
  file of its own, as it came, in Maildir folders (one per mail folder, one folder per account)
  that Thunderbird, mutt, Dovecot and others read too. Read and flagged are in the file names.
- **IMAP accounts:** add an account with its address and an app password (Gmail, iCloud,
  Outlook, GMX, web.de, Posteo, mailbox.org and Fastmail know their servers). Allod tries the
  login, copies everything, then looks for new mail and changed flags every 15 minutes, or when
  you press "Sync now". Gmail's All Mail is copied once and its labels kept as labels. A sync that
  breaks off goes on where it stopped; mail deleted on the server stays in your archive. The
  password is stored on the server, encrypted with a key in its configuration folder, and never
  shown again; an admin of the server could still read it, and the app says so.
- **Google Takeout's Mail** and other `.mbox` files: drop the Takeout `.zip` or the `.mbox` on
  the import page, or `allod mail import mbox`. Read as a stream, so a mailbox of many gigabytes
  needs little memory; labels decide the folder; each message is kept once, whichever folder,
  label or source it came from; damaged messages are skipped and counted.
- **Reading mail:** accounts and folders, a list, threads, search with `from:`, `to:`,
  `subject:`, `has:attachment`, `is:unread`, `in:`, `label:`, `before:` and `after:`. HTML mail is
  shown in a sandbox that runs no scripts at all, and pictures from the web load only when you
  ask, so senders can't tell when you read their mail. Attachments download; pictures preview;
  office files and PDFs open as pages, as in Files. Deleting is for good and remembered, so no
  sync brings it back.
- **Command line:** `allod mail import mbox`, `allod mail sync` (the password from
  `ALLOD_MAIL_PASSWORD` or a prompt, not stored) and `allod mail reindex`.
- Every user gets a Mail archive (`users/<name>/mail`), also existing ones on the next start.
- **A bin in Files.** Deleting a file or folder moves it to the place's bin, at once, with an
  "Undo" right after. The bin (a button next to "Add a folder") shows what is there, from where,
  when and by whom: restore it to where it was (folders that are gone come back too), delete one
  thing for good, or empty the bin. Things stay 30 days, then go for good by themselves.
- The bin is a hidden folder, `.allod-bin`, at the root of each place, on the same disk: deleting
  even a big folder is instant. It counts towards the owner's quota until emptied; Files says
  how much emptying it frees.
- WebDAV DELETE goes to the bin too, so a backup app tidying up can be undone.

## 0.6.0 — 2026-11-29

- **Documents.** Office files and PDFs open as pages in Files: Word, Excel, PowerPoint,
  OpenDocument, PDF, text, CSV, Markdown and more, rendered on the server by OpenDocument.core,
  with sheet tabs, slides, zoom and find in the document. Locked files open with their
  password. Each document is shown in its own sandbox, so nothing in it can reach the app.

## 0.5.0 — 2026-11-29

- **WebDAV: back up your phone.** Backup apps like PhotoSync and FolderSync, the iPhone's Files
  app, Finder and Windows connect to `/dav/` with an app password. They see the folders Files
  shows, with the same rights, and a **Photos upload** folder for each Photos library you may add
  to: what is sent there goes into Photos (copies are noticed, folders become albums).
- **App passwords** for devices and apps (your name → Devices and apps): shown once, stored as a
  hash, with when each was last used, revoked with one click. The account password never works
  for WebDAV, and wrong guesses are slowed down like logins.
- **Search by text.** Find photos by what is in them: "a dog on the beach", "red car". The model
  that tags photos looks once and gives both, on the server; nothing new to download.
- **Fixing dates.** On the Undated page, choose photos and give them the day (and time) they
  were taken; they join the timeline, and in a library Allod lays out they move into place.
- The setting "Automatic tags" is now "Tags and search".
- The day headings in the timeline no longer let the right-most photo of a row show through
  when scrolling.
- **Install it like an app.** The web app can be installed on phones and computers (a PWA):
  its own window and icon, shortcuts to Photos, Messages, Files and Import, and it opens offline
  with a kind word instead of the browser's error. Your data is never kept by it; it always
  comes from your server.
- **Files:** move files and folders ("Move to…", or drag them onto a folder or a breadcrumb).
- **Review and fixes** across the server, the photo library, the importers and the web app:
  - Hidden files in a shared folder (like `.ssh`) can no longer be opened by typing their path;
    links can't lead out of a folder, not even through folders that don't exist yet.
  - What others add to someone's own folder counts towards that person's quota.
  - Reading a folder in place no longer stops after a photo in it was edited; your own files in
    its `Imports/` folder are only hidden, never deleted, unless Allod may change files there.
  - Stacks stay whole when a better copy arrives, when the cover's file is missing, and when a
    file is moved.
  - WhatsApp: a chat export imported after a backup (or a second export with media) no longer
    doubles messages; replies from a backup are kept; a new backup doesn't copy all media again.
  - Signal no longer hangs on a damaged attachment; Threema reads times in your time zone and
    streams media instead of loading it whole.
  - Plain photo imports go on past an unreadable file, and pair files only within one folder.
  - The timeline no longer breaks when a day shows up twice (photos from other time zones);
    dropping thousands of files on the import page stays fast.
  - Phone layouts: the viewer, the tabs, dialogs and the admin pages fit narrow screens.


## 0.4.0 — 2026-11-29

- **Photo folders you already have, read in place.** Point a library at an existing folder
  (Admin → Libraries, or `allod photos scan --folder`). Allod shows it as it is, with its folders
  as albums: nothing is renamed or moved, and only imports are written there, into its
  `Imports/` subfolder. Allod's notes about each photo (sidecars) stay in the library's own
  folder. Deleting only hides a photo, unless you allow Allod to change files there. The folder
  is read again on start, on request ("Look for new files"), or with `allod photos scan`.
- **Album names in the app.** Rename an album without renaming its folder.
- **Files.** Folders on the server as they are: everyone's own folder, folders an admin maps to
  people (to look at or to change), and the folders of their Photos libraries. Drop files or
  whole folders on the page to add them; new folders, renaming, deleting, downloads and
  previews.
- **Running the container your way:** as uid 1000 (default), as your user (`PUID`/`PGID`), as
  root (files added to a folder take its owner), or as a service account sharing a group
  (`group_add`, `UMASK`). See the README.
- `allod photos import files` imports plain photos, folders and zips from the command line.
- **Stacks.** Versions of one picture stay together, one of them in the gallery and the
  others a click away. A black and white version and its colour photo are stacked on their own;
  for other copies, "Needs you" now also offers "Keep both as versions".
- Long album names no longer push album cards into each other.
- The years next to the timeline no longer cover the photos.
- The plan now describes keeping a library private from the server's admin (end-to-end
  encryption; planned, see PLAN.md).

## 0.3.0 — 2026-11-29

- **Drop anything in.** The import page takes photos, videos, whole folders and archives, and
  works out what they are: a Google Takeout, chat exports or backups from WhatsApp, Telegram,
  Signal and Threema, or just photos and videos. You only say where it goes and what a source
  needs (a key, a password).
- **Photos and videos as they are.** A new import for plain files, folders and zips. Folders
  become albums (not the ones every camera makes, like `DCIM` or `2024-05`), Live Photos and
  RAW + JPEG stay together, and a file's own date is kept as a hint.
- **Import in steps.** Bring it in, check what was found, import — instead of one long form.

## 0.2.0 — 2026-11-29

- **Automatic tags.** Photos get tags: from their camera and origin (phone, camera, screenshot,
  internet, video), and, when an admin turns it on, from a model that runs on the server (people,
  animals, landscapes, food, documents, memes and more). The gallery filters by tag.
- **Better copies.** When the same photo comes in twice — the original and a re-encode, as
  Google's storage saver makes them — the better copy stays and takes over everything the other
  knew; the other is gone for good. Older libraries are searched for copies too.
- **Full WhatsApp backups.** The whole history from Android (the end-to-end encrypted backup,
  crypt15 or crypt14, with its key) or from an unencrypted iPhone backup — in the web app or with
  `allod messages import whatsapp-backup`. Chats already imported from exports are merged, not
  doubled.
- **Needs you.** Where Allod isn't sure (two copies, a tag), it asks on one page instead of
  guessing. Answers are written into the files and never asked again.

## 0.1.0 — 2026-11-29

The first release: Photos and Messages on your own server.

- **Photos.** Import a Google Photos Takeout (folders, `.zip`, `.tgz`, split over parts) into a
  plain folder library: every photo once, named by when it was taken, with an XMP sidecar for
  places, people, albums and where it came from. Live Photos and edits stay together. Albums
  are folders of hard links. Upload or copy times never pose as capture times: such photos wait
  in `undated/`. Chat images, memes and downloads go to `received/`, outside the timeline.
- **Messages.** Archive chats from WhatsApp (chat exports, iPhone and Android, any language),
  Telegram (Desktop export), Signal Desktop (its encrypted database and attachments) and Threema
  (Android data backup). Each chat is a folder with `messages.jsonl` and its media; importing
  again adds only what is new. The same conversation on several services shows as one.
- **Web app.** A timeline with a viewer that shows what Allod knows about each photo; chats
  with search across all of them; imports by upload or from the server's import folder; users,
  quotas and shared libraries for admins. Light and dark, phone and desktop.
- **Deleting is for good**, with fingerprints, so no later import brings it back.
- **Server.** One Docker image (`ghcr.io/andiwand/allod`, amd64 and arm64) with two volumes:
  `/data` for your files and `/config` for accounts and settings. See the README for setup,
  HTTPS behind a reverse proxy, and backups.

Known limits: thumbnails are made when first shown; message search scans the files; files put
into a library by hand are not picked up; no phone app yet.
