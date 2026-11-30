// XMP sidecars: standard properties where they exist, the allod: namespace for the rest.
// See "Sidecars" in spec/photos.md.

import { XMLParser } from "fast-xml-parser";
import type {
  DateConfidence,
  DateSource,
  Gps,
  Origin,
  PhotoRecord,
  Provenance,
  Role,
} from "./types.ts";

export const ALLOD_NS = "https://allod.app/ns/photos/1.0/";

const NAMESPACES: Record<string, string> = {
  exif: "http://ns.adobe.com/exif/1.0/",
  photoshop: "http://ns.adobe.com/photoshop/1.0/",
  dc: "http://purl.org/dc/elements/1.1/",
  xmp: "http://ns.adobe.com/xap/1.0/",
  allod: ALLOD_NS,
};

// Control characters are not allowed in XML 1.0, not even as entities.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what we remove
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

function escapeXml(text: string): string {
  return text
    .replace(NOT_XML, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** XMP GPS coordinate: "48,12.345678N". */
export function formatGpsCoordinate(value: number, positive: string, negative: string): string {
  const ref = value < 0 ? negative : positive;
  const abs = Math.abs(value);
  const degrees = Math.floor(abs);
  const minutes = (abs - degrees) * 60;
  return `${degrees},${minutes.toFixed(6)}${ref}`;
}

export function parseGpsCoordinate(text: string): number | undefined {
  const match = /^(\d+),(\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?))?([NSEW])$/i.exec(text.trim());
  if (!match) return undefined;
  const [, d, m, s, ref] = match;
  const value = Number(d) + Number(m) / 60 + (s ? Number(s) / 3600 : 0);
  return ref && /[SW]/i.test(ref) ? -value : value;
}

export function formatXmp(record: PhotoRecord): string {
  const lines: string[] = [];
  const simple = (name: string, value: string | number | boolean | undefined) => {
    if (value === undefined || value === "") return;
    lines.push(`   <${name}>${escapeXml(String(value))}</${name}>`);
  };
  const alt = (name: string, value: string | undefined) => {
    if (!value) return;
    lines.push(
      `   <${name}><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(value)}</rdf:li></rdf:Alt></${name}>`,
    );
  };
  const bag = (name: string, values: string[]) => {
    if (values.length === 0) return;
    lines.push(`   <${name}><rdf:Bag>`);
    for (const v of values) lines.push(`    <rdf:li>${escapeXml(v)}</rdf:li>`);
    lines.push(`   </rdf:Bag></${name}>`);
  };

  simple("exif:DateTimeOriginal", record.taken);
  simple("photoshop:DateCreated", record.taken);
  if (record.gps) {
    simple("exif:GPSLatitude", formatGpsCoordinate(record.gps.latitude, "N", "S"));
    simple("exif:GPSLongitude", formatGpsCoordinate(record.gps.longitude, "E", "W"));
    if (record.gps.altitude !== undefined) {
      simple("exif:GPSAltitude", `${Math.round(Math.abs(record.gps.altitude) * 100)}/100`);
      simple("exif:GPSAltitudeRef", record.gps.altitude < 0 ? 1 : 0);
    }
  }
  simple("xmp:Rating", record.rating);
  if (record.rotation) simple("allod:rotation", record.rotation);
  simple("exif:PixelXDimension", record.width);
  simple("exif:PixelYDimension", record.height);
  alt("dc:title", record.title);
  alt("dc:description", record.description);
  bag("dc:subject", record.subjects);

  simple("allod:sha256", record.sha256);
  simple("allod:originalName", record.originalName);
  simple("allod:dateSource", record.dateSource);
  simple("allod:dateConfidence", record.dateConfidence);
  simple("allod:dateGuess", record.dateGuess);
  simple("allod:dateGuessSource", record.dateGuessSource);
  simple("allod:origin", record.origin);
  simple("allod:role", record.role);
  simple("allod:pair", record.pair);
  simple("allod:device", record.device);
  if (record.archived) simple("allod:archived", true);
  if (record.hidden) simple("allod:hidden", true);
  bag("allod:albums", record.albums);
  simple("allod:phash", record.phash);
  bag("allod:tags", record.tags);
  bag(
    "allod:tagScores",
    Object.entries(record.tagScores ?? {}).map(([tag, score]) => `${tag}=${score.toFixed(3)}`),
  );
  bag("allod:tagsRejected", record.tagsRejected ?? []);
  bag("allod:notSame", record.notSame ?? []);
  if (record.mono) simple("allod:mono", true);
  simple("allod:stack", record.stack);
  if (record.provenance.length > 0) {
    lines.push("   <allod:provenance><rdf:Seq>");
    for (const p of record.provenance) {
      const parts = [`<allod:source>${escapeXml(p.source)}</allod:source>`];
      if (p.id) parts.push(`<allod:id>${escapeXml(p.id)}</allod:id>`);
      parts.push(`<allod:at>${escapeXml(p.at)}</allod:at>`);
      lines.push(`    <rdf:li rdf:parseType="Resource">${parts.join("")}</rdf:li>`);
    }
    lines.push("   </rdf:Seq></allod:provenance>");
  }

  const xmlns = Object.entries(NAMESPACES)
    .map(([prefix, uri]) => `\n    xmlns:${prefix}="${uri}"`)
    .join("");
  return [
    '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>',
    '<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Allod">',
    ' <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    `  <rdf:Description rdf:about=""${xmlns}>`,
    ...lines,
    "  </rdf:Description>",
    " </rdf:RDF>",
    "</x:xmpmeta>",
    '<?xpacket end="w"?>',
    "",
  ].join("\n");
}

type Node = Record<string, unknown>;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) => name === "rdf:li" || name === "rdf:Description",
});

