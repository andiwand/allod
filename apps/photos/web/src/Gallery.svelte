<script lang="ts">
// A timeline of photos and videos: grouped by day, justified rows, more as you scroll.
import { formatDateTime, formatDay, get, Icon, plural, qs } from "@allod/web-ui";
import { tick, untrack } from "svelte";
import { encrypted, encryptedFor, encryptedMatches } from "./encrypted.svelte.ts";
import { justify, type Row } from "./layout.ts";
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
  years = [],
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
  years?: { year: number; count: number }[];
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

// Group by day, then justify each day.
const target = $derived(width < 600 ? 120 : width < 1100 ? 180 : 220);
const groups = $derived.by(() => {
  const out: { key: string; label: string; rows: Row[]; count: number }[] = [];
  if (width === 0) return out;
  let current:
    | {
        key: string;
        day: string;
        label: string;
        entries: { item: GalleryItem; index: number }[];
      }
    | undefined;
  const flush = () => {
    if (current) {
      out.push({
        key: current.key,
        label: current.label,
        rows: justify(current.entries, width, target, 4),
        count: current.entries.length,
      });
    }
  };
  shownItems.forEach((item, index) => {
    const day = item.taken ? item.taken.slice(0, 10) : "none";
    if (current?.day !== day) {
      flush();
      // A day can come back (times from other time zones sort between): the key stays unique.
      current = {
        key: `${day}@${index}`,
        day,
        label: item.taken ? formatDay(item.taken) : "No date",
        entries: [],
      };
    }
    current.entries.push({ item, index });
  });
  flush();
  return out;
});

function jump(year: number) {
  items = [];
  done = false;
  // From the end of that year back; newer ones load above as you scroll up.
  load(true, Date.UTC(year + 1, 0, 1, 12));
  window.scrollTo({ top: 0 });
}

/** The years on the right, to jump to; the photos make room for them. */
const showYears = $derived(years.length > 1 && !album && (area ?? "library") === "library");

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

<div class="gallery" class:with-years={showYears} bind:clientWidth={width}>
  {#if newerLeft && items.length && !loading}<div bind:this={topSentinel} class="sentinel"></div>{/if}
  {#if error}
    <p class="error-box">
      {error}
      <button class="btn quiet small" onclick={() => load(items.length === 0)}>Try again</button>
    </p>
  {/if}

  {#each groups as group (group.key)}
    <section>
      <h3 class="day">{group.label} <span>{group.count}</span></h3>
      {#each group.rows as row, r (r)}
        <div class="row" style:height="{row.height}px">
          {#each row.tiles as tile (tile.item.path)}
            {@const isChosen = selected.includes(tile.item.path)}
            <div class="tile" data-path={tile.item.path} class:chosen={isChosen} class:choosing={choosing} style:width="{tile.width}px">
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

{#if showYears}
  <nav class="years" aria-label="Years">
    {#each years as y (y.year)}
      <button onclick={() => jump(y.year)} title={plural(y.count, "photo")}>{y.year}</button>
    {/each}
  </nav>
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
    padding: 14px 0 10px;
    font: 600 14px/1.2 var(--body);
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
    gap: 4px;
    margin-bottom: 4px;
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
  .years {
    position: fixed;
    right: 14px;
    top: 50%;
    transform: translateY(-50%);
    display: flex;
    flex-direction: column;
    gap: 2px;
    z-index: 5;
    max-height: 70vh;
    overflow: auto;
  }
  .years button {
    border: 0;
    background: transparent;
    color: var(--muted);
    font: 600 11.5px var(--mono);
    padding: 4px 8px;
    border-radius: 6px;
    cursor: pointer;
    text-align: right;
  }
  .years button:hover {
    color: var(--accent);
    background: var(--accent-soft);
  }
  /* The years sit over the page's right edge: the photos end before them. */
  .gallery.with-years {
    margin-right: 52px;
  }
  @media (max-width: 700px) {
    .years {
      display: none;
    }
    .gallery.with-years {
      margin-right: 0;
    }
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
