<p align="center"><img src="brand/allod.svg" alt="" width="88"></p>

<h1 align="center">Allod</h1>

<p align="center"><b>Your photos, calendar, notes, documents, mail and messages, owned outright.</b><br>
Open-source apps that keep your data as plain files on your own devices, with an optional server
for sync and sharing.</p>

---

> Allod is early. What works today: importing a Google Photos Takeout into a clean, open photo
> library; archiving chats from WhatsApp, Telegram, Signal and Threema; and a server with a web
> app for both, ready for Docker. The plan is in [PLAN.md](PLAN.md). The name may change.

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

| App       | What it is                                                       |
| --------- | ---------------------------------------------------------------- |
| Calendar  | Calendars and tasks (`.ics`), served over CalDAV                 |
| Contacts  | Address book (`.vcf`), served over CardDAV                       |
| Photos    | Photo and video library, backup from the phone, albums, sharing  |
| Notes     | Markdown notes                                                   |
| Documents | Office documents, built on [OpenDocument.core](https://github.com/opendocument-app/OpenDocument.core) |
| Mail      | An archive of your mailboxes: searchable and restorable. Not a mail server |
| Messages  | An archive of your chats (WhatsApp, Signal, Telegram, …). Not a messenger |

## Bring your photos home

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

## Keep your WhatsApp chats

In WhatsApp, open a chat → Export chat → Include media, and save the `.zip` (iPhone) or the
`.txt` with its files (Android). Then:

```sh
pnpm allod messages import whatsapp ~/Downloads/WhatsApp\ Chat*.zip --library ~/Messages --me "Your Name"
```

Exports stop at 40,000 messages per chat. For everything, use the backup: on Android, turn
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

## The web app

`allod serve` runs the server with its web app:

- **Photos:** a timeline of your photos and videos, albums, a viewer that shows where each
  photo came from.
- **Messages:** your chats from every service, one conversation even when it spans WhatsApp
  and Signal.
- **Files:** your own folder, folders an admin gives you, and your photo folders, to browse and
  add to.
- **Import:** drop anything in (photos, folders, zips, a Takeout, chat exports and backups) and
  it works out what it is; admins can also pick from the server's folders.
- **Admin:** users, quotas, shared libraries and folders.

The first visit asks for a setup code the server prints in its log. The web app needs the server and an account, even on one
computer; the files stay usable without either.

```sh
pnpm build                              # builds the web app once
pnpm allod serve --data ~/allod/data    # then open http://localhost:8080; accounts go to ~/allod/config
```

Video previews need `ffmpeg`, iPhone photos (HEIC) `heif-convert` (or `sips` on a Mac); the
Docker image has both.

## Run the server with Docker

One image holds the server and the importers: `ghcr.io/andiwand/allod` (amd64 and arm64).
With [`compose.yaml`](compose.yaml):

```sh
mkdir -p data config import && sudo chown 1000:1000 data config   # the container runs as uid 1000
docker compose up -d                                 # the web app on http://<server>:8080
docker compose logs allod | grep code                # the setup code for the first admin
cp ~/Downloads/takeout-*.zip import/                 # then Import → From the server, as admin
```

- **Your data** is in `data/users/<name>/`, as plain files; shared libraries wherever an admin
  puts them. Copy it, move it, hand it on.
- **The server's configuration** (accounts with password hashes, sessions, import jobs,
  settings) is in `config/`, kept apart. Back it up too, but don't hand it on.
- **Backups** must keep hard links (albums): rsync `-H`, restic, Borg and Time Machine do.
- **Time zone:** set `TZ` in `compose.yaml` before the first import. New libraries read photo
  and WhatsApp times without a zone in it.
- **Import folders:** `import/` is offered to admins in the web app. Admin → Server can change
  the list; once saved there, it replaces `ALLOD_IMPORT`.
- **Photo folders you already have** can be read in place (Admin → Libraries → An existing photo
  folder): nothing in them is renamed or moved, their folders are the albums, and imports go to
  an `Imports/` subfolder. Mount them into the container, read-only if Allod shouldn't add
  anything (`- /srv/photos:/photos:ro`).
- **Who owns the files.** A mounted folder keeps the owners and permissions it has on the server;
  Docker can't map them per volume. So pick how Allod runs:
  - *As one user* (default uid 1000, or `PUID`/`PGID` with `user: "0:0"`): what it writes belongs
    to that user. Simple when one person's photos are involved.
  - *As root* (`user: "0:0"` without `PUID`): files Allod adds to a folder read in place take that
    folder's owner and group, so every user's folder stays theirs, whatever their uid.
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
