// What the user dropped or chose: every file, with the folder it was in (dropped folders are
// walked), leaving out hidden files and macOS leftovers.

export interface Picked {
  file: File;
  /** Folders it was in, "/" between them ("" for a loose file). */
  folder: string;
}

const wanted = ({ file, folder }: Picked) =>
  !file.name.startsWith(".") &&
  !folder.split("/").some((f) => f.startsWith(".") || f === "__MACOSX");

/** The files of a drop. Call it right away: the drop's data goes away after the first await. */
export async function droppedFiles(dt: DataTransfer): Promise<Picked[]> {
  const top = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter((e) => !!e);
  if (top.length === 0) return [...dt.files].map((file) => ({ file, folder: "" })).filter(wanted);
  const out: Picked[] = [];
  async function walk(entry: FileSystemEntry, folder: string) {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) =>
        (entry as FileSystemFileEntry).file(res, rej),
      );
      out.push({ file, folder });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      const inside = folder ? `${folder}/${entry.name}` : entry.name;
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) =>
          reader.readEntries(res, rej),
        );
        if (batch.length === 0) break;
        for (const e of batch) await walk(e, inside);
      }
    }
  }
  for (const entry of top) await walk(entry, "");
  return out.filter(wanted);
}

/** The files of a file input (with `webkitdirectory`, a chosen folder's). */
export function pickedFiles(files: FileList): Picked[] {
  return [...files]
    .map((file) => ({
      file,
      folder: file.webkitRelativePath
        ? file.webkitRelativePath.split("/").slice(0, -1).join("/")
        : "",
    }))
    .filter(wanted);
}
