<script lang="ts">
// A timeline of photos and videos: grouped by day, justified rows, more as you scroll.
import { formatDateTime, get, Icon, plural, qs } from "@allod/web-ui";
import { tick, untrack } from "svelte";
import { encrypted, encryptedFor, encryptedMatches } from "./encrypted.svelte.ts";
import {
  justify,
  type Look,
  mosaic,
  mosaicCycle,
  type Row,
  squares as squareRows,
} from "./layout.ts";
import { type GalleryItem, thumbUrl } from "./types.ts";
import Viewer from "./Viewer.svelte";

let {
  library,
  area,
  album,
  tag,
  search,
  onCoverage,
  selecting = false,
  choosable = false,
  selected = $bindable([]),
  loaded = $bindable([]),
  months = [],
  look = "rows",
  canWrite = false,
  onChange,
}: {
  library: number;
  area?: "library" | "undated" | "received";
  album?: string;
  tag?: string;
  /** Search by text: the photos that look like this phrase, instead of a list. */
  search?: string;
  onCoverage?: (coverage: { vectors: number; photos: number }) => void;
  /** Clicks choose photos (into `selected`, their paths) instead of opening them. */
  selecting?: boolean;
  /** Photos can be chosen: a circle on each, shown on hover; once one is chosen, clicks choose. */
  choosable?: boolean;
  selected?: string[];
  /** The paths shown so far (for choosing all of them). */
  loaded?: string[];
  /** The timeline's months with how many photos each has, newest first: the rail on the right. */
  months?: { month: string; count: number }[];
  /** Rows that keep the photos' shapes, squares by day, or squares in two sizes without days. */
  look?: Look;
  canWrite?: boolean;
  onChange?: () => void;
} = $props();

const PAGE = 300;
let items: GalleryItem[] = $state([]);
let done = $state(false);
let loading = $state(false);
let error = $state("");
let width = $state(0);
let open: number | null = $state(null);
let sentinel: HTMLElement | undefined = $state();
/** At the top, after a jump to a year: newer photos load when it comes near. */
let topSentinel: HTMLElement | undefined = $state();
let generation = 0;
/** After a jump to a year, until the newest have loaded again: more are above. */
let newerLeft = $state(false);
let loadingNewer = false;
/** The first photo after a jump, by its path: where the mosaic's pattern begins. */
let jumpedTo: string | undefined = $state();
/** Nothing newer than the first loaded photo is shown while more are above. */
const ceiling = $derived(newerLeft && items.length ? items[0].sortMs : Number.POSITIVE_INFINITY);

/**
 * What is shown: the server's photos, and (while unlocked) the encrypted ones of the same view,
 * merged by time as far as the server's pages reach.
 */
const shownItems = $derived.by(() => {
  void encrypted.version;
  if (search !== undefined || !encrypted.items.length) return items;
  const last = items.at(-1);
  const floor = done || !last ? Number.NEGATIVE_INFINITY : last.sortMs;
  const extra = encryptedFor({ area, album, tag }).filter(
    (e) => e.sortMs >= floor && e.sortMs < ceiling,
  );
  if (!extra.length) return items;
  return [...items, ...extra].sort((a, b) => b.sortMs - a.sortMs || (a.path < b.path ? 1 : -1));
});
$effect(() => {
  loaded = shownItems.map((i) => i.path);
});

async function load(reset = false, before?: number) {
  if (loading && !reset) return;
  const gen = reset ? ++generation : generation;
  if (reset) newerLeft = before !== undefined;
  loading = true;
  error = "";
  try {
    const last = reset ? undefined : items.at(-1);
    const after =
      before !== undefined
        ? // Everything from that time back; the path sorts after any real one.
          `${before}:\uffff`
        : last
          ? `${last.sortMs}:${last.path}`
          : undefined;
    if (search !== undefined) {
      // Search results come at once; the gallery shows them by day, like everything else.
      const res = await get<{
        items: GalleryItem[];
        coverage: { vectors: number; photos: number };
        query?: { model: string; vector: string };
      }>(`/api/photos/${library}/search${qs({ q: search })}`);
      if (gen !== generation) return;
      // Encrypted photos are compared here, with the vectors in their encrypted details.
      const sealed = res.query ? encryptedMatches(res.query) : [];
      items = [...res.items, ...sealed].sort(
        (a, b) => b.sortMs - a.sortMs || (a.path < b.path ? 1 : -1),
      );
      done = true;
      onCoverage?.(res.coverage);
      return;
    }
    const res = await get<{ items: GalleryItem[] }>(
      `/api/photos/${library}/items${qs({ area, album, tag, after, limit: PAGE })}`,
    );
    if (gen !== generation) return;
    items = reset ? res.items : [...items, ...res.items];
    if (reset) jumpedTo = before === undefined ? undefined : res.items[0]?.path;
    done = res.items.length < PAGE;
  } catch (e) {
    if (gen === generation) error = (e as Error).message;
  } finally {
    if (gen === generation) loading = false;
  }
}

