// Folders as albums: for plain files and for folders read in place. A folder is an album unless
// it is the kind every camera, phone or computer makes (DCIM, 100APPLE, 2024-05, Downloads, …).

/** Folders every camera, phone or computer makes: not albums. */
const GENERIC =
  /^(dcim|camera|camera roll|kamera|\d{3}[a-z_]{5}|[\d\W_]+|pictures|photos|images|bilder|fotos|img|imgs|media|exports?|exported|new folder|neuer ordner|untitled folder|unbenannter ordner|downloads?|desktop|schreibtisch|backups?|uploads?|google photos|icloud photos|photos library|takeout|screenshots|bildschirmfotos|whatsapp.*|telegram.*|signal.*|threema.*|instagram|snapchat|facebook|messenger)$/i;

/** Hidden files, macOS resource forks, thumbnail caches of NAS boxes. */
export const JUNK = /(^|\/)(\.|__MACOSX\/|@eaDir\/|#recycle\/|\$RECYCLE\.BIN\/|\.thumbnails\/)/i;

export function isGenericFolder(name: string): boolean {
  return GENERIC.test(name.trim());
}

/**
 * The album of a file in `folder` ("/" between parts): the path up to its nearest folder that
 * isn't a generic one ("Trips/Italy/DCIM" → "Trips/Italy"). Undefined when there is none.
 */
export function folderAlbum(folder: string): string | undefined {
  const parts = folder.split("/").filter((p) => p.trim());
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!isGenericFolder(parts[i] as string)) return parts.slice(0, i + 1).join("/");
  }
  return undefined;
}
