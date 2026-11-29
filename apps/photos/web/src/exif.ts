// A JPEG's capture time, read in the browser (photos encrypted on the device never reach the
// server's metadata reader). Only what is needed: DateTimeOriginal and its offset.

/** A JPEG's capture time from its EXIF (DateTimeOriginal, with its offset if there is one). */
export function exifTaken(bytes: Uint8Array): string | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return undefined;
  let at = 2;
  while (at + 4 < view.byteLength) {
    const marker = view.getUint16(at);
    const size = view.getUint16(at + 2);
    if (marker === 0xffe1 && new TextDecoder().decode(bytes.subarray(at + 4, at + 8)) === "Exif") {
      const tiff = at + 10;
      const little = view.getUint16(tiff) === 0x4949;
      const u16 = (o: number) => view.getUint16(o, little);
      const u32 = (o: number) => view.getUint32(o, little);
      const ascii = (o: number, n: number) =>
        new TextDecoder().decode(bytes.subarray(o, o + n)).replace(/\0.*$/, "");
      const entries = (ifd: number) => {
        const out = new Map<number, number>();
        const n = u16(tiff + ifd);
        for (let i = 0; i < n; i++) {
          const e = tiff + ifd + 2 + i * 12;
          out.set(u16(e), e);
        }
        return out;
      };
      try {
        const ifd0 = entries(u32(tiff + 4));
        const exifPointer = ifd0.get(0x8769);
        if (exifPointer === undefined) return undefined;
        const exif = entries(u32(exifPointer + 8));
        const textAt = (tag: number) => {
          const e = exif.get(tag);
          if (e === undefined) return undefined;
          const count = u32(e + 4);
          return ascii(count > 4 ? tiff + u32(e + 8) : e + 8, count);
        };
        const when = textAt(0x9003);
        const m = when && /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(when);
        if (!m || m[1] === "0000") return undefined;
        const offset = textAt(0x9011);
        const zone = offset && /^[+-]\d{2}:\d{2}$/.test(offset) ? offset : "";
        return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${zone}`;
      } catch {
        return undefined;
      }
    }
    if (marker === 0xffda) break;
    at += 2 + size;
  }
  return undefined;
}