/** After a jump: the photos just newer than the first one shown, above it. */
async function loadNewer() {
  const first = items[0];
  if (!newerLeft || loading || loadingNewer || !first) return;
  const gen = generation;
  loadingNewer = true;
  try {
    const res = await get<{ items: GalleryItem[] }>(
      `/api/photos/${library}/items${qs({ area, album, tag, before: `${first.sortMs}:${first.path}`, limit: PAGE })}`,
    );
    if (gen !== generation) return;
    // What is on screen stays where it is while the newer ones go in above it. By its path:
    // the days are drawn anew (their keys count from the top), the elements with them.
    const tiles = () => [...document.querySelectorAll<HTMLElement>(".gallery .tile")];
    const anchor = tiles().find((t) => t.getBoundingClientRect().bottom > 0);
    const anchorPath = anchor?.dataset.path;
    const top = anchor?.getBoundingClientRect().top ?? 0;
    const openPath = open === null ? undefined : shownItems[open]?.path;
    items = [...res.items, ...items];
    newerLeft = res.items.length === PAGE;
    if (openPath !== undefined) open = shownItems.findIndex((i) => i.path === openPath);
    await tick();
    const moved = anchorPath && tiles().find((t) => t.dataset.path === anchorPath);
    if (moved) window.scrollBy(0, moved.getBoundingClientRect().top - top);
  } catch (e) {
    if (gen === generation) error = (e as Error).message;
  } finally {
    if (gen === generation) loadingNewer = false;
  }
}

$effect(() => {
  // Reload when the library, area or album changes.
  void library;
  void area;
  void album;
  void tag;
  void search;
  untrack(() => {
    items = [];
    done = false;
    load(true);
  });
});

$effect(() => {
  if (!sentinel) return;
  const observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting) && !done && !loading) load();
    },
    { rootMargin: "1200px 0px" },
  );
  observer.observe(sentinel);
  return () => observer.disconnect();
});

$effect(() => {
  if (!topSentinel) return;
  const observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) loadNewer();
    },
    { rootMargin: "1200px 0px" },
  );
  observer.observe(topSentinel);
  return () => observer.disconnect();
});

// Group by day (under their months), then lay out each day.
const target = $derived.by(() => {
  const small = width < 600;
  if (look === "mosaic") return small ? 125 : 150;
  if (look === "squares") return small ? 100 : 150;
  return small ? 120 : width < 1100 ? 180 : 220;
});
const gap = $derived(look === "rows" ? 4 : 2);

const WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: "long" });
const SHORT_DAY = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  day: "numeric",
  month: "short",
});
const MONTH = new Intl.DateTimeFormat(undefined, { month: "long" });
const MONTH_YEAR = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });
const MONTH_SHORT = new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric" });
/** A day ("2024-05-01") as the photos' own calendar has it, at noon so no zone moves it. */
const noon = (day: string) => new Date(`${day}T12:00:00`);

/** Today, Yesterday, a weekday within the week, else "Sat, 14 Feb" (the month says the year). */
function dayLabel(day: string): string {
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  const ago = Math.round((today.getTime() - noon(day).getTime()) / 86_400_000);
  if (ago === 0) return "Today";
  if (ago === 1) return "Yesterday";
  if (ago > 1 && ago < 7) return WEEKDAY.format(noon(day));
  return SHORT_DAY.format(noon(day));
}
/** "November" in this year, else "November 2019". */
function monthLabel(month: string): string {
  const d = noon(`${month}-15`);
  return d.getFullYear() === new Date().getFullYear() ? MONTH.format(d) : MONTH_YEAR.format(d);
}

