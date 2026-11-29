# Notes

Notes are Markdown files in a folder: what Allod knows about each in front matter, notebooks as
folders, attachments next to the note. Any Markdown editor (Obsidian, iA Writer, a text editor)
reads and writes them; Allod reads their changes. Planned parts are marked as such.

## On disk

```
notes/                         users/<name>/notes, or a library an admin makes
  Groceries.md                 a note: the file name is its title
  Groceries.assets/            its attachments (pictures, recordings, files)
    receipt.jpg
  Home/                        a notebook
    Plumber.md
  .allod-bin/                  deleted notes, 30 days (as in Files)
```

```markdown
---
id: 2f1c6f0a-…               stays when the note is renamed or moved
created: 2024-05-01T10:00:00.000Z
updated: 2024-05-02T08:30:00.000Z
pinned: true
archived: true
color: yellow                 red, orange, yellow, green, teal, blue, purple, pink, brown, gray
labels: [home, "to do"]
---
- [ ] milk
- [x] eggs
```

- A note without front matter is a note too (its file's times stand in); `tags:` is read as
  labels, block lists too. Front matter Allod doesn't know is kept as it is.
- A checklist item is a Markdown task (`- [ ] `, `- [x] `).
- Renaming a note renames its file (and its attachments folder); a taken name gets " (2)".
- Hidden files and folders (`.obsidian/`, `.trash/`) are left alone.

## Changing

- One writer at a time: a change carries the etag of what was read (size, time, its
  attachments' time); if the file changed since (another device, another app), nothing is
  written and the app says so (409), to open it again.
- Writes go to a temporary file first, then into place.
- Deleting puts the note and its attachments into the library's bin, with Undo.

## Web

- Cards of notes and checklists, pinned ones first; notebooks, labels and the archive narrow
  them; find in notes; checklist items ticked on the card.
- The editor saves as you type; pin, colour, labels, notebook, attachments, archive, delete.
- Notes are found by the search across apps.

## Google Keep

- From Google Takeout's `Keep/` (the folder, or the Takeout `.zip` or `.tgz`): each note's JSON
  becomes a note: its text, its list as a checklist, its links at the end, its pictures and
  recordings as attachments, its colour, labels, pinned and archived, its times. Notes in Keep's
  bin are left out. `keep:` in the front matter names where it came from, so an import again
  adds only what is new.

## Planned

- Several people writing at once (CRDT).
- A rich editor next to the Markdown one.