export class XmpError extends Error {}

/**
 * Reads a sidecar written by Allod, also after another tool (exiftool, digiKam, darktable)
 * rewrote it: properties may be elements or attributes, spread over several rdf:Description.
 */
export function parseXmp(text: string): PhotoRecord {
  const doc = parser.parse(text) as Node;
  const meta = (doc["x:xmpmeta"] ?? doc) as Node;
  const rdf = meta["rdf:RDF"] as Node | undefined;
  const descriptions = (rdf?.["rdf:Description"] as Node[] | undefined) ?? [];
  const props: Node = {};
  for (const d of descriptions) {
    for (const [key, value] of Object.entries(d)) {
      props[key.startsWith("@") ? key.slice(1) : key] = value;
    }
  }

  const str = (name: string): string | undefined => textOf(props[name]);
  const sha256 = str("allod:sha256");
  if (!sha256) throw new XmpError("no allod:sha256: not an Allod sidecar");

  const record: PhotoRecord = {
    sha256,
    originalName: str("allod:originalName") ?? "",
    dateConfidence: (str("allod:dateConfidence") as DateConfidence | undefined) ?? "none",
    origin: (str("allod:origin") as Origin | undefined) ?? "unknown",
    role: (str("allod:role") as Role | undefined) ?? "original",
    subjects: listOf(props["dc:subject"]),
    albums: listOf(props["allod:albums"]),
    tags: listOf(props["allod:tags"]),
    provenance: provenanceOf(props["allod:provenance"]),
  };
  const set = <K extends keyof PhotoRecord>(key: K, value: PhotoRecord[K] | undefined) => {
    if (value !== undefined) record[key] = value;
  };
  set("taken", str("exif:DateTimeOriginal") ?? str("photoshop:DateCreated"));
  set("dateSource", str("allod:dateSource") as DateSource | undefined);
  set("dateGuess", str("allod:dateGuess"));
  set("dateGuessSource", str("allod:dateGuessSource") as DateSource | undefined);
  set("pair", str("allod:pair"));
  set("device", str("allod:device"));
  set("phash", str("allod:phash"));
  const scores = listOf(props["allod:tagScores"]);
  if (scores.length) {
    record.tagScores = Object.fromEntries(
      scores.map((s) => s.split("=")).map(([tag, score]) => [tag as string, Number(score)]),
    );
  }
  const rejected = listOf(props["allod:tagsRejected"]);
  if (rejected.length) record.tagsRejected = rejected;
  const notSame = listOf(props["allod:notSame"]);
  if (notSame.length) record.notSame = notSame;
  set("title", altOf(props["dc:title"]));
  set("description", altOf(props["dc:description"]));
  const width = Number(str("exif:PixelXDimension"));
  const height = Number(str("exif:PixelYDimension"));
  if (width > 0 && height > 0) {
    record.width = width;
    record.height = height;
  }
  const rating = str("xmp:Rating");
  if (rating !== undefined && rating !== "") record.rating = Number(rating);
  const rotation = Number(str("allod:rotation"));
  if (rotation === 90 || rotation === 180 || rotation === 270) record.rotation = rotation;
  if (str("allod:archived") === "true") record.archived = true;
  if (str("allod:hidden") === "true") record.hidden = true;
  if (str("allod:mono") === "true") record.mono = true;
  set("stack", str("allod:stack"));
  set("gps", gpsOf(str("exif:GPSLatitude"), str("exif:GPSLongitude"), props));
  return record;
}

function textOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "object" && "#text" in (value as Node)) {
    return textOf((value as Node)["#text"]);
  }
  return undefined;
}

function itemsOf(value: unknown): unknown[] {
  if (!value || typeof value !== "object") return [];
  const node = value as Node;
  const container = (node["rdf:Bag"] ?? node["rdf:Seq"] ?? node["rdf:Alt"]) as Node | undefined;
  return (container?.["rdf:li"] as unknown[] | undefined) ?? [];
}

function listOf(value: unknown): string[] {
  return itemsOf(value)
    .map(textOf)
    .filter((v): v is string => v !== undefined && v !== "");
}

function altOf(value: unknown): string | undefined {
  const items = itemsOf(value);
  if (items.length === 0) return textOf(value);
  const preferred = items.find(
    (item) => typeof item === "object" && (item as Node)["@xml:lang"] === "x-default",
  );
  return textOf(preferred ?? items[0]);
}

function provenanceOf(value: unknown): Provenance[] {
  return itemsOf(value).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    let node = item as Node;
    const inner = node["rdf:Description"] as Node[] | undefined;
    if (inner?.[0]) node = inner[0];
    const get = (name: string) => textOf(node[name] ?? node[`@${name}`]);
    const source = get("allod:source");
    const at = get("allod:at");
    if (!source || !at) return [];
    const id = get("allod:id");
    return [id ? { source, id, at } : { source, at }];
  });
}

function gpsOf(lat: string | undefined, lon: string | undefined, props: Node): Gps | undefined {
  if (!lat || !lon) return undefined;
  const latitude = parseGpsCoordinate(lat);
  const longitude = parseGpsCoordinate(lon);
  if (latitude === undefined || longitude === undefined) return undefined;
  const gps: Gps = { latitude, longitude };
  const altitude = textOf(props["exif:GPSAltitude"]);
  if (altitude) {
    const [num, den] = altitude.split("/").map(Number);
    if (num !== undefined && Number.isFinite(num)) {
      const value = den ? num / den : num;
      gps.altitude = textOf(props["exif:GPSAltitudeRef"]) === "1" ? -value : value;
    }
  }
  return gps;
}
