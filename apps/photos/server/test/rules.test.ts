import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  classifyOrigin,
  dateFromName,
  formatXmp,
  normalizedExtension,
  type PhotoRecord,
  parseConfig,
  parseXmp,
  renderTemplate,
  resolveCaptureTime,
  safeSegment,
  slug,
  TemplateError,
  validateTemplate,
} from "../src/index.ts";

const ZONE = "Europe/Vienna";
const NOW = DateTime.fromISO("2026-11-29T12:00:00Z");

describe("templates", () => {
  const taken = DateTime.fromISO("2024-05-01T14:30:12.120+02:00", { setZone: true });

  it("renders the default layout in the photo's local time", () => {
    expect(renderTemplate("{taken:%Y}/{taken:%Y-%m}/{taken:%Y-%m-%d_%H%M%S}", { taken })).toBe(
      "2024/2024-05/2024-05-01_143012",
    );
  });

  it("renders devices, hashes, fallbacks and milliseconds", () => {
    expect(
      renderTemplate("{taken:%H%M%S%f}_{device}_{hash:6}_{source|none}", {
        taken,
        device: "Apple iPhone 15 Pro",
        sha256: "abcdef0123",
      }),
    ).toBe("143012120_apple-iphone-15-pro_abcdef_none");
    expect(renderTemplate("{device}", {})).toBe("unknown");
  });

  it("makes every folder name safe", () => {
    expect(renderTemplate("{original}", { original: 'a:b*c?"d' })).toBe("a-b-c-d");
    expect(safeSegment("con")).toBe("_con");
    expect(safeSegment("trailing. ")).toBe("trailing");
    expect(safeSegment("a/b")).toBe("a_b");
  });

  it("rejects bad templates", () => {
    expect(() => validateTemplate("{nope}")).toThrow(TemplateError);
    expect(() => validateTemplate("{taken}")).toThrow(TemplateError);
    expect(() => validateTemplate("../{taken:%Y}")).toThrow(TemplateError);
    expect(() => validateTemplate("{taken:%Y")).toThrow(TemplateError);
  });

  it("normalises extensions and slugs", () => {
    expect(normalizedExtension("IMG.JPEG")).toBe("jpg");
    expect(normalizedExtension("clip.MOV")).toBe("mov");
    expect(normalizedExtension("noext")).toBe("");
    expect(slug("Ünïcödé Camera")).toBe("unicode-camera");
  });
});

