// Justified rows: photos keep their shape, every full row fills the width exactly.

import type { GalleryItem } from "./types.ts";

export interface Tile {
  item: GalleryItem;
  index: number;
  width: number;
  height: number;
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
