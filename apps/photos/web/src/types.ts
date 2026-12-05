import { encryptedFileUrl, encryptedThumbUrl, isEncryptedPath } from "./encrypted.svelte.ts";

export interface GalleryItem {
  path: string;
  sha256: string;
  taken?: string;
  sortMs: number;
  kind: "photo" | "video";
  area: "library" | "undated" | "received";
  origin: string;
  confidence: string;
  role: string;
  pair?: string;
  albums: string[];
  width?: number;
  height?: number;
  tags?: string[];
  asks?: string[];
  /** Versions of one picture kept together: the hash of the one the gallery shows. */
  stack?: string;
  /** How many versions its stack has. */
  stackSize?: number;
  /** Encrypted (its path is "encrypted/<id>"): shown only while unlocked, opened on the device. */
  encrypted?: boolean;
  /** Turned clockwise by the user (90, 180, 270); width and height are the file's own. */
  rotation?: number;
}

export interface Summary {
  areas: Record<string, number>;
  years: { year: number; count: number }[];
  months: { month: string; count: number }[];
  /** `title`: a name given in the app (the folder keeps its own). */
  albums: {
    name: string;
    title?: string;
    count: number;
    cover: string;
    newest: number;
    oldest?: number;
    coverRotation?: number;
  }[];
  tags: { name: string; count: number }[];
  /** A folder of the user's read in place: nothing in it renamed or moved. */
  inPlace?: { folder: string; imports: string; write: boolean };
  /** Possible copies for the user to decide on. */
  questions: number;
  /** Photos with tags a model wasn't sure of: to check when the user likes. */
  tagChecks?: number;
  /** Tags whose photos stay out of the timeline (chats' pictures, by default). */
  hiddenTags: string[];
}

/** How tags read in the app. */
export const TAG_NAMES: Record<string, string> = {
  phone: "Phone",
  camera: "Camera",
  screenshot: "Screenshots",
  internet: "Internet",
  video: "Videos",
  people: "People",
  animal: "Animals",
  landscape: "Landscapes",
  city: "City",
  plant: "Plants",
  food: "Food",
  document: "Documents",
  meme: "Memes",
  vehicle: "Vehicles",
  art: "Art",
  night: "Night",
  sport: "Sport",
  whatsapp: "WhatsApp",
  telegram: "Telegram",
  signal: "Signal",
  threema: "Threema",
  chat: "Chats",
};
export const tagName = (tag: string) => TAG_NAMES[tag] ?? tag;

/** "Is this …?" for a tag question. */
export const TAG_QUESTIONS: Record<string, string> = {
  people: "Is this about people?",
  animal: "Is there an animal?",
  landscape: "Is this a landscape?",
  city: "Is this a city scene?",
  plant: "Is this about plants or flowers?",
  food: "Is this food?",
  document: "Is this a document?",
  meme: "Is this a meme?",
  internet: "Is this from the internet?",
  vehicle: "Is there a vehicle?",
  art: "Is this art?",
  night: "Was this taken at night?",
  sport: "Is this sport?",
};

export interface CopySide {
  item: GalleryItem;
  bytes: number;
  device: string | null;
  originalName: string | null;
  sources: string[];
}

export interface Questions {
  /** The first 100 pairs of possible copies. */
  duplicates: { key: string; suggest: "a" | "b" | "unsure"; a: CopySide; b: CopySide }[];
  /** How many pairs there are, and in how many Allod knows which copy is better. */
  duplicateCount: number;
  suggested: number;
  /** Photos asked about (the tag asked for), with the model's score for it. */
  tags: { item: GalleryItem; asks: string[]; score?: number }[];
  tagCounts: { tag: string; count: number }[];
}

export interface PhotoRecord {
  /** Turned clockwise by the user (90, 180, 270). */
  rotation?: number;
  sha256: string;
  originalName: string;
  taken?: string;
  dateSource?: string;
  dateConfidence: string;
  dateGuess?: string;
  dateGuessSource?: string;
  origin: string;
  role: string;
  pair?: string;
  device?: string;
  width?: number;
  height?: number;
  title?: string;
  description?: string;
  gps?: { latitude: number; longitude: number; altitude?: number };
  rating?: number;
  subjects: string[];
  albums: string[];
  archived?: boolean;
  provenance: { source: string; id?: string; at: string }[];
  tags: string[];
}

// Encrypted photos ("encrypted/<id>") are decrypted on the device: see encrypted.svelte.ts.
/** The rotation in an address: a picture turned anew is fetched anew, not taken from the cache. */
const turned = (rotation?: number) => (rotation ? `&r=${rotation}` : "");
export const thumbUrl = (lib: number, path: string, size: "s" | "l" = "s", rotation?: number) =>
  isEncryptedPath(path)
    ? encryptedThumbUrl(lib, path, size)
    : `/api/photos/${lib}/thumb?size=${size}&path=${encodeURIComponent(path)}${turned(rotation)}`;
export const viewUrl = (lib: number, path: string, rotation?: number) =>
  isEncryptedPath(path)
    ? encryptedThumbUrl(lib, path, "l")
    : `/api/photos/${lib}/view?path=${encodeURIComponent(path)}${turned(rotation)}`;
export const fileUrl = (lib: number, path: string, download = false) =>
  isEncryptedPath(path)
    ? encryptedFileUrl(lib, path, download)
    : `/api/photos/${lib}/file?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`;