interface Group {
  key: string;
  /** "2024-05", or undefined without a date. */
  month?: string;
  /** Set on the first day of a month: its heading. */
  monthHead?: string;
  label: string;
  rows: Row[];
  paths: string[];
}
const groups = $derived.by(() => {
  const out: Group[] = [];
  if (width === 0) return out;
  if (look === "mosaic") {
    // All of them in one, without days.
    let entries = shownItems.map((item, index) => ({ item, index }));
    // While newer ones load above, only whole rounds of the pattern show there (the rest comes
    // with the next), so what is in sight isn't laid out anew.
    if (newerLeft && jumpedTo) {
      const above = shownItems.findIndex((i) => i.path === jumpedTo);
      if (above > 0) entries = entries.slice(above % mosaicCycle(width, target, gap));
    }
    if (entries.length)
      out.push({ key: "all", label: "", rows: mosaic(entries, width, target, gap), paths: [] });
    return out;
  }
  const lay = look === "squares" ? squareRows : justify;
  let current: { day: string; entries: { item: GalleryItem; index: number }[] } | undefined;
  let lastMonth: string | undefined;
  const flush = () => {
    if (!current) return;
    const { day, entries } = current;
    const month = day === "none" ? undefined : day.slice(0, 7);
    const head =
      month !== lastMonth || out.length === 0 ? (month ? monthLabel(month) : "No date") : undefined;
    lastMonth = month;
    out.push({
      // By its first photo: a key that stays when newer photos go in above.
      key: `${day}@${entries[0]?.item.path}`,
      ...(month ? { month } : {}),
      ...(head ? { monthHead: head } : {}),
      label: day === "none" ? "" : dayLabel(day),
      rows: lay(entries, width, target, gap),
      paths: entries.map((e) => e.item.path),
    });
  };
  shownItems.forEach((item, index) => {
    const day = item.taken ? item.taken.slice(0, 10) : "none";
    if (current?.day !== day) {
      flush();
      // A day can come back (times from other time zones sort between): it gets a group again.
      current = { day, entries: [] };
    }
    current.entries.push({ item, index });
  });
  flush();
  return out;
});

/** Chooses every photo of a day, or none of them when all are chosen already. */
function toggleDay(paths: string[]) {
  const all = paths.every((p) => selected.includes(p));
  selected = all
    ? selected.filter((p) => !paths.includes(p))
    : [...new Set([...selected, ...paths])];
}

let galleryEl: HTMLElement | undefined = $state();

/** Shows the photos from the end of a month ("2024-05") back; newer ones load above. */
function jumpTo(month: string) {
  const [y, m] = month.split("-").map(Number) as [number, number];
  items = [];
  done = false;
  // Date.UTC counts months from 0: `m` is the next one. Half a day more for time zones.
  load(true, Date.UTC(y, m, 1, 12));
  const top = galleryEl ? galleryEl.getBoundingClientRect().top + window.scrollY - 8 : 0;
  window.scrollTo({ top: Math.max(0, top) });
}

// ---------- the rail: every month of the timeline, as tall as its photos are many ----------

const showRail = $derived(months.length > 1 && !album && (area ?? "library") === "library");
let rail: HTMLElement | undefined = $state();
let railHeight = $state(0);
/** Where the rail starts: below the page's header, until that scrolls away. */
let railTop = $state(16);
/** The pointer over the rail (px from its top), or null. */
let hoverY: number | null = $state(null);
let dragging = false;
/** The month of the first day in sight. */
let current: string | undefined = $state();
/** For a moment after a scroll, the rail says where you are. */
let scrolling = $state(false);

