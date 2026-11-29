# Changelog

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
