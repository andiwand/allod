// Encryption in Files, in the browser: names of encrypted items opened with the place's entry
// keys, files encrypted while they upload (only the encrypted bytes and a sealed name reach the
// server), and encrypted files opened here: through the service worker (videos seek, big files
// stream), or decrypted in the page when there is none. See spec/encryption.md.

import {
  decryptBytes,
  type NameDetails,
  type NameLine,
  newEntryKey,
  newId,
  openEntryKey,
  openName,
  SealingFile,
  sealedStreamUrl,
  sealName,
} from "@allod/seal";
import { decryptsOnServer, get, post, sealIdentity, type UploadSource } from "@allod/web-ui";

const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};

/** A plain name's media type, for what a browser can show. */
export function typeOf(name: string): string {
  const ext = name.toLowerCase().split(".").at(-1) ?? "";
  const types: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    heic: "image/heic",
    heif: "image/heif",
    mp4: "video/mp4",
    m4v: "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    ogg: "audio/ogg",
    wav: "audio/wav",
    pdf: "application/pdf",
    txt: "text/plain",
  };
  return types[ext] ?? "";
}

/** One place's encryption, for as long as the page shows it. */
export class PlaceCrypt {
  readonly place: number;
  /** Opened entry keys, by id (in memory only). */
  private readonly keys = new Map<string, Promise<Uint8Array>>();
  /** The key this page seals names with: made once, stored on the server as an age file. */
  private writer: Promise<{ k: string; key: Uint8Array }> | undefined;
  private recipients: Promise<string[]> | undefined;

  constructor(place: number) {
    this.place = place;
  }

  /** Forgets every key (on lock). */
  forget(): void {
    this.keys.clear();
    this.writer = undefined;
  }

  private async entryKey(identity: string, k: string): Promise<Uint8Array> {
    let key = this.keys.get(k);
    if (!key) {
      key = (async () => {
        const res = await fetch(`/api/files/${this.place}/key/${k}`, {
          credentials: "same-origin",
        });
        if (!res.ok) throw new Error("A key of this folder is missing.");
        return openEntryKey(identity, new Uint8Array(await res.arrayBuffer()));
      })();
      this.keys.set(k, key);
      key.catch(() => this.keys.delete(k));
    }
    return key;
  }

  /** The names lines opened; null for one that doesn't open (damaged, another key). */
  async open(lines: readonly NameLine[]): Promise<Map<string, NameDetails | null> | undefined> {
    const identity = await sealIdentity();
    if (!identity) return undefined;
    const out = new Map<string, NameDetails | null>();
    for (const line of lines) {
      try {
        out.set(line.n, openName(await this.entryKey(identity, line.k), line));
      } catch {
        out.set(line.n, null);
      }
    }
    return out;
  }

  /** Who to encrypt for here (the server makes the list if there is none yet). */
  async encryptFor(): Promise<string[]> {
    this.recipients ??= post<{ recipients: string[] }>(`/api/files/${this.place}/recipients`).then(
      (r) => r.recipients,
    );
    this.recipients.catch(() => (this.recipients = undefined));
    return this.recipients;
  }

  private async sealer(): Promise<{ k: string; key: Uint8Array }> {
    this.writer ??= (async () => {
      const entry = await newEntryKey(await this.encryptFor());
      await post(`/api/files/${this.place}/key`, { k: entry.k, file: b64(entry.file) });
      // Its own key is known without opening the file again.
      this.keys.set(entry.k, Promise.resolve(entry.key));
      return { k: entry.k, key: entry.key };
    })();
    this.writer.catch(() => (this.writer = undefined));
    return this.writer;
  }

  /** A names line for an encrypted item (new, or renamed). */
  async seal(id: string, details: NameDetails, dir = false): Promise<NameLine> {
    return sealName(await this.sealer(), id, details, dir);
  }

  /**
   * A file to upload encrypted: its id, its names line, and what to send (made piece by piece
   * from the plain file while it uploads, named `<id>.age`).
   */
  async encryptFile(
    file: File,
    labels: string[] = [],
    /** Its id, if it has one already. */
    id = newId(),
  ): Promise<{ id: string; line: NameLine; source: UploadSource }> {
    const sealing = await SealingFile.start(
      await this.encryptFor(),
      file.size,
      async (a, b) => new Uint8Array(await file.slice(a, b).arrayBuffer()),
    );
    const line = await this.seal(id, {
      name: file.name,
      type: file.type || typeOf(file.name),
      size: file.size,
      modified: new Date(file.lastModified || Date.now()).toISOString(),
      ...(labels.length ? { labels } : {}),
    });
    return {
      id,
      line,
      source: {
        name: `${id}.age`,
        size: sealing.size,
        lastModified: file.lastModified,
        slice: (start, end) => sealing.slice(start, end),
      },
    };
  }

  /** The address of an encrypted file as plain: the service worker's, or a decrypted copy. */
  async url(path: string, details: NameDetails, download = false): Promise<string> {
    const src = `/api/files/${this.place}/file?path=${encodeURIComponent(path)}`;
    // Decrypting on the server (chosen when unlocking): it streams the plain file.
    if (decryptsOnServer()) return `${src}&decrypt=1${download ? "&download=1" : ""}`;
    const type = details.type || typeOf(details.name) || "application/octet-stream";
    if (navigator.serviceWorker?.controller)
      return sealedStreamUrl(src, details.name, type, { download });
    return URL.createObjectURL(new Blob([await this.bytes(path)], { type }));
  }

  /** The plain bytes of an encrypted file (decrypted in the page). */
  async bytes(path: string): Promise<Uint8Array<ArrayBuffer>> {
    const identity = await sealIdentity();
    if (!identity) throw new Error("Unlock first.");
    const res = await fetch(`/api/files/${this.place}/file?path=${encodeURIComponent(path)}`, {
      credentials: "same-origin",
    });
    if (!res.ok) throw new Error("The encrypted file can't be read.");
    return (await decryptBytes(
      identity,
      new Uint8Array(await res.arrayBuffer()),
    )) as Uint8Array<ArrayBuffer>;
  }
}

/** Lists a folder (for encrypting or decrypting a whole tree). */
export async function listFolder(
  place: number,
  path: string,
): Promise<
  {
    name: string;
    path: string;
    dir: boolean;
    size: number;
    modified: string;
    encrypted?: NameLine;
    labels?: string[];
    hidden?: true;
    id?: string;
    /** The folder only shows it too: `path` is where it really is. */
    extra?: boolean;
  }[]
> {
  return (
    await get<{
      entries: {
        name: string;
        path: string;
        dir: boolean;
        size: number;
        modified: string;
        encrypted?: NameLine;
        labels?: string[];
        hidden?: true;
      }[];
    }>(`/api/files/${place}/list?path=${encodeURIComponent(path)}`)
  ).entries;
}
