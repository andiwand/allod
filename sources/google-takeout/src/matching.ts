// Finding the JSON sidecar of a file in a Google Photos Takeout. Google's names are not reliable:
//
//   IMG_1234.JPG                    → IMG_1234.JPG.json, IMG_1234.JPG.supplemental-metadata.json
//   IMG_1234(1).JPG                 → IMG_1234.JPG(1).json, IMG_1234.JPG.supplemental-metadata(1).json
//   a_very_long_name_….jpg          → cut to about 46 characters before ".json"
//   IMG_1234-edited.JPG             → the original's sidecar (suffix in the account's language)
//   IMG_1234.MP4 (Live Photo video) → often none: use the image's sidecar
//   old exports                     → IMG_1234.json

/** Suffixes Google adds to edited copies, by account language. */
export const EDITED_SUFFIXES = [
  "edited",
  "bearbeitet",
  "modifié",
  "modifie",
  "editado",
  "editada",
  "modificato",
  "bewerkt",
  "redigeret",
  "redigert",
  "redigerad",
  "muokattu",
  "edytowane",
  "upravené",
  "szerkesztett",
  "editat",
  "düzenlendi",
];

const EDITED = new RegExp(`-(${EDITED_SUFFIXES.join("|")})$`, "iu");
const DUPLICATE = /^(.*)\((\d+)\)$/;

export interface MediaName {
  /** "IMG_1234" for "IMG_1234-edited(1).JPG". */
  stem: string;
  /** ".JPG", or "" if none. */
  ext: string;
  /** The (n) Google adds when names repeat in a folder. */
  dup?: number;
  edited: boolean;
}

export function parseMediaName(name: string): MediaName {
  const dot = name.lastIndexOf(".");
  let stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const result: MediaName = { stem, ext, edited: false };
  const takeDup = () => {
    const dup = DUPLICATE.exec(stem);
    if (dup?.[1] !== undefined && dup[2] !== undefined) {
      stem = dup[1];
      result.dup = Number(dup[2]);
    }
  };
  // Both "IMG-edited(1).jpg" and "IMG(1)-edited.jpg" occur.
  takeDup();
  const edited = EDITED.exec(stem);
  if (edited) {
    stem = stem.slice(0, edited.index);
    result.edited = true;
    if (result.dup === undefined) takeDup();
  }
  result.stem = stem;
  return result;
}

interface JsonName {
  /** The name without ".json" and without "(n)". */
  base: string;
  dup?: number;
}

function parseJsonName(name: string): JsonName | undefined {
  if (!name.toLowerCase().endsWith(".json")) return undefined;
  const base = name.slice(0, -".json".length);
  const dup = DUPLICATE.exec(base);
  if (dup?.[1] !== undefined && dup[2] !== undefined) {
    return { base: dup[1], dup: Number(dup[2]) };
  }
  return { base };
}

/** Google cuts sidecar names to this many characters before ".json". */
const CUT_LENGTH = 46;
const SUPPLEMENTAL = ".supplemental-metadata";

/** How well a JSON file name fits a media name; 0 if not at all. */
function score(media: MediaName, json: JsonName): number {
  if ((media.dup ?? 0) !== (json.dup ?? 0)) return 0;
  const full = `${media.stem}${media.ext}`;
  const base = json.base;
  if (base === full) return 100;
  if (base === `${full}${SUPPLEMENTAL}`) return 100;
  // Cut variants of ".supplemental-metadata": "IMG_1234.JPG.supplemental-meta".
  if (base.startsWith(`${full}.`) && `${full}${SUPPLEMENTAL}`.startsWith(base)) return 90;
  // Old exports name the sidecar after the stem only.
  if (base === media.stem) return 80;
  // Long names cut by Google: only when the sidecar name is as long as the cut.
  if (base.length >= CUT_LENGTH - 2 && `${full}${SUPPLEMENTAL}`.startsWith(base)) return 70;
  return 0;
}

export interface FolderFiles {
  media: string[];
  json: string[];
}

/**
 * Pairs each media file in one folder with its sidecar, by the patterns above. Returns a map
 * from media name to JSON name. `titles` (from the JSON contents) resolve ties.
 */
export function matchSidecars(
  folder: FolderFiles,
  titles: Map<string, string> = new Map(),
): Map<string, string> {
  // Every name that can match is a prefix of "<name>.supplemental-metadata", so sidecars are
  // looked up by prefix instead of compared with every file (year folders hold thousands).
  const byBase = new Map<string, { name: string; parsed: JsonName }[]>();
  for (const name of folder.json) {
    const parsed = parseJsonName(name);
    if (!parsed) continue;
    byBase.set(parsed.base, [...(byBase.get(parsed.base) ?? []), { name, parsed }]);
  }
  const result = new Map<string, string>();

  const find = (media: MediaName): string | undefined => {
    const full = `${media.stem}${media.ext}`.toLowerCase();
    const long = `${media.stem}${media.ext}${SUPPLEMENTAL}`;
    let best: { name: string; score: number } | undefined;
    for (let n = 1; n <= long.length; n++) {
      for (const json of byBase.get(long.slice(0, n)) ?? []) {
        const s = score(media, json.parsed);
        if (s === 0) continue;
        const bonus = titles.get(json.name)?.toLowerCase() === full ? 5 : 0;
        if (!best || s + bonus > best.score) best = { name: json.name, score: s + bonus };
      }
    }
    return best?.name;
  };

  // Edited copies share the original's sidecar: look it up without the suffix.
  const parsed = new Map(folder.media.map((name) => [name, parseMediaName(name)]));
  for (const [name, media] of parsed) {
    const match = find(media);
    if (match) result.set(name, match);
  }

  // Files still without a sidecar (Live Photo videos, edits of renamed files) take the sidecar
  // of a file with the same stem in the folder.
  const stemKey = (m: MediaName) => `${m.stem.toLowerCase()}\u0000${m.dup ?? 0}`;
  const byStem = new Map<string, string>();
  for (const [name, media] of parsed) {
    const json = result.get(name);
    if (json && !byStem.has(stemKey(media))) byStem.set(stemKey(media), json);
  }
  for (const [name, media] of parsed) {
    const json = result.has(name) ? undefined : byStem.get(stemKey(media));
    if (json) result.set(name, json);
  }

  // Last resort: a sidecar whose title is the file's name and that no one else took.
  const used = new Set(result.values());
  const byTitle = new Map<string, string[]>();
  for (const name of folder.json) {
    const title = titles.get(name)?.toLowerCase();
    if (title && !used.has(name)) byTitle.set(title, [...(byTitle.get(title) ?? []), name]);
  }
  for (const name of folder.media) {
    if (result.has(name)) continue;
    const json = byTitle.get(name.toLowerCase())?.find((j) => !used.has(j));
    if (json) {
      result.set(name, json);
      used.add(json);
    }
  }
  return result;
}
