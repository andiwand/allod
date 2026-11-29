// The capture time read in the browser, for photos encrypted on the device.
import sharp from "sharp";
import { expect, it } from "vitest";
import { exifTaken } from "../../apps/photos/web/src/exif.ts";

it("reads a JPEG's capture time, with its offset", async () => {
  const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#123" } })
    .jpeg()
    .withExif({ IFD2: { DateTimeOriginal: "2021:07:04 12:30:05", OffsetTimeOriginal: "+02:00" } })
    .toBuffer();
  expect(exifTaken(new Uint8Array(jpeg))).toBe("2021-07-04T12:30:05+02:00");
  const plain = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#123" } })
    .jpeg()
    .toBuffer();
  expect(exifTaken(new Uint8Array(plain))).toBeUndefined();
  expect(exifTaken(new Uint8Array([1, 2, 3, 4, 5]))).toBeUndefined();
});
