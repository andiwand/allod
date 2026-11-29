// Downloads of several things as one zip. The server makes it when it can read what goes in
// (see server/src/zip.ts): the app asks for it and the browser fetches it by a short-lived
// address. Encrypted things decrypted in the browser are zipped here instead, in memory: a
// stored (uncompressed) zip, written by hand, so nothing more is needed.

import { post } from "./api.ts";

/** Starts a download from an address (the browser saves it; the page stays). */
export function download(url: string, name?: string): void {
  const a = document.createElement("a");
  a.href = url;
  if (name) a.download = name;
  a.rel = "noopener";
  document.body.append(a);
  a.click();
  a.remove();
}

/** Asks the server for a zip (POST `path` with `body`) and downloads it. */
export async function downloadZip(path: string, body: unknown): Promise<void> {
  const { url } = await post<{ url: string }>(path, body);
  download(url);
}

let table: Uint32Array | undefined;
function crc32(bytes: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of bytes) crc = (table[(crc ^ b) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosTime(d: Date): { time: number; date: number } {
  const year = Math.min(Math.max(d.getFullYear(), 1980), 2107);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export interface ZipFile {
  name: string;
  data: Uint8Array;
  modified?: Date;
}

/** A zip of files (stored, UTF-8 names); up to 4 GB and 65,535 files. */
export function zipBlob(files: readonly ZipFile[]): Blob {
  if (files.length > 0xffff) throw new Error("Too many files for one zip; choose fewer.");
  const enc = new TextEncoder();
  const parts: BlobPart[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const { time, date } = dosTime(f.modified ?? new Date());
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(4, 20, true);
    head.setUint16(6, 0x0800, true);
    head.setUint16(8, 0, true);
    head.setUint16(10, time, true);
    head.setUint16(12, date, true);
    head.setUint32(14, crc, true);
    head.setUint32(18, f.data.length, true);
    head.setUint32(22, f.data.length, true);
    head.setUint16(26, name.length, true);
    head.setUint16(28, 0, true);
    parts.push(head.buffer, name as Uint8Array<ArrayBuffer>, f.data as Uint8Array<ArrayBuffer>);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(4, 20, true);
    dir.setUint16(6, 20, true);
    dir.setUint16(8, 0x0800, true);
    dir.setUint16(10, 0, true);
    dir.setUint16(12, time, true);
    dir.setUint16(14, date, true);
    dir.setUint32(16, crc, true);
    dir.setUint32(20, f.data.length, true);
    dir.setUint32(24, f.data.length, true);
    dir.setUint16(28, name.length, true);
    dir.setUint32(42, offset, true);
    const entry = new Uint8Array(46 + name.length);
    entry.set(new Uint8Array(dir.buffer));
    entry.set(name, 46);
    central.push(entry);
    offset += 30 + name.length + f.data.length;
    if (offset > 0xffffffff) throw new Error("Too big for one zip here; choose fewer.");
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...(central as Uint8Array<ArrayBuffer>[]), end.buffer], {
    type: "application/zip",
  });
}

/** Unique names within a zip ("a.jpg", "a (2).jpg"). */
export function uniqueZipNames(): (name: string) => string {
  const used = new Set<string>();
  return (name) => {
    // Each folder of the path made safe: no ".." or absolute paths that would lead an unzip
    // program out of its folder (names can come from someone else's encrypted file).
    let candidate =
      name
        .split(/[\\/]+/)
        .map((p) => p.replace(/[:*?"<>|\0]/g, "_").replace(/^\.\.?$/, "_"))
        .filter(Boolean)
        .join("/") || "file";
    const dot = candidate.lastIndexOf(".");
    const stem = dot > candidate.lastIndexOf("/") + 1 ? candidate.slice(0, dot) : candidate;
    const ext = stem === candidate ? "" : candidate.slice(dot);
    for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${stem} (${n})${ext}`;
    used.add(candidate.toLowerCase());
    return candidate;
  };
}

/** Saves a zip made here under a name. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  download(url, name);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
