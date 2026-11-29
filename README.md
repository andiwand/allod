<p align="center"><img src="brand/allod.svg" alt="" width="88"></p>

<h1 align="center">Allod</h1>

<p align="center"><b>Your photos, calendar, notes, documents, mail and messages, owned outright.</b><br>
Open-source apps that keep your data as plain files on your own devices, with an optional server
for sync and sharing.</p>

---

> Allod is early. What works today: Photos (import a Google Takeout or any photos and videos
> into a clean, open library, or read a photo folder you already have in place), the Messages
> archive (WhatsApp, Telegram, Signal and Threema), the Mail archive (any IMAP account, Gmail,
> Google Takeout's mbox), Files, Notes, Calendar and Contacts (with CalDAV and CardDAV),
> Documents, and a server with a web app for all of them, ready for Docker. The plan is in
> [PLAN.md](PLAN.md). The name may change.

An *allod* (allodium) was land held outright, owned in full. Allod applies that idea to your
data. It gives you the everyday services you rely on, but:

- **Local first.** Every app works on one device, offline. Your data is
  plain files in a folder, in open formats (`.ics`, `.vcf`, `.eml`, Markdown, JPEG, …). To back up,
  copy the folder. To move to a new device, move the folder.
- **Cloud optional.** The same apps can sync through a server: one you host yourself, or maybe
  later a hosted subscription. The server is a sync peer and a way to share. Your data never
  depends on it.
- **One app at a time.** Each app stands alone. If you only want the calendar, install only the
  calendar. Nothing else is needed.
- **Standards at the edges.** Wherever a standard protocol exists (CalDAV, CardDAV, IMAP,
  WebDAV), Allod will speak it, so other clients and services keep working with your data.

| App       | What it is                                                       | Today |
| --------- | ---------------------------------------------------------------- | ----- |
| Photos    | Photo and video library, albums, backup from the phone over WebDAV, share links | works |
| Messages  | An archive of your chats (WhatsApp, Signal, Telegram, Threema). Not a messenger | works |
| Files     | The server's folders as they are: browse, add, tidy up, share links | works |
| Calendar  | Calendars and tasks (`.ics`), month, week and day, served over CalDAV | works |
| Contacts  | Address book (`.vcf`), served over CardDAV                       | works |
| Notes     | Markdown notes and checklists, Google Keep import                | works |
| Documents | Office documents shown and edited, built on [OpenDocument.core](https://github.com/opendocument-app/OpenDocument.core) | works |
| Mail      | An archive of your mailboxes (IMAP, Gmail, Takeout), searchable. Not a mail server | works |

## Bring your photos home

The quickest way is the server with its web app (see [Run the server with
Docker](#run-the-server-with-docker)): drop the Takeout on the import page. The same imports
also run from the command line:

1. Request a Takeout at [takeout.google.com](https://takeout.google.com): "Deselect all", then
   only **Google Photos**, `.zip` or `.tgz`, 50 GB parts. Download all parts when Google's email
   arrives.
2. Import them into a library (any folder; it is created if needed). You need Node 24 or
   later (and Perl on Linux, for exiftool):

   ```sh
   git clone https://github.com/andiwand/allod && cd allod
   corepack enable && pnpm install
   pnpm allod photos import google-takeout ~/Downloads/takeout-*.zip --library ~/Photos
   ```

Not from Google? `pnpm allod photos import files <photos, folders or zips>... --library ~/Photos`
takes photos and videos as they are; their folders become albums.

What you get:

```
Photos/
  allod.toml                         layout and rules, yours to change
  library/2024/2024-05/2024-05-01_143012.jpg      every photo once, named by its capture time
  library/2024/2024-05/2024-05-01_143012.jpg.xmp  its sidecar: dates, places, people, albums, origin
  library/2024/2024-05/2024-05-01_143012.mp4      the Live Photo video, same name
  library/undated/                   photos with no trustworthy date, to fix later
  albums/Italy 2024/                 albums as folders of hard links: no extra space
  received/messenger/                WhatsApp and other received media, kept out of the timeline
```

- Your photos are never changed; only their names are. Google's descriptions, places, people
  and favourites go into the sidecars (XMP, which darktable, digiKam, Lightroom and exiftool
  read).
- Upload or copy times are never taken for capture times; such photos land in
  `library/undated/` instead of piling up on one day.
- Running the import again, or with more parts, is safe: nothing is imported twice.
- Your backup must keep hard links (rsync `-H`, restic, Borg and Time Machine do).

### Or keep the folder you have

If your photos already live in folders you like, Allod can read them in place instead:

```sh
pnpm allod photos scan --library ~/allod-photos --folder ~/Pictures
```

Nothing in `~/Pictures` is renamed or moved, and Allod writes there only to put imports into
its `Imports/` subfolder. Its folders are the albums. Allod's own data (sidecars, the index)
stays in `--library`. Deleting a photo only hides it, unless you add `--write`. Run the command
again without `--folder` to pick up what changed; the server reads its folders again on every
start.

## Keep your WhatsApp chats

In WhatsApp, open a chat → Export chat → Include media, and save the `.zip` (iPhone) or the
`.txt` with its files (Android). Then:

```sh
pnpm allod messages import whatsapp ~/Downloads/WhatsApp\ Chat*.zip --library ~/Messages --me "Your Name"
```

Exports hold at most 10,000 messages with media (40,000 without). For everything, use the backup: on Android, turn
on the end-to-end encrypted backup (Chats → Chat backup), note its 64-digit key, and copy the
phone's `Android/media/com.whatsapp/WhatsApp` folder; on an iPhone, make an unencrypted backup in
Finder or iTunes. Chats you already imported from exports are merged, not doubled:

```sh
pnpm allod messages import whatsapp-backup ~/WhatsApp --key "…64 digits…" --me "Your Name" --library ~/Messages
pnpm allod messages import whatsapp-backup ~/Library/Application\ Support/MobileSync/Backup/<id> --library ~/Messages
```

Telegram, Signal and Threema work the same way:

```sh
pnpm allod messages import telegram ~/Downloads/Telegram\ Desktop/DataExport_* --library ~/Messages
pnpm allod messages import signal --library ~/Messages          # reads Signal Desktop on this computer
pnpm allod messages import threema threema-backup.zip --password … --me "Your Name" --library ~/Messages
```

Each chat becomes a folder: `<service>/<chat>/messages.jsonl` (one message per line),
`media/` with the photos, videos and voice messages, and `chat.toml`. Importing a newer
export of the same chat adds only what is new.

## Keep your mail

Mail is an archive: it copies your mail in, keeps every message as a file of its own (in
Maildir folders, which Thunderbird, mutt, Dovecot and others read), and makes it searchable. It
sends nothing and changes nothing on your mail server. Mail deleted there stays in your archive.

**Gmail, once and for all, with Google Takeout:** at [takeout.google.com](https://takeout.google.com)
choose only **Mail**, download the export, and drop the `.zip` (or the `.mbox` inside
`Takeout/Mail/`) on the web app's import page. Or from the command line:

```sh
pnpm allod mail import mbox ~/Downloads/takeout-*.zip --library ~/Mail --account you@gmail.com
```

Each message is stored once, in the folder its labels say (Inbox, Sent, your own label, else
Archive); its labels are kept beside it. Thunderbird's and Apple Mail's `.mbox` exports work
the same way.

**Any account, and staying in step, over IMAP:** in the web app, Mail → **Add an account**,
give your address and an **app password**: Gmail (myaccount.google.com/apppasswords, with
2-Step Verification on), iCloud (account.apple.com), Fastmail, GMX, web.de and most others want
one instead of your usual password. Allod tries it, copies everything (for Gmail: All Mail once,
with your labels), then looks for new mail every 15 minutes. The password is stored on the
server, encrypted, so it can sync while you're away; an admin of the server could read it.
Takeout first and IMAP after works well: what is there already isn't downloaded again.

```sh
ALLOD_MAIL_PASSWORD=… pnpm allod mail sync --library ~/Mail --account you@example.org --host imap.example.org
```

What you get:

```
Mail/
  you@gmail.com/
    account.toml            where it comes from (never a password)
    INBOX/cur/1717230000.M412Q3Ra1b2c3d4.allod:2,S    one file per message, flags in the name
    Sent/  Archive/  Work/Clients/
    labels.jsonl            Gmail's labels
  deleted.jsonl             what you deleted, so it doesn't come back
```

## The web app

`allod serve` runs the server with its web app:

- **Photos:** a timeline of your photos and videos, albums, tags, stacks (versions of one
  picture kept together), search by what is in a photo ("a dog on the beach"), a viewer that
  shows where each photo came from, dates for undated photos, and "Needs you" for what Allod
  isn't sure of.
- **Messages:** your chats from every service, one conversation even when it spans WhatsApp
  and Signal.
- **Mail:** your accounts and their folders, threads, search (`from:`, `subject:`,
  `has:attachment`, `before:2020` …), attachments (documents open as pages), and how each
  account's sync went. Mail is shown in a sandbox that runs no scripts, and pictures from the
  web load only when you ask, so senders can't see when you read their mail.
- **Files:** your own folder, folders an admin gives you, and the folders of your Photos
  libraries, to browse, add to and tidy up. Office files and PDFs open as pages (Documents).
  What you delete waits in a bin for 30 days.
- **Import:** drop anything in (photos, folders, zips, a Takeout, chat exports and backups,
  mbox files) and it works out what it is; admins can also pick from the server's folders.
- **Admin:** users, quotas, shared libraries and folders.

Install it on a phone or computer like an app: in Chrome or Edge, use the install button in the
address bar (or "Allod on this device" under your name); on an iPhone, Share → Add to Home
Screen. It then opens in its own window; your photos and files still come from your server.

The first visit asks for a setup code that the server prints in its log. The web app needs the
server and an account, even on one computer; the files stay usable without either.

```sh
pnpm build                              # builds the web app once
pnpm allod serve --data ~/allod/data    # then open http://localhost:8080; accounts go to ~/allod/config
pnpm allod users add anna --admin --data ~/allod/data   # or add users from the command line
```

Video previews need `ffmpeg`, iPhone photos (HEIC) `heif-convert` (or `sips` on a Mac); the
Docker image has both.

## Keep things from the server's admin (encryption)

Under your name → **Encryption**, set up a key of your own: the web app makes your key
in the browser, shows 24 recovery words once (it asks three of them back), and you choose a
passphrase. The server keeps only your public key and your key locked with the passphrase; it
never sees the passphrase or the words. The lock next to your name unlocks and locks.

- **What it keeps from others:** what is in encrypted files and photos, and their names and
  details, from whoever runs the server, from someone with its disks or backups, and from other
  users. **Not hidden:** how many there are, their sizes, dates of change, which folder.
- **Decrypt in this browser** (the default) or **on the server** (your key is in the server's
  memory for 30 minutes after its last use, so its admin could read your things then). "Keep
  unlocked on this device" keeps the key for 30 days instead of 12 hours.
- The web app's code comes from the server: an admin who wants to could serve code that takes
  your key. The planned phone and computer apps don't have this weak spot.
- **Lose the passphrase and the words, and the data is gone.** Nobody can get it back.
- **Files:** "Encrypt what comes into this folder" (a folder, or a whole place), or "Encrypt" on
  single files and folders. What you add in the browser is encrypted there, before it leaves
  the device; phone backups over WebDAV are encrypted by the server as they arrive.
- **Photos:** the lock next to the search: "Encrypt what comes in" for the whole library, and
  "Encrypt" on chosen photos, an album, or everything already there (done by the server, which
  has those plain already). Encrypted photos show in the timeline, with a small lock, only
  while you are unlocked; search by text and tags work while the server holds your key.
- **Mail and Messages:** Encryption in either app keeps every message and chat encrypted, what
  is there and what comes in (syncs and imports go on while you are away). They are read on
  the server, while it holds your key; without it only when each message came shows.
- Encrypted files are standard [age](https://age-encryption.org) files: `age -d -i key.txt
  photo.age` opens them without Allod. See [spec/encryption.md](spec/encryption.md).

## Calendars and contacts on your phone

Phones and Thunderbird sync Calendar and Contacts over CalDAV and CardDAV:

1. In the web app, open your name → **Devices and apps** and make an app password.
2. On an iPhone: Settings → Calendar (or Contacts) → Accounts → Add Account → Other → CalDAV
   (or CardDAV) account: the server's address, your username and the app password. On
   Android, DAVx5 with the server's address. In Thunderbird, a new calendar "On the network".
3. The server tells them where to look (`/.well-known/caldav`, `/.well-known/carddav`); if an
   app asks for the address itself, give it `https://<your server>/dav/`.

## Back up your phone

Backup apps and file managers that speak WebDAV can send photos and files to the server.

1. In the web app, open your name → **Devices and apps**, give the device a name ("iPhone
   backup") and create an app password. It is shown once, with the address and your username.
2. **PhotoSync** (iPhone, Android): Settings → Configure → WebDAV → add a server with the
   address `https://your-server/dav/` (host, port 443 or 8080, path `/dav/`), your username and
   the app password; as target folder pick **Photos upload**. Then send everything, or turn on
   auto transfer. Photos that are already in Allod are not added twice.
3. **Other apps** (FolderSync, the iPhone's Files app, Finder → Go → Connect to Server, Windows
   → Map network drive): the same address, username and app password. You see your folders as
   in Files; **Photos upload** takes photos and videos into Photos, folders you send them in
   become albums.

Use HTTPS when the phone sends over the internet (put the server behind a reverse proxy, see
below); Windows only signs in to WebDAV over HTTPS. Revoke an app password and the device using
it stops at once.

## Run the server with Docker

One image holds the server and the importers: `ghcr.io/andiwand/allod` (amd64 and arm64).
With [`compose.yaml`](compose.yaml):

```sh
mkdir -p data config import && sudo chown 1000:1000 data config   # the container runs as uid 1000
docker compose up -d                                 # the web app on http://<server>:8080
docker compose logs allod | grep code                # the setup code for the first admin
cp ~/Downloads/takeout-*.zip import/                 # then Import → From the server's folders, as admin
```

- **Your data** is in `data/users/<name>/`, as plain files; shared libraries wherever an admin
  puts them. Copy it, move it, hand it on.
- **The server's configuration** (accounts with password hashes, sessions, import jobs,
  settings) is in `config/`, kept apart. Back it up too, but don't hand it on.
- **Backups** must keep hard links (albums): rsync `-H`, restic, Borg and Time Machine do.
- **Time zone:** set `TZ` in `compose.yaml` before the first import. New libraries use it for
  photo and WhatsApp times that carry no zone.
- **Import folders:** `import/` is offered to admins in the web app. Admin → Server can change
  the list; once saved there, it replaces `ALLOD_IMPORT`.
- **Photo folders you already have** can be read in place: mount them into the container
  (`- /srv/photos:/photos` in `compose.yaml`, with `:ro` if Allod shouldn't add anything), then
  in Admin → Libraries create a library (or edit one) and fill in "An existing photo folder".
  Nothing in it is renamed or moved, its folders are the albums, and imports go to its
  `Imports/` subfolder. Allod's own data stays in the library's folder.
- **Who owns the files.** A mounted folder keeps the owners and permissions it has on the server;
  Docker can't map them per volume. So pick how Allod runs:
  - *As one user* (default uid 1000, or `PUID`/`PGID` with `user: "0:0"`): what it writes belongs
    to that user. Simple when one person's photos are involved. With `PUID`, Allod gives `/data`
    and `/config` to that user on start; your mounted folders are left as they are.
  - *As root* (`user: "0:0"` without `PUID`): files Allod adds to a folder read in place or a Files
    folder take that folder's owner and group, so every user's folder stays theirs, whatever their uid.
  - *As a service account sharing a group* with the folders' owners: `group_add: ["<gid>"]` and
    `UMASK: "002"`, with the folders group-writable and setgid (`chmod -R g+rwX` and
    `find … -type d -exec chmod g+s {} +` on the server). New files keep the folder's group and
    stay writable for its owner.
- **HTTPS:** the server speaks plain HTTP. Beyond your home network, put it behind a reverse
  proxy that terminates TLS, for example Caddy:

  ```
  photos.example.org {
      reverse_proxy localhost:8080
  }
  ```

  Caddy sends `X-Forwarded-Proto`, so sign-in cookies are marked secure. Set
  `ALLOD_TRUST_PROXY: "1"` in `compose.yaml` so the login throttle sees each client's address,
  not the proxy's. Allow large request bodies if your proxy limits them (uploads come in 8 MB
  pieces).

## Development

Node 24+, pnpm via `corepack enable`. `pnpm test`, `pnpm check`, `pnpm build`. See
[AGENTS.md](AGENTS.md) for the conventions and [spec/](spec/) for the formats.

## Licence

[MIT](LICENSE).
