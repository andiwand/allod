# Files

Files shows folders on the server as they are: to browse, add to, rename, move and delete in.
There is no format of its own: a folder is the truth, and Files is a window onto it. Planned
parts are marked as such.

## Places

A user sees these places:

- **My files:** their own folder, `users/<name>/files/` below the data folder. Every account has
  one; accounts from before Files get theirs when the server starts. It counts towards the
  user's quota, also what others with access add to it.
- **Folders an admin gives them:** a Files library is a folder anywhere on the server (Admin →
  Libraries → Library or folder → Files), shared with the people the admin adds, who can look
  ("can view") or change ("can add and delete"). It doesn't count towards anyone's quota.
- **Their Photos libraries:** a library read in place (see "A folder read in place" in
  `spec/photos.md`) shows its folder, to change if the user may write to the library; Photos
  reads it again after every change. A library Allod lays out itself shows its folder to look
  at only (changes there go through Photos), without sidecars and Allod's own files.

## What Files does

- **List** a folder: folders first, then files, by name (numbers in order: 2 before 10).
  Hidden files (starting with `.`) are not shown.
- **Add:** files and whole folders dropped on the page (or chosen) are uploaded in pieces, like
  imports, then put into the folder under their own names, with the folders they were dropped
  with. A taken name gets " (2)", " (3)", …; nothing is overwritten.
- **New folder, rename, move** (within a place: "Move to…", or drag onto a folder or a
  breadcrumb); a taken name is refused.
- **Delete** a file, or a folder with everything in it: for good; there is no bin (planned).
- **Download**, and **preview** photos and videos (thumbnails for HEIC and RAW too, cached in
  `<data>/.cache/files`, never in the folder).

## Safety

Every path is relative to its place and checked after resolving links: a symbolic link that leads
out of the place can't be opened or written through. Hidden files and folders (names starting
with `.`) are not only left out of listings but can't be reached at all, and new names can't
start with a dot. Files are served as downloads or in a
sandbox, never as pages of the app. Run as root, what Allod creates in a place gets the owner
and group of the place's folder.

## Open points

- A bin for deleted files (a hidden folder per place, emptied after 30 days)?
- Sharing a link to a file or folder with someone without an account.
- Search across places, with the text of documents (see Documents in PLAN.md).
