// The gallery's layouts.

import { expect, it } from "vitest";
import { mosaic, mosaicCycle } from "../src/layout.ts";
import type { GalleryItem } from "../src/types.ts";

const items = (n: number) =>
  Array.from({ length: n }, (_, index) => ({
    item: { path: String(index) } as GalleryItem,
    index,
  }));

it("lays squares in two sizes, in order, without gaps", () => {
  for (const width of [340, 358, 700, 1160, 2000])
    for (const n of [0, 1, 2, 3, 7, 50, 301]) {
      const rows = mosaic(items(n), width, 130, 2);
      expect(rows.flatMap((r) => r.tiles.map((t) => t.index))).toEqual(
        items(n).map((i) => i.index),
      );
      for (const [i, row] of rows.entries()) {
        const area = row.tiles.reduce((sum, t) => sum + (t.width + 2) * (t.height + 2), 0);
        const full = (width + 2) * (row.height + 2);
        // Every row but the last is full.
        if (i < rows.length - 1) expect(area).toBeCloseTo(full, 3);
        else expect(area).toBeLessThanOrEqual(full + 0.001);
        for (const t of row.tiles) {
          expect(t.width).toBe(t.height);
          expect((t.x ?? 0) + t.width).toBeLessThanOrEqual(width + 0.001);
          expect((t.y ?? 0) + t.height).toBeLessThanOrEqual(row.height + 0.001);
        }
      }
      if (n >= 50) expect(new Set(rows.flatMap((r) => r.tiles.map((t) => t.width))).size).toBe(2);
    }
});

it("keeps what is laid out when whole rounds go in above", () => {
  for (const width of [340, 700, 1160, 2000]) {
    const sizes = (all: ReturnType<typeof items>, from: number) =>
      mosaic(all, width, 130, 2)
        .flatMap((r) => r.tiles)
        .slice(from, from + 100)
        .map((t) => [t.width, t.x]);
    const more = mosaicCycle(width, 130, 2) * 2;
    expect(sizes(items(400 + more), more)).toEqual(sizes(items(400), 0));
  }
});

it("keeps what is laid out when more photos follow", () => {
  const less = mosaic(items(100), 358, 130, 2).slice(0, -3);
  expect(mosaic(items(200), 358, 130, 2).slice(0, less.length)).toEqual(less);
});
