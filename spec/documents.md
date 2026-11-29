# Documents

Office files and PDFs shown as pages, on top of Files: the file stays as it is, where it is.
Built on [OpenDocument.core](https://github.com/opendocument-app/OpenDocument.core) (its
WebAssembly build, `@opendocument/odr-core`). Planned parts are marked as such.

## What opens

OpenDocument (`.odt`, `.ods`, `.odp`, `.odg` and their templates and flat forms), Microsoft
Office (`.docx`, `.xlsx`, `.pptx` and the macro and template forms; `.doc`, `.xls`, `.ppt`),
`.rtf`, PDF, plain text, CSV, Markdown, and Apple's `.pages`, `.numbers` and `.key`. Images,
audio and video keep their own previews in Files.

## How

- **The server renders.** Opening a document in Files asks the server for its page
  (`GET /api/files/:id/doc?path=`): the renderer turns the file into one self-contained HTML
  page, with its own scripts for zoom, sheet tabs, slides and find. A phone downloads that page,
  not the 7 MB engine. One document is rendered at a time; files over 200 MB are offered as a
  download instead. A sheet is written up to 50,000 cells, and the page says what it left out.
- **In its own sandbox.** The page is shown in a frame with `sandbox="allow-scripts"` and no
  `allow-same-origin`, and the server sends it with the same sandbox in its
  Content-Security-Policy (scripts and styles only its own, images and fonts only inline, no
  network): whatever a document holds, it can't reach the app, the session or other files.
- **A bridge** (after the one in OpenDocument.web) is the only script of Allod's in the page.
  It talks to the viewer by `postMessage`: `ready` (and whether the page can be searched),
  `escape`, `find` (Ctrl+F), and the viewer's `search` (next, previous) into the renderer's own
  search, which reaches pages the browser's find doesn't (they are laid out lazily).
- **Locked files** (a password set in the office app) open with their password: the viewer asks,
  sends it once (`POST /api/files/:id/doc/unlock`), and gets a key for a few minutes, bound to
  the user and the file, which the page's address carries instead of the password. The
  password is kept only in the server's memory, only that long.

## Planned

- The text of documents for search, in Files and across apps.
- Editing and saving (the renderer edits ODF and OOXML; the page sends its changes over the
  bridge, the server applies and saves them).
- Attachments in Messages opened the same way (Mail's open so already:
  `GET /api/mail/:id/doc?m=&part=`, see [`mail.md`](mail.md)).