describe("capture time", () => {
  const base = { originalName: "photo.jpg", defaultZone: ZONE, now: NOW };

  it("trusts EXIF with its offset most", () => {
    const r = resolveCaptureTime({
      ...base,
      file: {
        exif: { year: 2024, month: 5, day: 1, hour: 14, minute: 30, second: 12, zone: "UTC+2" },
      },
      sourceTime: { epochMs: 0, source: "takeout", confidence: "medium" },
    });
    expect(r.confidence).toBe("high");
    expect(r.source).toBe("exif");
    expect(r.taken?.toISO()).toBe("2024-05-01T14:30:12.000+02:00");
  });

  it("takes the time in the name over an EXIF date far from it", () => {
    // The Acer Liquid wrote 2002-12-08 12:00 into every photo; its names were right.
    const wrong = { exif: { year: 2002, month: 12, day: 8, hour: 12, minute: 0, second: 0 } };
    const r = resolveCaptureTime({ ...base, originalName: "IMG_20120625_131226.jpg", file: wrong });
    expect(r).toMatchObject({ source: "filename", confidence: "medium" });
    expect(r.taken?.toISO()).toBe("2012-06-25T13:12:26.000+02:00");
    // A day apart, as a time zone can make it: the EXIF date stays.
    const near = { exif: { year: 2012, month: 6, day: 26, hour: 2, minute: 0, second: 0 } };
    expect(
      resolveCaptureTime({ ...base, originalName: "IMG_20120625_131226.jpg", file: near }),
    ).toMatchObject({ source: "exif", confidence: "high" });
    // A name with only a day says too little to overrule it.
    expect(
      resolveCaptureTime({ ...base, originalName: "IMG-20120625-WA0003.jpg", file: wrong }),
    ).toMatchObject({ source: "exif" });
  });

  it("reads EXIF without an offset in the default zone", () => {
    const r = resolveCaptureTime({
      ...base,
      file: { exif: { year: 2024, month: 1, day: 10, hour: 9, minute: 0, second: 0 } },
    });
    expect(r.taken?.toISO()).toBe("2024-01-10T09:00:00.000+01:00");
  });

  it("converts QuickTime UTC times to local time", () => {
    const r = resolveCaptureTime({
      ...base,
      file: {
        quicktime: {
          year: 2024,
          month: 7,
          day: 1,
          hour: 10,
          minute: 0,
          second: 0,
          zone: "UTC",
          utcByConvention: true,
        },
      },
    });
    expect(r.source).toBe("quicktime");
    expect(r.taken?.toISO()).toBe("2024-07-01T12:00:00.000+02:00");
  });

  it("ignores broken camera clocks", () => {
    const r = resolveCaptureTime({
      ...base,
      file: { exif: { year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0 } },
      originalName: "IMG_20240501_143012.jpg",
    });
    expect(r.source).toBe("filename");
    expect(r.confidence).toBe("medium");
  });

  it("prefers a time in the name over Google's time", () => {
    const r = resolveCaptureTime({
      ...base,
      file: {},
      originalName: "Screenshot_20230102-030405.png",
      sourceTime: { epochMs: Date.UTC(2023, 5, 1), source: "takeout", confidence: "medium" },
    });
    expect(r.source).toBe("filename");
    expect(r.taken?.toFormat("yyyy-MM-dd HH:mm:ss")).toBe("2023-01-02 03:04:05");
  });

  it("uses Google's time when nothing better is there", () => {
    const r = resolveCaptureTime({
      ...base,
      file: {},
      sourceTime: { epochMs: Date.UTC(2023, 5, 1, 10), source: "takeout", confidence: "medium" },
    });
    expect(r).toMatchObject({ source: "takeout", confidence: "medium" });
  });

  it("gives a WhatsApp date without time low confidence", () => {
    const r = resolveCaptureTime({ ...base, file: {}, originalName: "IMG-20240501-WA0003.jpg" });
    expect(r).toMatchObject({ source: "filename", confidence: "low" });
    expect(r.taken?.toFormat("yyyy-MM-dd")).toBe("2024-05-01");
  });

  it("never takes an upload or copy time as the capture time", () => {
    const upload = resolveCaptureTime({
      ...base,
      file: { mtimeMs: Date.UTC(2025, 0, 1) },
      sourceTime: { epochMs: Date.UTC(2024, 0, 1), source: "upload", confidence: "none" },
    });
    expect(upload.confidence).toBe("none");
    expect(upload.taken).toBeUndefined();
    expect(upload.guessSource).toBe("upload");

    const mtime = resolveCaptureTime({ ...base, file: { mtimeMs: Date.UTC(2025, 0, 1) } });
    expect(mtime).toMatchObject({ confidence: "none", guessSource: "mtime" });
    expect(mtime.taken).toBeUndefined();
  });

  it("finds dates in the names phones and apps use", () => {
    const cases: [string, string | undefined, boolean?][] = [
      ["IMG_20240501_143012.jpg", "2024-05-01 14:30:12", true],
      ["PXL_20240501_143012345.jpg", "2024-05-01 14:30:12", true],
      ["20240501_143012.mp4", "2024-05-01 14:30:12", true],
      ["signal-2024-05-01-143012.jpg", "2024-05-01 14:30:12", true],
      ["2024-05-01 14.30.12.jpg", "2024-05-01 14:30:12", true],
      ["IMG-20240501-WA0003.jpg", "2024-05-01 12:00:00", false],
      // When it was sent, not taken: its time, but only a date's worth.
      ["WhatsApp Image 2025-02-07 at 20.14.55.jpeg", "2025-02-07 20:14:55", false],
      ["00003IMG_00003_BURST20181018191011.jpg", "2018-10-18 19:10:11", true],
      ["IMG_1234.jpg", undefined],
    ];
    for (const [name, expected, hasTime] of cases) {
      const found = dateFromName(name, ZONE);
      expect(found?.time.toFormat("yyyy-MM-dd HH:mm:ss"), name).toBe(expected);
      if (expected) expect(found?.hasTime, name).toBe(hasTime);
    }
  });
});

describe("origins", () => {
  it("tells own photos from received media", () => {
    expect(classifyOrigin({ originalName: "IMG-20240501-WA0003.jpg" })).toBe("messenger");
    expect(classifyOrigin({ originalName: "WhatsApp Image 2025-02-07 at 20.14.55.jpeg" })).toBe(
      "messenger",
    );
    expect(classifyOrigin({ originalName: "x.jpg", folders: ["WhatsApp Images"] })).toBe(
      "messenger",
    );
    expect(classifyOrigin({ originalName: "x.jpg", folders: ["Timeline"] })).toBe("unknown");
    expect(classifyOrigin({ originalName: "Screenshot_20240501.png" })).toBe("screenshot");
    expect(classifyOrigin({ originalName: "x.jpg", folders: ["Download"] })).toBe("download");
    expect(classifyOrigin({ originalName: "IMG_1.jpg", device: "Apple iPhone 15" })).toBe("camera");
    expect(classifyOrigin({ originalName: "IMG_1.jpg", folders: ["Camera"] })).toBe("camera");
    expect(classifyOrigin({ originalName: "meme.jpg" })).toBe("unknown");
  });
});

