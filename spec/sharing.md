# Sharing

Draft, 2026-12-04. A file or folder of Files shared with people who have an account here, or by a
link for anyone who has it, to look at or to change; an album of Photos by a link, to look at.
(Whole libraries are shared with members; sharing encrypted things with them is in
[`encryption.md`](encryption.md).)

## Sharing something

- In Files, "Share" on a file or folder; in Photos, on an album. Whoever may change the library
  may share from it (someone who may only look can't let others in).
- **View or edit.** A folder shared to edit: what is in it can be added to, renamed, deleted and
  edited. A single file shared to edit: only documents that can be edited here, or a pdf to
  mark up (see [`documents.md`](documents.md)); it can't be renamed or deleted.
- **Not shared:** encrypted files and folders, and folders that encrypt what comes in (the server
  can't read them); in a shared folder or album, what is encrypted is left out.
- It ends when it runs out, is taken back, or when who shares it may no longer read it (removed
  from the library, disabled); it is only to look at when they may no longer change it. It goes
  along when the file or folder is renamed or moved within its place, in Files or over WebDAV.
- Under your name → Shared: everything you share, with whom, until when; "Take back" ends it.

## With people here

They find it in Files under "Shared with me". They can't share it on. What they delete goes to the
bin of the place it is in, where its owner sees who deleted it; they can undo it themselves. What
they add counts towards the owner's quota. Every signed-in user can see the names of the others,
to share with them.

## By link

A link can end after a day, a week, a month or a year, and can ask for a password (at least 4
characters). It is shown once; the server keeps only a hash of its token.

## The link

`https://<server>/s/<token>`: 24 random bytes, base64url. It opens a page of its own, without
the app or an account:

- a file: a preview (pictures and videos; documents open as pages) and Download;
- a folder: its files and folders, one level at a time, previews of pictures, Download per file,
  and "Download all" (a zip of everything in it);
- an album: its photos as a grid, each shown large or played, and "Download all".

With a link to edit, the page also adds, renames and deletes, and documents can be written in, with
whoever else is in them (a guest is an animal no one else in the document is at the time, as
"Anonymous Squirrel"). Nothing is overwritten: a taken name gets " (2)".
Without a quota of the owner's, only the disk limits what people add.

It shows only what is inside what was shared: paths are
checked to stay in the shared folder, hidden files (starting with `.`) aren't shown, an album
link opens only photos in that album.

## Password

The page asks for it before saying anything but the title and who shares it. Given once, it
sets a cookie for that link only (an HMAC of the link with a key of the server's), for a day.

## API

- `POST /api/shares` `{libraryId, path | album, role?, to?, days?, password?}` (`role`: `read` or
  `write`; `to`: a username) → `{share, url}` (no `url` with `to`; `url` is `/s/<token>`, or whole with `--public-url`);
  `GET /api/shares`;
  `PATCH /api/shares/:id` `{role}`; `DELETE /api/shares/:id`; `GET /api/people`.
- What is shared with a user is a place in `GET /api/files` (kind `shared`).
- No account: `GET /api/public/:token` (what it shows; `?path=` below a shared folder),
  `POST /api/public/:token/unlock` `{password}`, `GET /api/public/:token/file?path=`
  (`&download=1`), `GET /api/public/:token/thumb?path=&size=s|l`,
  `GET /api/public/:token/zip`, `GET /api/public/:token/doc?path=` (`&edit=1`).
- With a link to edit: `POST /api/public/:token/doc/save` `{path, annotations}` (a pdf's marks),
  `PUT /api/public/:token/file?path=` (the file as the body),
  `POST /api/public/:token/folder` `{path, name}`, `POST /api/public/:token/rename`
  `{path, name}`, `DELETE /api/public/:token/item?path=`.
- Files are sent as everywhere in Allod: a sandbox Content-Security-Policy, `nosniff`, only
  pictures, video and sound shown in the page; `X-Robots-Tag: noindex`.

## A port for the internet

To open links from outside without putting the app itself there, the server can listen on a
second port (`--public-port`, `ALLOD_PUBLIC_PORT`) that answers only:

- `/s/<token>` (the link's page) and the web app's own files (its code, styles, fonts, icons);
- `/api/public/…` (above) and `/api/live/<key>` (documents written in through a link; the key
  is given to whoever opened the document, 24 random bytes);
- `/healthz`.

Everything else is "not found": signing in, setting up, the app's pages, the rest of the API,
WebDAV, CalDAV and CardDAV. Nobody is signed in there, whatever cookie comes along: whoever writes
in a document is a guest. Everything it sends has `X-Robots-Tag: noindex`. It speaks plain
HTTP: HTTPS comes from a reverse proxy in front (with `--trust-proxy`, so that guessing a
password is slowed down per client, not per proxy).

`--public-url` (`ALLOD_PUBLIC_URL`, e.g. `https://share.example.org`) is the address that port is
reached at from outside; new links are given with it (`https://share.example.org/s/<token>`),
where they are otherwise given with the address the app is used at.

A link is only its token: the same `/s/<token>` opens on either port, and nothing of the port or
the address is kept with it. Which port is put on the internet, and under which address, can
change later; links given out keep working where their address still leads to this server.

## Open points

- Links that only let people add files (an upload link).
- Things shared with a user over WebDAV and in search.
- Links to a note, or a calendar.
