// Two people changed one note at once: their changes are merged line by line against the text
// both started from (a three-way merge, as version control does). Changes to different lines
// both stay; where both changed the same lines, both versions are kept, the other's first, so
// nothing anyone typed is lost.

/** A change to the starting text: lines [start, end) replaced by `lines`. */
interface Hunk {
  start: number;
  end: number;
  lines: string[];
}

/** The longest common subsequence of two line lists, as pairs of indexes. */
function common(a: string[], b: string[]): [number, number][] {
  // Equal lines at both ends need no table.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  const pairs: [number, number][] = [];
  for (let i = 0; i < head; i++) pairs.push([i, i]);
  if (x.length && y.length) {
    if (x.length * y.length > 25_000_000) {
      // Too big to compare closely: the middle counts as changed whole.
    } else {
      const w = y.length + 1;
      const t = new Uint32Array((x.length + 1) * w);
      for (let i = x.length - 1; i >= 0; i--)
        for (let j = y.length - 1; j >= 0; j--)
          t[i * w + j] =
            x[i] === y[j]
              ? (t[(i + 1) * w + j + 1] as number) + 1
              : Math.max(t[(i + 1) * w + j] as number, t[i * w + j + 1] as number);
      let i = 0;
      let j = 0;
      while (i < x.length && j < y.length) {
        if (x[i] === y[j]) {
          pairs.push([head + i, head + j]);
          i++;
          j++;
        } else if ((t[(i + 1) * w + j] as number) >= (t[i * w + j + 1] as number)) i++;
        else j++;
      }
    }
  }
  for (let k = tail; k > 0; k--) pairs.push([a.length - k, b.length - k]);
  return pairs;
}

/** What changed from `base` to `next`, as hunks over base's lines. */
function hunks(base: string[], next: string[]): Hunk[] {
  const out: Hunk[] = [];
  let i = 0;
  let j = 0;
  for (const [bi, ni] of [...common(base, next), [base.length, next.length] as [number, number]]) {
    if (bi > i || ni > j) out.push({ start: i, end: bi, lines: next.slice(j, ni) });
    i = bi + 1;
    j = ni + 1;
  }
  return out;
}

/**
 * Merges `mine` and `theirs`, both changed from `base`. `clean` is false where both changed the
 * same lines differently (then both are kept, theirs first).
 */
export function merge3(
  base: string,
  theirs: string,
  mine: string,
): { text: string; clean: boolean } {
  if (mine === theirs || theirs === base) return { text: mine, clean: true };
  if (mine === base) return { text: theirs, clean: true };
  const b = base.split("\n");
  const ours = hunks(b, mine.split("\n")).map((h) => ({ ...h, who: "mine" as const }));
  const other = hunks(b, theirs.split("\n")).map((h) => ({ ...h, who: "theirs" as const }));
  const all = [...ours, ...other].sort((x, y) => x.start - y.start || x.end - y.end);
  const out: string[] = [];
  let at = 0;
  let clean = true;
  let k = 0;
  while (k < all.length) {
    // A group of hunks that touch the same lines (an insertion at a point counts as touching).
    const first = all[k] as (typeof all)[number];
    let end = first.end;
    const group = [first];
    k++;
    while (k < all.length) {
      const h = all[k] as (typeof all)[number];
      const last = group.at(-1) as (typeof all)[number];
      // Overlapping, or meeting at one point where one of them inserts (whose goes first?).
      const touches =
        h.start < end || (h.start === end && (h.start === h.end || last.start === last.end));
      if (!touches) break;
      group.push(h);
      end = Math.max(end, h.end);
      k++;
    }
    const start = first.start;
    out.push(...b.slice(at, start));
    const mineIn = group.filter((h) => h.who === "mine");
    const theirsIn = group.filter((h) => h.who === "theirs");
    /** One side's text of base[start, end) with its hunks applied. */
    const side = (list: typeof group) => {
      const lines: string[] = [];
      let p = start;
      for (const h of list) {
        lines.push(...b.slice(p, h.start), ...h.lines);
        p = h.end;
      }
      lines.push(...b.slice(p, end));
      return lines;
    };
    if (!mineIn.length) out.push(...side(theirsIn));
    else if (!theirsIn.length) out.push(...side(mineIn));
    else {
      const m = side(mineIn);
      const t = side(theirsIn);
      if (m.join("\n") === t.join("\n")) out.push(...m);
      else {
        clean = false;
        out.push(...t, ...m);
      }
    }
    at = end;
  }
  out.push(...b.slice(at));
  return { text: out.join("\n"), clean };
}