describe("sidecars", () => {
  const record: PhotoRecord = {
    sha256: "a".repeat(64),
    originalName: "IMG_1234 & <friends>.HEIC",
    taken: "2024-05-01T14:30:12.120+02:00",
    dateSource: "exif",
    dateConfidence: "high",
    origin: "camera",
    role: "original",
    pair: "2024-05-01_143012",
    device: "Apple iPhone 15 Pro",
    title: "Title",
    description: "At the lake",
    gps: { latitude: 48.208176, longitude: -16.373819, altitude: -12.5 },
    rating: 5,
    subjects: ["Anna", "Ben"],
    albums: ["Italy 2024", "Family/Christmas"],
    tags: ["phone"],
    phash: "8f0f0e1c3c7cf8f0",
    tagScores: { people: 0.81, landscape: 0.42 },
    tagsRejected: ["meme"],
    notSame: ["b".repeat(64)],
    archived: true,
    provenance: [
      { source: "google-takeout", id: "AF1Qip", at: "2026-11-29T12:00:00+01:00" },
      { source: "iphone", at: "2026-11-30T12:00:00+01:00" },
    ],
  };

  it("round-trips every field", () => {
    const parsed = parseXmp(formatXmp(record));
    expect(parsed.gps?.latitude).toBeCloseTo(record.gps?.latitude ?? 0, 6);
    expect(parsed.gps?.longitude).toBeCloseTo(record.gps?.longitude ?? 0, 6);
    expect(parsed.gps?.altitude).toBeCloseTo(-12.5, 2);
    expect({ ...parsed, gps: undefined }).toEqual({ ...record, gps: undefined });
  });

  it("drops characters XML can't hold", () => {
    const parsed = parseXmp(formatXmp({ ...record, description: "a\u0000b\u001fc\td" }));
    expect(parsed.description).toBe("abc\td");
  });

  it("reads properties written as attributes by other tools", () => {
    const xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
      <rdf:Description rdf:about="" xmlns:allod="https://allod.app/ns/photos/1.0/" allod:sha256="abc" allod:origin="messenger" allod:dateConfidence="low"/>
      <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:subject><rdf:Bag><rdf:li>Anna</rdf:li></rdf:Bag></dc:subject></rdf:Description>
    </rdf:RDF></x:xmpmeta>`;
    expect(parseXmp(xmp)).toMatchObject({
      sha256: "abc",
      origin: "messenger",
      dateConfidence: "low",
      subjects: ["Anna"],
    });
  });
});

describe("config", () => {
  it("reads layout and origin rules", () => {
    const config = parseConfig(`
[layout]
library = "{taken:%Y}/{taken:%Y-%m-%d_%H%M%S}"
default_timezone = "Europe/Vienna"

[origins]
messenger = "skip"

[[sources]]
id = "x"
`);
    expect(config.layout.library).toBe("{taken:%Y}/{taken:%Y-%m-%d_%H%M%S}");
    expect(config.origins.messenger).toBe("skip");
    expect(config.origins.download).toBe("received");
    expect(config.raw.sources).toEqual([{ id: "x" }]);
  });

  it("rejects mistakes with a clear message", () => {
    expect(() => parseConfig('[origins]\nmemes = "skip"')).toThrow(ConfigError);
    expect(() => parseConfig('[origins]\nmessenger = "trash"')).toThrow(ConfigError);
    expect(() => parseConfig('[layout]\ndefault_timezone = "Mars/Base"')).toThrow(ConfigError);
    expect(() => parseConfig('[layout]\nlibrary = "{nope}"')).toThrow(TemplateError);
  });

  it("reads the imports folder of a folder read in place as one plain path", () => {
    const imports = (value: string) =>
      parseConfig(`[in_place]\nfolder = "/p"\nimports = '${value}'`).inPlace?.imports;
    expect(imports("./Imports/")).toBe("Imports");
    expect(imports("\\\\Phone\\\\2024")).toBe("Phone/2024");
    expect(() => imports("Imports/../..")).toThrow(ConfigError);
    expect(() => imports("/./")).toThrow(ConfigError);
  });
});
