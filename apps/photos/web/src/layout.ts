// Justified rows: photos keep their shape, every full row fills the width exactly.

import type { GalleryItem } from "./types.ts";

/** How the gallery lays photos out. */
export type Look = "rows" | "squares" | "mosaic";

export interface Tile {
  item: GalleryItem;
  index: number;
  width: number;
  height: number;
  /** Where it is in its row, if tiles there aren't just side by side (see `mosaic`). */
  x?: number;
  y?: number;
}

export interface Row {
  tiles: Tile[];
  height: number;
}

export function aspect(item: GalleryItem): number {
  if (item.width && item.height) {
    // Turned a quarter: it stands the other way.
    const quarter = item.rotation === 90 || item.rotation === 270;
    const ratio = quarter ? item.height / item.width : item.width / item.height;
    return Math.min(3, Math.max(0.4, ratio));
  }
  return item.kind === "video" ? 16 / 9 : 1;
}

/** Lays out items (with their index in the whole list) into rows `width` wide. */
export function justify(
  items: { item: GalleryItem; index: number }[],
  width: number,
  target: number,
  gap: number,
): Row[] {
  const rows: Row[] = [];
  let row: { item: GalleryItem; index: number }[] = [];
  let sum = 0;
  for (const entry of items) {
    row.push(entry);
    sum += aspect(entry.item);
    const natural = sum * target + gap * (row.length - 1);
    if (natural >= width) {
      const height = (width - gap * (row.length - 1)) / sum;
      rows.push(build(row, height));
      row = [];
      sum = 0;
    }
  }
  if (row.length > 0)
    rows.push(build(row, Math.min(target, (width - gap * (row.length - 1)) / sum)));
  return rows;
}

function build(entries: { item: GalleryItem; index: number }[], height: number): Row {
  return {
    height,
    tiles: entries.map(({ item, index }) => ({
      item,
      index,
      height,
      width: aspect(item) * height,
    })),
  };
}

/**
 * Lays out items as squares, as many to a row as fit at about `target` wide; every row but the
 * last is full. Each photo is cut to a square.
 */
export function squares(
  items: { item: GalleryItem; index: number }[],
  width: number,
  target: number,
  gap: number,
): Row[] {
  const columns = Math.max(3, Math.round((width + gap) / (target + gap)));
  const size = (width - gap * (columns - 1)) / columns;
  const rows: Row[] = [];
  for (let i = 0; i < items.length; i += columns) {
    rows.push({
      height: size,
      tiles: items
        .slice(i, i + columns)
        .map(({ item, index }) => ({ item, index, width: size, height: size })),
    });
  }
  return rows;
}

/** Every this many columns a large square, in rows that have some. */
const LARGE_EVERY = 5;

const columnsOf = (width: number, target: number, gap: number) =>
  Math.max(3, Math.round((width + gap) / (target + gap)));

/**
 * After how many photos `mosaic` begins its pattern again (four rows, two of them with large
 * ones): with a multiple of it put in front, the photos after keep their places and sizes.
 */
export function mosaicCycle(width: number, target: number, gap: number): number {
  const columns = columnsOf(width, target, gap);
  const larges = Math.floor((columns - 2) / LARGE_EVERY) + 1;
  return 6 * (columns - larges);
}

/**
 * Lays out items as squares in two sizes: rows of small ones, and between them rows two high with
 * large ones (four small ones' room) among the small, from the left and from the right in turn.
 * In order, left to right and down; no gaps: what doesn't fill a row with large ones is small.
 */
export function mosaic(
  items: { item: GalleryItem; index: number }[],
  width: number,
  target: number,
  gap: number,
): Row[] {
  const columns = columnsOf(width, target, gap);
  const size = (width - gap * (columns - 1)) / columns;
  const step = size + gap;
  const rows: Row[] = [];
  let at = 0;
  for (let n = 0; at < items.length; n++) {
    const larges = new Set<number>();
    if (n % 2 === 0)
      for (let c = 0; c + 2 <= columns; c += LARGE_EVERY)
        larges.add(n % 4 === 0 ? c : columns - 2 - c);
    // Each large one takes the room of four.
    if (!larges.size || items.length - at < columns * 2 - larges.size * 3) {
      const [row] = squares(items.slice(at, at + columns), width, target, gap);
      if (row) rows.push(row);
      at += columns;
      continue;
    }
    const tiles: Tile[] = [];
    for (const line of [0, 1])
      for (let c = 0; c < columns; c++) {
        const large = larges.has(c);
        // The right half of a large one, and its lower half.
        if (larges.has(c - 1) || (large && line === 1)) continue;
        const side = large ? size + step : size;
        const next = items[at++];
        if (next) tiles.push({ ...next, width: side, height: side, x: c * step, y: line * step });
      }
    rows.push({ height: size + step, tiles });
  }
  return rows;
}
