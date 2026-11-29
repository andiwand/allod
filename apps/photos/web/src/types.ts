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
}

export interface Summary {
  areas: Record<string, number>;
  years: { year: number; count: number }[];
  albums: { name: string; count: number; cover: string; newest: number }[];
}

export interface PhotoRecord {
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
}

export const thumbUrl = (lib: number, path: string, size: "s" | "l" = "s") =>
  `/api/photos/${lib}/thumb?size=${size}&path=${encodeURIComponent(path)}`;
export const viewUrl = (lib: number, path: string) =>
  `/api/photos/${lib}/view?path=${encodeURIComponent(path)}`;
export const fileUrl = (lib: number, path: string, download = false) =>
  `/api/photos/${lib}/file?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`;
