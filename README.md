<p align="center"><img src="brand/allod.svg" alt="" width="88"></p>

<h1 align="center">Allod</h1>

<p align="center"><b>Your photos, calendar, notes, documents, mail and messages, owned outright.</b><br>
Open-source apps that keep your data as plain files you own, with a server you run for sync,
sharing and the web app.</p>

---

An *allod* was land held outright. Allod does that for your data:

- **Files are the truth.** Open formats (JPEG + XMP, `.ics`, `.vcf`, Maildir, Markdown, JSON
  Lines) in folders you can copy, back up and read without Allod.
- **Standards at the edges.** CalDAV, CardDAV, WebDAV and IMAP, so your other apps keep working.
- **Each app stands alone.** Use one, or all of them on one server.
- **Yours alone, if you want.** Encrypt with a key only you hold, made in your browser.

| App       | What it is                                                              |
| --------- | ----------------------------------------------------------------------- |
| Photos    | Library and albums from a Takeout or any folder; tags, search by text, phone backup |
| Messages  | Archive of WhatsApp, Signal, Telegram and Threema chats. Not a messenger |
| Mail      | Archive of your mailboxes (IMAP, Gmail, mbox), searchable. Not a mail server |
| Files     | The server's folders as they are, or all files by date and label; Office files and PDFs shown and edited |
| Notes     | Markdown notes and checklists; Google Keep import                       |
| Calendar  | Events and tasks (`.ics`), month, week and day; CalDAV                  |
| Contacts  | Address book (`.vcf`); CardDAV                                          |

Allod is early; the name may change. What comes next: [PLAN.md](PLAN.md). What changed:
[CHANGELOG.md](CHANGELOG.md).

## Run it

One image, `ghcr.io/andiwand/allod` (amd64, arm64), with [`compose.yaml`](compose.yaml):

```sh
mkdir -p data config import && sudo chown 1000:1000 data config   # runs as uid 1000
docker compose up -d                       # the web app on http://<server>:8080
docker compose logs allod | grep code      # the setup code for the first admin
```

- `data/` holds your data as plain files (`data/users/<name>/…`); `config/` holds accounts,
  sessions and jobs. Back up both; hand on only `data/`. Backups must keep hard links (albums):
  rsync `-H`, restic, Borg and Time Machine do.
- Set `TZ` before the first import (times in exports that carry no zone).
- **HTTPS:** put it behind a reverse proxy (Caddy: `example.org { reverse_proxy localhost:8080 }`)
  and set `ALLOD_TRUST_PROXY: "1"`. Allow large bodies (uploads come in 8 MB pieces, up to four
  at once). Over a VPN, serve Allod over HTTP/1.1, not HTTP/2: then each piece gets a connection
  of its own, where over HTTP/2 they share one and one connection is often slow. With nginx and
  `proxy_request_buffering off`, also raise `client_body_buffer_size` (e.g. `1m`): the 16k default
  holds an upload to 16k per round trip.
- **Share links from the internet, without the app there:** `ALLOD_PUBLIC_PORT: "8081"` opens a
  second port that answers share links and nothing else (no sign-in, no app, no WebDAV). Put only
  that port behind your HTTPS proxy on the internet (`share.example.org { reverse_proxy
  localhost:8081 }`), set `ALLOD_PUBLIC_URL: https://share.example.org` so new links are given
  with that address, and `ALLOD_TRUST_PROXY: "1"`. Links open on both ports alike, so you can
  change which one is outside later. See [spec/sharing.md](spec/sharing.md).
- **Existing folders:** mount them, then Admin → Libraries → Add folder. Allod looks at what is
  in there and offers the apps that can show it: Files, Photos (the folder read in place, nothing
  moved), and Notes, Mail, Calendar and others when it finds their folders.
  Nothing in them is renamed or moved.
- **File ownership** of mounted folders: run as one user (`PUID`/`PGID`), as root (new files take
  the folder's owner), or with a shared group (`group_add`, `UMASK: "002"`).

Without Docker: Node 24+, `corepack enable && pnpm install && pnpm build`, then
`pnpm allod serve --data ~/allod/data`. Video previews need `ffmpeg`, HEIC needs `heif-convert`.

## Bring your data in

Drop anything on the web app's **Import** page (a Takeout, Drive included, chat exports and backups, mbox files,
photos and folders), or give it download links that the server fetches itself; it works out what
it is. The same imports run from the command line:

