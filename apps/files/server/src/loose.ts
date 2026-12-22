// Loose files and folders: those in no folder of the user's. On disk they are in "Unsorted", by
// the month of their date, or (added by something else) in the place's own folder. See "Loose
// files" in spec/files.md. (The web app has the same rules in apps/files/web/src/loose.ts.)

export const LOOSE_FOLDER = "Unsorted";
const YEAR = /^\d{4}$/;
const MONTH = /^\d{4}-\d{2}$/;

/** How many of a path's leading parts are only where loose things are kept: 0 outside of it. */
function shelf(parts: readonly string[]): number {
  if (parts[0] !== LOOSE_FOLDER) return 0;
  if (!YEAR.test(parts[1] ?? "")) return 1;
  return MONTH.test(parts[2] ?? "") ? 3 : 2;
}

/** The loose thing `path` is, or is in; undefined if it is in a folder of the user's. */
export function looseItem(path: string, dir: boolean): string | undefined {
  const parts = path.split("/").filter(Boolean);
  const n = shelf(parts);
  if (n === 0) return parts.length === 1 && !dir ? parts[0] : undefined;
  if (n < parts.length) return parts.slice(0, n + 1).join("/");
  // A file with a name like a year's or a month's.
  return parts.length > 1 && !dir ? parts.join("/") : undefined;
}

/** True for "Unsorted" and the folders of years and months in it. */
export function isShelf(path: string): boolean {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 0 && shelf(parts) === parts.length;
}

/** Where a loose thing with this date is kept. A date that can't be is taken as now. */
export function shelfFor(date: Date, now = new Date()): string {
  const t = date.getTime();
  const good = t > Date.UTC(1980, 0) && t < now.getTime() + 366 * 86_400_000;
  const month = (good ? date : now).toISOString().slice(0, 7);
  return `${LOOSE_FOLDER}/${month.slice(0, 4)}/${month}`;
}
