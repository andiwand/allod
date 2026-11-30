// Types shared by the Photos library and the sources that feed it. See spec/photos.md and
// spec/sources.md.

export type Origin = "camera" | "messenger" | "screenshot" | "download" | "unknown";
export const ORIGINS: readonly Origin[] = [
  "camera",
  "messenger",
  "screenshot",
  "download",
  "unknown",
];

/** Where the origin rules send a file. */
export type Destination = "library" | "received" | "skip";

export type DateConfidence = "high" | "medium" | "low" | "none" | "user";
export type DateSource =
  | "exif"
  | "quicktime"
  | "source"
  | "filename"
  | "takeout"
  | "mtime"
  | "upload"
  | "user";

/** What a file is within its pair (Live Photo, RAW + JPEG, edited version). */
export type Role = "original" | "edited" | "live-video" | "raw";

export interface Gps {
  latitude: number;
  longitude: number;
  altitude?: number;
}

/** A capture time as an ISO 8601 string with offset, for example 2024-05-01T14:30:12.120+02:00. */
export type IsoDateTime = string;

/** A time a source knows about an item, with how far the source trusts it. */
export interface SourceTime {
  /** Milliseconds since 1970, UTC. */
  epochMs: number;
  /** IANA zone or fixed offset ("UTC+2") to show the time in; the library default if missing. */
  zone?: string;
  source: DateSource;
  confidence: Exclude<DateConfidence, "user">;
}

export interface AlbumRef {
  /** Path below albums/, with "/" between folders. */
  path: string;
  title?: string;
  description?: string;
  /** The album's id at the source, if it has one. */
  sourceId?: string;
}

/** Everything a source knows about an item beyond its bytes. */
export interface ItemHints {
  /** File name at the source. */
  originalName: string;
  /** Folder names at the source or on the device, used to tell the origin (e.g. "WhatsApp Images"). */
  folders?: string[];
  /** The item's id at the source. */
  sourceItemId?: string;
  time?: SourceTime;
  title?: string;
  description?: string;
  gps?: Gps;
  favorite?: boolean;
  archived?: boolean;
  people?: string[];
  albums?: AlbumRef[];
}

/** A file written to the library's temporary folder and hashed on the way. */
export interface StagedFile {
  path: string;
  sha256: string;
  size: number;
}

export interface ItemMember {
  role: Role;
  file: StagedFile;
  hints: ItemHints;
}

/**
 * Files that belong together: a photo with its Live Photo video, its RAW or its edited
 * version. The first member is the primary one; the others take its base name.
 */
export interface ItemGroup {
  members: ItemMember[];
}

/** What a sidecar holds: the Allod record of one file. */
export interface PhotoRecord {
  sha256: string;
  originalName: string;
  taken?: IsoDateTime;
  dateSource?: DateSource;
  dateConfidence: DateConfidence;
  /** A time known not to be the capture time (upload or copy time), kept to help fix the date. */
  dateGuess?: IsoDateTime;
  dateGuessSource?: DateSource;
  origin: Origin;
  role: Role;
  /** Base name shared with the other files of its pair. */
  pair?: string;
  device?: string;
  /** Pixel size as shown (rotation applied). */
  width?: number;
  height?: number;
  title?: string;
  description?: string;
  gps?: Gps;
  rating?: number;
  /** Turned clockwise by the user, on top of how the file says it stands: 90, 180 or 270. */
  rotation?: number;
  subjects: string[];
  albums: string[];
  archived?: boolean;
  hidden?: boolean;
  provenance: Provenance[];
  /** Perceptual hash (dHash, 16 hex digits): finds the same picture in another file. */
  phash?: string;
  /** Tags the photo has: from rules, from a model when it was sure, or confirmed by the user. */
  tags: string[];
  /** A model's scores (0–1) per tag, including the ones it wasn't sure of. */
  tagScores?: Record<string, number>;
  /** Tags the user said don't fit; they are never given again. */
  tagsRejected?: string[];
  /** Hashes of files the user said are a different picture, though they look alike. */
  notSame?: string[];
  /** Black and white (or toned, like sepia): no colour to speak of. */
  mono?: boolean;
  /** Versions of one picture kept together: the hash of the version the gallery shows. */
  stack?: string;
}

export interface Provenance {
  source: string;
  id?: string;
  /** Time of intake. */
  at: IsoDateTime;
}

/**
 * "deleted": the user deleted this content before; its fingerprint keeps it out. "replaced": the
 * file was a better copy of one in the library and took its place. "worse": the library has a
 * better copy of it, which keeps the details.
 */
export type IngestStatus = "added" | "duplicate" | "skipped" | "deleted" | "replaced" | "worse";

export interface IngestResult {
  status: IngestStatus;
  /** Path relative to the library root, for added and duplicate files. */
  path?: string;
  origin: Origin;
  dateConfidence: DateConfidence;
  role: Role;
}