```sh
pnpm allod photos import google-takeout ~/Downloads/takeout-*.zip --library ~/Photos
pnpm allod photos import files <photos, folders or zips>... --library ~/Photos
pnpm allod photos scan --library ~/allod-photos --folder ~/Pictures     # read a folder in place
pnpm allod messages import whatsapp "WhatsApp Chat - Anna.zip" --library ~/Messages --me "Me"
pnpm allod messages import whatsapp-backup ~/WhatsApp --key "…64 digits…" --library ~/Messages
pnpm allod messages import telegram|signal|signal-backup|threema … --library ~/Messages
pnpm allod mail import mbox ~/Downloads/takeout-*.zip --library ~/Mail --account you@gmail.com
```

- **Photos:** every photo once, named by its capture time, details in XMP sidecars; photos
  without a trustworthy date wait in `undated/`; chat media in a photo import goes to
  `received/`; albums are folders of hard links. Imports are safe to run again. The pictures of
  your chats in Messages show in Photos too, tagged by app (WhatsApp, …) and kept out of the
  timeline until you open their tag and choose "Show in the timeline".
- **WhatsApp:** exports hold at most 10,000 messages with media; a phone backup has everything
  (Android: the encrypted backup and its 64-digit key; iPhone: an unencrypted Finder backup).
  Export and backup merge without doubles.
- **Signal:** on the phone, Settings → Chats → Chat backups makes a `SignalBackups` folder; zip
  it and import it with your recovery key (64 letters and digits). Signal Desktop's own folder
  works too.
- **Calendars and contacts** from iCloud, Fastmail, Nextcloud or any CalDAV/CardDAV server:
  Calendar or Contacts → Accounts, with an app password; kept in step.
- **Mail over IMAP:** Mail → Add an account, with an app password. Everything is copied, then new
  mail every 15 minutes. The password is kept on the server, encrypted with its key.

Formats: [spec/photos.md](spec/photos.md), [messages](spec/messages.md), [mail](spec/mail.md).

## On your phone

Make an app password under your name → **Devices and apps**, then:

- **Calendar and contacts:** iPhone: Settings → Calendar / Contacts → Accounts → Other →
  CalDAV / CardDAV; Android: DAVx⁵; Thunderbird: a calendar "On the network". The server's
  address is enough (`/.well-known/caldav`); else `https://<server>/dav/`.
- **Photo backup:** PhotoSync, FolderSync or any WebDAV app, to `https://<server>/dav/`, folder
  **Photos upload**. Nothing is added twice.
- **Photos and chat backups with a computer (Android):** the Phone backup app (macOS, Windows,
  Linux; from [Releases](https://github.com/andiwand/allod/releases), the `desktop-v…` ones)
  guides you through getting photos, WhatsApp's and Signal's backups off the phone over USB,
  into a folder Allod reads or imports. Nothing is installed on the phone.
- **The web app** installs like an app (Chrome's install button, iPhone: Share → Add to Home
  Screen).

## Encryption

Under your name → **Encryption**: a key made in your browser, 24 recovery words, a passphrase.
The server keeps only your public key and the locked key. **Lose both the passphrase and the
words, and the data is gone.**

- Encrypt a folder in Files, a Photos library or album, or a whole Mail or Messages archive.
  What arrives later is encrypted as it comes.
- Decrypt in the browser, or on the server (it holds your key in memory, 30 minutes). Mail and
  Messages are read on the server only.
- Hidden from the server's admin, its disks and backups: contents and names. Not hidden: how
  many, sizes, dates. The web app's code comes from the server, so an admin could serve code
  that takes your key.
- Encrypted files are standard [age](https://age-encryption.org) files; `allod seal open` makes
  a plain copy. Details: [spec/encryption.md](spec/encryption.md).

## Sharing

- **With people on the server:** files and folders to view or edit; libraries with members.
- **By link:** a file, folder or album for anyone with the link, to view or (files and folders)
  edit, with an end date and a password if you like ([spec/sharing.md](spec/sharing.md)).
- **Together:** several people can write in the same document at once, also through a link.

## Development

`pnpm test`, `pnpm check`, `pnpm build`. Conventions: [AGENTS.md](AGENTS.md). Formats:
[spec/](spec/).

## Licence

[MIT](LICENSE).
