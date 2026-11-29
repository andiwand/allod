# Sharing by link

Draft, 2026-11-29. A link to a file or folder of Files, or an album of Photos, for anyone who
has it: to look at and download, never to change. (Sharing with people who have an account is a
library's members; sharing encrypted things with them is in [`encryption.md`](encryption.md).)

## Making a link

- In Files, "Share by link" on a file or folder; in Photos, on an album. Whoever may change
  the library may share from it (someone who may only look can't let others in).
- A link can end after a day, a week, a month or a year, and can ask for a password (at least
  4 characters). It is shown once; the server keeps only a hash of its token.
- Under your name → Shared links: each link, when it was made, when it ends, whether it has a
  password, how often it was downloaded; "Take back" ends it at once.
- **Not shared by link:** encrypted files and folders, and folders that encrypt what comes in
  (the server can't read them); in a shared folder or album, what is encrypted is left out.

## The link

`https://<server>/s/<token>`: 24 random bytes, base64url. It opens a page of its own, without
the app or an account:

- a file: a preview (pictures and videos) and Download;
- a folder: its files and folders, one level at a time, previews of pictures, Download per file,
  and "Download all" (a zip of everything in it);
- an album: its photos as a grid, each shown large or played, and "Download all".

A link ends when it runs out, is taken back, or when its owner may no longer read what it shows
(removed from the library, disabled). It shows only what is inside what was shared: paths are
checked to stay in the shared folder, hidden files (starting with `.`) aren't shown, an album
link opens only photos in that album.

## Password

The page asks for it before saying anything but the title and who shares it. Given once, it
sets a cookie for that link only (an HMAC of the link with a key of the server's), for a day.

## API

- `POST /api/shares` `{libraryId, path | album, days?, password?}` → `{share, url}`;
  `GET /api/shares`; `DELETE /api/shares/:id`.
- No account: `GET /api/public/:token` (what it shows; `?path=` below a shared folder),
  `POST /api/public/:token/unlock` `{password}`, `GET /api/public/:token/file?path=`
  (`&download=1`), `GET /api/public/:token/thumb?path=&size=s|l`,
  `GET /api/public/:token/zip`.
- Files are sent as everywhere in Allod: a sandbox Content-Security-Policy, `nosniff`, only
  pictures, video and sound shown in the page; `X-Robots-Tag: noindex`.

## Open points

- Links that let people add files (an upload link).
- Links to a note, or a calendar.