const monthTotal = $derived(months.reduce((n, m) => n + m.count, 0));
const marks = $derived.by(() => {
  let before = 0;
  return months.map((m) => {
    const top = before / monthTotal;
    before += m.count;
    return { month: m.month, count: m.count, top, size: m.count / monthTotal };
  });
});
/** Years at the newest month of each, where there is room for their label. */
const yearMarks = $derived.by(() => {
  const out: { year: string; y: number }[] = [];
  let lastYear = "";
  let lastY = Number.NEGATIVE_INFINITY;
  for (const m of marks) {
    const year = m.month.slice(0, 4);
    if (year === lastYear) continue;
    lastYear = year;
    const y = m.top * railHeight;
    if (y - lastY < 20 || y > railHeight - 8) continue;
    out.push({ year, y });
    lastY = y;
  }
  return out;
});
/** A dot for a month, where it doesn't crowd the one before or a year. */
const dots = $derived.by(() => {
  const out: number[] = [];
  let last = Number.NEGATIVE_INFINITY;
  for (const m of marks) {
    const y = (m.top + m.size / 2) * railHeight;
    if (y - last < 7 || yearMarks.some((l) => Math.abs(l.y + 7 - y) < 12)) continue;
    out.push(y);
    last = y;
  }
  return out;
});
function markAt(y: number) {
  const f = y / Math.max(1, railHeight);
  return marks.find((m) => f < m.top + m.size) ?? marks.at(-1);
}
const monthName = (month: string) => MONTH_SHORT.format(noon(`${month}-15`));
const currentMark = $derived(marks.find((m) => m.month === current));
const hoverMark = $derived(hoverY === null ? undefined : markAt(hoverY));

function railY(e: PointerEvent): number {
  const r = (rail as HTMLElement).getBoundingClientRect();
  return Math.min(Math.max(e.clientY - r.top, 0), r.height - 1);
}
function railDown(e: PointerEvent) {
  if (e.button !== 0) return;
  dragging = true;
  rail?.setPointerCapture(e.pointerId);
  hoverY = railY(e);
}
function railUp(e: PointerEvent) {
  if (!dragging) return;
  dragging = false;
  const m = markAt(railY(e));
  if (m) jumpTo(m.month);
}
function railKey(e: KeyboardEvent) {
  const down = e.key === "ArrowDown" || e.key === "PageDown";
  const up = e.key === "ArrowUp" || e.key === "PageUp";
  if (!down && !up) return;
  e.preventDefault();
  const i = Math.max(
    0,
    marks.findIndex((m) => m.month === current),
  );
  const next = marks[Math.min(marks.length - 1, Math.max(0, i + (down ? 1 : -1)))];
  if (next) jumpTo(next.month);
}

$effect(() => {
  if (!showRail) return;
  void groups;
  let frame = 0;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const update = () => {
    frame = 0;
    if (galleryEl) railTop = Math.max(16, galleryEl.getBoundingClientRect().top);
    const first = [...document.querySelectorAll<HTMLElement>(".gallery [data-month]")].find(
      (el) => el.getBoundingClientRect().bottom > railTop + 40,
    );
    current = first?.dataset.month;
  };
  const onScroll = () => {
    if (!frame) frame = requestAnimationFrame(update);
    scrolling = true;
    clearTimeout(quiet);
    quiet = setTimeout(() => (scrolling = false), 900);
  };
  addEventListener("scroll", onScroll, { passive: true });
  addEventListener("resize", onScroll);
  update();
  return () => {
    removeEventListener("scroll", onScroll);
    removeEventListener("resize", onScroll);
    cancelAnimationFrame(frame);
    clearTimeout(quiet);
  };
});

/** Choosing: asked for, or a photo chosen already. */
const choosing = $derived(selecting || selected.length > 0);
function toggle(path: string) {
  selected = selected.includes(path) ? selected.filter((p) => p !== path) : [...selected, path];
}

function removed(paths: string[]) {
  items = items.filter((i) => !paths.includes(i.path));
  const left = shownItems.filter((i) => !paths.includes(i.path)).length;
  if (open !== null && open >= left) open = left ? left - 1 : null;
  onChange?.();
}
</script>

