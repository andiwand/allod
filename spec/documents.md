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
  download instead. A sheet is written up to 50,000 cells, and the viewer says when a sheet is
  shown only in part.
- **As OpenDocument.web's viewer makes it:** a text document is cut into pages as it is scrolled
  (`textDocumentPagination`), only what is near the view is laid out (`lazyLayout`), a workbook
  shows one sheet at a time under tabs (`pageLayout: single`), and a pdf keeps the permissions
  it states.
- **In its own sandbox.** The page is shown in a frame with `sandbox="allow-scripts"` and no
  `allow-same-origin`, and the server sends it with the same sandbox in its
  Content-Security-Policy (scripts and styles only its own, images and fonts only inline, no
  network): whatever a document holds, it can't reach the app, the session or other files.
- **A bridge** (after the one in OpenDocument.web) is the only script of Allod's in the page.
  It talks to the viewer by `postMessage`: `ready` (what the page can do: search, sheets, styles,
  slides, zoom, marks), `escape`, `find` (Ctrl+F), and the viewer's commands: `search` into the
  renderer's own search (which reaches pages the browser's find doesn't, as they are laid out
  lazily), `zoom`, `set-page` (a sheet's tab), `follow` (keep someone's place in view), and the
  editing tools below.
- **The page's callbacks** (`odr.on*`) go to `allodHost.post`, put in the page's head
  (`hostMessageHandler`), which posts them to the viewer as they are: the selection's style, what
  can be undone, the sheet shown, the zoom, search hits ("3 of 12"), refused edits (said in plain
  words), formula cells the page couldn't work out, and marks on a pdf.
- **Locked files** (a password set in the office app) open with their password: the viewer asks,
  sends it once (`POST /api/files/:id/doc/unlock`), and gets a key for a few minutes, bound to
  the user and the file, which the page's address carries instead of the password. The
  password is kept only in the server's memory, only that long.

## Planned

- Attachments in Messages opened the same way (Mail's open so already:
  `GET /api/mail/:id/doc?m=&part=`, see [`mail.md`](mail.md)).

## Editing

- A document that OpenDocument.core can edit and save (ODF, docx, xlsx, pptx, csv, txt) shows an
  Edit button where the user may change the file. The page is made again for editing (the
  `edit=1` address), and the bridge turns editing on (`odr.editing.enable()`).
- A locked document isn't edited: saving would leave its password off.
- **Tools** under the header, as OpenDocument.web has them: undo and redo; bold, italic,
  underline, strikethrough, size, colour, highlight (a cell's fill in a sheet) and alignment
  (`odr.editing.format`, `toggle`); a sheet's rows and columns (insert above or below, left or
  right, delete) and its sheets (new, move, delete, by the tabs); a presentation's slides (new
  from a layout, a text box, move, delete). Each is one step in the page, sent to the others like
  any edit.

### Marking up a pdf

- A pdf that can take marks (`isAnnotatable`) shows Mark up where the user may change the file:
  highlight, underline, strike out, squiggly underline and drawing, each in a colour of one's
  own (`odr.annotation`). A tool marks the selection once, or stays armed for every selection.
- Save hands the marks (`odr.annotation.getAnnotations()`) to
  `POST /api/files/:id/doc/save {path, annotations}`, which writes them into the pdf
  (`doc.annotate`); through a link that allows changes, `POST /api/public/:token/doc/save`.
  Marks aren't shared live; leaving with marks not saved is said once.

### Writing together

Every plain document is edited live, alone or with others, also through a link that allows it
(see [`sharing.md`](sharing.md)).

- The server keeps the document open while someone writes in it. OpenDocument.core orders the
  edits, merges those made at the same time, and refuses one that can't be kept beside another
  (the page takes it back and says so).
- The page (`odr.editing.connect`) hands each edit, and where its reader is, to the app around it
  by `postMessage`; it has no network of its own. The app sends them with `POST /api/live/<key>`
  and hears what happens on `GET /api/live/<key>?from=<revision>` (server-sent events: `ack`,
  `refuse`, `transaction`, `presence`, `people`, `saving`, `saved`, `unsaved`, `reload`,
  `denied`). After a dropped connection it goes on from the last revision it heard of.
- The key is random, one per opened page, and only in that page. Whether its holder may still
  change the file is asked at each message and every 15 seconds.
- **The file stays the truth:** it is written two seconds after an edit, when someone leaves and
  when the server stops. A crash loses at most those seconds. If something else changed or moved
  the file meanwhile, what was edited is written next to it as "name (edited)", and everyone gets
  the document as it is on disk.

### Alone: encrypted documents

- An encrypted document is changed while the server holds the session's key, in memory. On Save
  the bridge hands the app what changed (`odr.editing.getOperations()`, `{"version":3,"ops":[…]}`);
  `POST /api/files/:id/doc/save {path, operations}` applies it (`doc.edit`), and writes the file
  encrypted again for the place's recipients, its names line updated.

## Text for search

- The text of a document comes from OpenDocument.core's text export (`doc.text()`, control
  characters left out), up to 200,000 characters; for a type it writes none, from the page the
  renderer makes (every view: sheets, slides), scripts, styles and the head left out.
