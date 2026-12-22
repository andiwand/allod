// Loose files and folders, in no folder of the user's: where the server keeps them (see
// apps/files/server/src/loose.ts, and "Loose files" in spec/files.md).

export const LOOSE_FOLDER = "Unsorted";

/** How many of a path's leading parts are only where loose things are kept: 0 outside of it. */
export function shelfLength(path: string): number {
  const parts = path.split("/").filter(Boolean);
  if (parts[0] !== LOOSE_FOLDER) return 0;
  if (!/^\d{4}$/.test(parts[1] ?? "")) return 1;
  return /^\d{4}-\d{2}$/.test(parts[2] ?? "") ? 3 : 2;
}

/** True for a path that is only where loose things are kept. */
export const isShelf = (path: string) =>
  !!path && shelfLength(path) === path.split("/").filter(Boolean).length;

/** The folders of a path the user knows of: without where loose things are kept. */
export const ownFolders = (path: string) =>
  path.split("/").filter(Boolean).slice(0, -1).slice(shelfLength(path));

/** A file or folder in no folder. */
export const isLoose = (e: { path: string; dir: boolean }) =>
  shelfLength(e.path) ? ownFolders(e.path).length === 0 : !e.dir && !e.path.includes("/");