<div class="gallery" class:with-rail={showRail} class:squares={look !== "rows"} class:mosaic={look === "mosaic"} bind:this={galleryEl} bind:clientWidth={width}>
  {#if newerLeft && items.length && !loading}<div bind:this={topSentinel} class="sentinel"></div>{/if}
  {#if error}
    <p class="error-box">
      {error}
      <button class="btn quiet small" onclick={() => load(items.length === 0)}>Try again</button>
    </p>
  {/if}

  {#each groups as group (group.key)}
    {@const dayChosen = choosable && group.paths.every((p) => selected.includes(p))}
    <section data-month={group.month}>
      {#if group.monthHead}<h2 class="month">{group.monthHead}</h2>{/if}
      {#if group.label}
        <h3 class="day" class:choosing class:chosen={dayChosen}>
          {#if choosable}
            <button class="daytick" aria-label="{dayChosen ? 'Unchoose' : 'Choose'} the photos of {group.label}" aria-pressed={dayChosen} onclick={() => toggleDay(group.paths)}><Icon name="check" size={13} stroke={2.6} /></button>
          {/if}
          {group.label} <span>{group.paths.length}</span>
        </h3>
      {/if}
      {#each group.rows as row, r (r)}
        <div class="row" data-month={look === "mosaic" ? row.tiles[0]?.item.taken?.slice(0, 7) : undefined} style:height="{row.height}px" style:gap="{gap}px" style:margin-bottom="{gap}px">
          {#each row.tiles as tile (tile.item.path)}
            {@const isChosen = selected.includes(tile.item.path)}
            <div class="tile" data-path={tile.item.path} class:chosen={isChosen} class:choosing={choosing} style:width="{tile.width}px" style:height={tile.y === undefined ? undefined : `${tile.height}px`} style:left={tile.x === undefined ? undefined : `${tile.x}px`} style:top={tile.y === undefined ? undefined : `${tile.y}px`} class:placed={tile.x !== undefined}>
              <button
                class="open"
                aria-pressed={choosing ? isChosen : undefined}
                onclick={() => {
                  if (!choosing) open = tile.index;
                  else toggle(tile.item.path);
                }}
                aria-label="{tile.item.kind === 'video' ? 'Video' : 'Photo'}, {tile.item.taken ? formatDateTime(tile.item.taken) : 'no date'}"
              >
                <img src={thumbUrl(library, tile.item.path, "s", tile.item.rotation)} alt="" loading="lazy" decoding="async" />
              </button>
              {#if choosable}
                <button class="tick" aria-label={isChosen ? "Unchoose" : "Choose"} aria-pressed={isChosen} onclick={() => toggle(tile.item.path)}>{#if isChosen}<Icon name="check" size={14} stroke={2.6} />{/if}</button>
              {/if}
              {#if tile.item.encrypted}<span class="lockmark" title="Encrypted"><Icon name="lock" size={12} stroke={2.2} /></span>{/if}
              {#if tile.item.stackSize}
                <span class="badge count" title="{tile.item.stackSize} versions"><Icon name="stack" size={13} stroke={2} />{tile.item.stackSize}</span>
              {:else if tile.item.kind === "video"}
                <span class="badge"><Icon name="play" size={14} stroke={2.2} /></span>
              {:else if tile.item.pair}
                <span class="badge"><Icon name="live" size={14} stroke={2} /></span>
              {/if}
            </div>
          {/each}
        </div>
      {/each}
    </section>
  {/each}

  {#if search !== undefined && !loading && done && items.length === 0 && !error}
    <p class="none">Nothing looks like that. Try other words: what is in the picture, not when or where.</p>
  {/if}
  {#if loading && shownItems.length === 0}
    <div class="skeletons">
      {#each Array(18) as _, i (i)}<div class="skeleton" style:width="{140 + ((i * 47) % 120)}px"></div>{/each}
    </div>
  {/if}
  <div bind:this={sentinel} class="sentinel"></div>
</div>

{#if showRail}
  <!-- The timeline in brief: each month as tall as its photos are many. Click or drag to go there. -->
  <div
    bind:this={rail}
    bind:clientHeight={railHeight}
    class="rail"
    class:active={hoverY !== null || scrolling}
    style:top="{railTop}px"
    role="slider"
    tabindex="0"
    aria-label="Go to a month"
    aria-valuemin={0}
    aria-valuemax={Math.max(0, marks.length - 1)}
    aria-valuenow={Math.max(0, marks.findIndex((m) => m.month === current))}
    aria-valuetext={current ? monthName(current) : undefined}
    onpointerdown={railDown}
    onpointermove={(e) => (hoverY = railY(e))}
    onpointerup={railUp}
    onpointercancel={() => { dragging = false; hoverY = null; }}
    onpointerleave={() => { if (!dragging) hoverY = null; }}
    onkeydown={railKey}
  >
    {#each dots as y, i (i)}<span class="dot" style:top="{y}px"></span>{/each}
    {#each yearMarks as l (l.year)}<span class="year" style:top="{l.y}px">{l.year}</span>{/each}
    {#if currentMark}
      <span class="now" style:top="{currentMark.top * railHeight}px" style:height="{currentMark.size * railHeight}px"></span>
      {#if hoverY === null && current}<span class="tip now-tip" class:shown={scrolling} style:top="{currentMark.top * railHeight}px">{monthName(current)}</span>{/if}
    {/if}
    {#if hoverY !== null && hoverMark}
      <span class="hoverline" style:top="{hoverY}px"></span>
      <span class="tip shown" style:top="{hoverY}px">{monthName(hoverMark.month)} <small>{plural(hoverMark.count, "photo")}</small></span>
    {/if}
  </div>
{/if}

{#if open !== null && shownItems[open]}
  <Viewer
    {library}
    items={shownItems}
    more={!done}
    bind:index={open}
    {canWrite}
    onClose={() => (open = null)}
    onDeleted={removed}
    onTagged={() => onChange?.()}
    onRotated={() => onChange?.()}
    onStacked={() => {
      load(true);
      onChange?.();
    }}
    onNeedMore={() => !done && load()}
  />
{/if}

<style>
  .tile.chosen img {
    transform: scale(0.9);
    border-radius: 10px;
  }
  .tile img {
    transition: transform 0.15s var(--ease);
  }
  .tick {
    position: absolute;
    top: 8px;
    left: 8px;
    width: 24px;
    height: 24px;
    padding: 0;
    border-radius: 50%;
    border: 2px solid #fff;
    background: rgb(0 0 0 / 0.25);
    color: #fff;
    display: grid;
    place-items: center;
    cursor: pointer;
    opacity: 0;
    transition: opacity 0.15s;
    box-shadow: 0 1px 4px rgb(0 0 0 / 0.3);
  }
  .tile:hover .tick,
  .tick:focus-visible,
  .tile.choosing .tick {
    opacity: 1;
  }
  /* A touch screen has no hover: the circles stay in sight. */
  @media (hover: none) {
    .tick {
      opacity: 0.85;
    }
  }
  .tile.chosen .tick {
    background: var(--accent);
    border-color: var(--accent);
  }
  .none {
    color: var(--muted);
    padding: 24px 0;
  }
  .gallery {
    position: relative;
  }
  section {
    margin-bottom: 18px;
  }
  .day {
    position: sticky;
    top: 0;
    z-index: 2;
    display: flex;
    align-items: center;
    padding: 14px 0 10px;
    font: 600 15px/1.2 var(--body);
    color: var(--ink);
    background: linear-gradient(var(--paper) 70%, transparent);
  }
  .day span {
    color: var(--faint);
    font-weight: 500;
    margin-left: 6px;
  }
  .row {
    display: flex;
  }
  .tile {
    position: relative;
    flex: none;
    height: 100%;
    overflow: hidden;
    border-radius: 6px;
    background: var(--surface-2);
  }
  .open {
    display: block;
    width: 100%;
    height: 100%;
    padding: 0;
    border: 0;
    background: none;
    cursor: zoom-in;
  }
  .tile.choosing .open {
    cursor: pointer;
  }
  .open:focus-visible {
    outline-offset: -3px;
  }
  .tile img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    transition: transform 0.5s var(--ease), filter 0.3s;
  }
  .tile:hover img {
    transform: scale(1.035);
    filter: brightness(1.04);
  }
  .badge {
    position: absolute;
    top: 8px;
    right: 8px;
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    background: rgb(0 0 0 / 0.45);
    color: #fff;
    backdrop-filter: blur(6px);
  }
  .badge.count {
    width: auto;
    padding: 0 8px 0 6px;
    border-radius: 12px;
    display: flex;
    gap: 3px;
    font-size: 12px;
    font-weight: 700;
  }
  .skeletons {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding-top: 44px;
  }
  .skeletons div {
    height: 180px;
    flex-grow: 1;
    border-radius: 6px;
  }
  .sentinel {
    height: 1px;
  }
  /* The rail sits over the page's right edge: the photos end before it. */
  .gallery.with-rail {
    margin-right: 60px;
  }
  .rail {
    position: fixed;
    right: 6px;
    bottom: 16px;
    width: 50px;
    z-index: 5;
    cursor: ns-resize;
    touch-action: none;
    user-select: none;
    border-radius: 10px;
    transition: background 0.2s;
  }
  .rail:hover,
  .rail:focus-visible {
    background: color-mix(in srgb, var(--ink) 4%, transparent);
    outline: none;
  }
  .rail .year {
    position: absolute;
    right: 8px;
    transform: translateY(-1px);
    font: 600 11px/1 var(--mono);
    color: var(--muted);
    pointer-events: none;
  }
  .rail .dot {
    position: absolute;
    right: 22px;
    width: 3px;
    height: 3px;
    border-radius: 50%;
    background: var(--line-strong);
    pointer-events: none;
  }
  /* Where you are: a thumb on the rail's edge, as tall as the month in sight. */
  .rail .now {
    position: absolute;
    right: 0;
    width: 3px;
    min-height: 6px;
    border-radius: 2px;
    background: var(--accent);
    pointer-events: none;
    transition:
      top 0.15s var(--ease),
      height 0.15s var(--ease);
  }
  .rail .hoverline {
    position: absolute;
    right: 4px;
    width: 42px;
    height: 1px;
    background: var(--ink);
    pointer-events: none;
  }
  .rail .tip {
    position: absolute;
    right: 56px;
    transform: translateY(-50%);
    padding: 5px 10px;
    border-radius: 8px;
    background: var(--raised);
    color: var(--ink);
    box-shadow: var(--shadow-sm);
    font: 600 13px/1.2 var(--body);
    white-space: nowrap;
    pointer-events: none;
    opacity: 0;
    transition: opacity 0.2s;
  }
  .rail .tip small {
    color: var(--muted);
    font-weight: 500;
    margin-left: 4px;
  }
  .rail .tip.shown {
    opacity: 1;
  }
  .rail .now-tip {
    border-bottom: 2px solid var(--accent);
    transition:
      opacity 0.2s,
      top 0.15s var(--ease);
  }
  @media (max-width: 700px) {
    .rail {
      display: none;
    }
    .gallery.with-rail {
      margin-right: 0;
    }
  }
  .month {
    margin: 30px 0 2px;
    font: 500 clamp(24px, 3vw, 32px) / 1.1 var(--display);
    letter-spacing: -0.015em;
  }
  section:first-of-type .month {
    margin-top: 6px;
  }
  /* Out of the way until the day is pointed at (or photos are being chosen): then it comes in. */
  .daytick {
    width: 0;
    height: 20px;
    padding: 0;
    margin-right: 0;
    overflow: hidden;
    flex: none;
    border-radius: 50%;
    border: 1.5px solid var(--line-strong);
    background: transparent;
    color: transparent;
    display: inline-grid;
    place-items: center;
    vertical-align: -5px;
    cursor: pointer;
    opacity: 0;
    transition:
      opacity 0.15s,
      width 0.15s var(--ease),
      margin 0.15s var(--ease),
      background 0.15s;
  }
  .day:hover .daytick,
  .day.choosing .daytick,
  .day.chosen .daytick,
  .daytick:focus-visible {
    opacity: 1;
    width: 20px;
    margin-right: 8px;
  }
  .daytick:hover {
    border-color: var(--ink-2);
    color: var(--muted);
  }
  .day.chosen .daytick {
    opacity: 1;
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }
  @media (hover: none) {
    .daytick {
      opacity: 0.85;
      width: 20px;
      margin-right: 8px;
    }
  }
  /* Squares: tight, every photo cut square, as on a phone. */
  .gallery.squares .tile {
    border-radius: 2px;
  }
  .gallery.squares .tile:hover img {
    transform: none;
  }
  .gallery.mosaic .row {
    position: relative;
  }
  .tile.placed {
    position: absolute;
  }
  .lockmark {
    position: absolute;
    left: 6px;
    bottom: 6px;
    display: grid;
    place-items: center;
    width: 20px;
    height: 20px;
    border-radius: 999px;
    background: rgb(0 0 0 / 0.45);
    color: #fff;
  }
</style>
