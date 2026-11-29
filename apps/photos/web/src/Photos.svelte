<script lang="ts">
import { count, Dialog, Empty, get, Icon, type Library, plural, post, put } from "@allod/web-ui";
import { untrack } from "svelte";
import Gallery from "./Gallery.svelte";
import Review from "./Review.svelte";
import { type Summary, tagName, thumbUrl } from "./types.ts";

type View = "timeline" | "albums" | "undated" | "received" | "album" | "tag" | "review" | "search";

let {
  libraries,
  library,
  view = "timeline",
  album,
  tag,
  q = "",
  navigate,
}: {
  libraries: Library[];
  library: Library;
  view?: View;
  album?: string;
  tag?: string;
  /** The search phrase, for the search view. */
  q?: string;
  navigate: (path: string) => void;
} = $props();

let summary: Summary | undefined = $state();
let error = $state("");

async function refresh() {
  const id = library.id;
  try {
    const next = await get<Summary>(`/api/photos/${id}/summary`);
    // A quick switch to another library: the older answer must not win.
    if (id !== library.id) return;
    summary = next;
    error = "";
  } catch (e) {
    if (id === library.id) error = (e as Error).message;
  }
}

$effect(() => {
  void library.id;
  summary = undefined;
  untrack(refresh);
});

const base = $derived(`/photos/${library.id}`);
const total = $derived(
  summary
    ? (summary.areas.library ?? 0) + (summary.areas.undated ?? 0) + (summary.areas.received ?? 0)
    : 0,
);
const canWrite = $derived(library.role !== "read");

// Fixing dates: undated photos chosen, then given the date the user knows.
let choosing = $state(false);
let chosen: string[] = $state([]);
let shown: string[] = $state([]);
let dating = $state(false);
let day = $state("");
let at = $state("");
let dateError = $state("");
let galleryKey = $state(0);
$effect(() => {
  void view;
  void library.id;
  choosing = false;
  chosen = [];
});
async function setDate() {
  dateError = "";
  try {
    await post(`/api/photos/${library.id}/date`, {
      paths: chosen,
      local: at ? `${day}T${at}` : day,
    });
    dating = false;
    choosing = false;
    chosen = [];
    galleryKey++;
    await refresh();
  } catch (e) {
    dateError = (e as Error).message;
  }
}
let draftQ = $state("");
let coverage: { vectors: number; photos: number } | undefined = $state();
$effect(() => {
  // The box shows what is searched for, and empties when leaving the search.
  draftQ = view === "search" ? q : "";
});
const inPlace = $derived(summary?.inPlace);
const albumTitle = (name: string) =>
  summary?.albums.find((a) => a.name === name)?.title ?? name.split("/").at(-1) ?? name;

let scanning = $state(false);
async function scan() {
  scanning = true;
  error = "";
  try {
    await post(`/api/photos/${library.id}/scan`);
    // The scan runs on the server; look again for a while.
    for (let i = 0; i < 40 && scanning; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const jobs = (
        await get<{ jobs: { kind: string; status: string; libraryId: number }[] }>("/api/jobs")
      ).jobs;
      const mine = jobs.find((j) => j.kind === "scan-folder" && j.libraryId === library.id);
      if (!mine || mine.status === "done" || mine.status === "failed") break;
    }
    await refresh();
  } catch (e) {
    error = (e as Error).message;
  } finally {
    scanning = false;
  }
}

let renaming = $state(false);
let draftName = $state("");
// Another album: its own name, not the one being typed.
$effect(() => {
  void album;
  renaming = false;
});
async function rename() {
  if (!album) return;
  try {
    await put(`/api/photos/${library.id}/album-name`, { path: album, name: draftName });
    renaming = false;
    await refresh();
  } catch (e) {
    error = (e as Error).message;
  }
}
</script>

<div class="page">
  <header class="head">
    <div class="titles">
      {#if view === "album" && album}
        <button class="btn quiet small back" onclick={() => navigate(`${base}/albums`)}>
          <Icon name="back" size={16} /> Albums
        </button>
        {#if renaming}
          <form class="rename" onsubmit={(e) => { e.preventDefault(); rename(); }}>
            <!-- svelte-ignore a11y_autofocus -->
            <input class="input" bind:value={draftName} aria-label="Album name" autofocus onkeydown={(e) => e.key === "Escape" && (renaming = false)} />
            <button class="btn small">Save</button>
            <button type="button" class="btn quiet small" onclick={() => (renaming = false)}>Cancel</button>
          </form>
          <p class="subtitle">Only the name in Allod changes; the folder keeps its own.</p>
        {:else}
          <h1 class="title">
            {albumTitle(album)}
            {#if canWrite}<button class="icon-btn" aria-label="Rename the album" title="Rename" onclick={() => { draftName = albumTitle(album); renaming = true; }}><Icon name="edit" size={18} /></button>{/if}
          </h1>
          {#if album.includes("/") || albumTitle(album) !== album.split("/").at(-1)}<p class="subtitle">{inPlace ? "Folder" : "In"} {album}</p>{/if}
        {/if}
      {:else if view === "search"}
        <button class="btn quiet small back" onclick={() => navigate(base)}>
          <Icon name="back" size={16} /> Timeline
        </button>
        <h1 class="title">“{q}”</h1>
        <p class="subtitle">
          {#if coverage && coverage.vectors < coverage.photos}
            Looked through {count(coverage.vectors)} of {plural(coverage.photos, "photo")}; the rest are still to be looked at.
          {:else}&nbsp;{/if}
        </p>
      {:else if view === "tag" && tag}
        <button class="btn quiet small back" onclick={() => navigate(base)}>
          <Icon name="back" size={16} /> Timeline
        </button>
        <h1 class="title">{tagName(tag)}</h1>
        <p class="subtitle">{plural(summary?.tags.find((t) => t.name === tag)?.count ?? 0, "photo")}</p>
      {:else}
        <h1 class="title">Photos</h1>
        <p class="subtitle">
          {#if summary}{plural(total, "photo and video", "photos and videos")}{:else}&nbsp;{/if}
          {#if inPlace}
            <span class="inplace" title="Nothing in it is renamed or moved; imports go to {inPlace.imports}/">
              · read in place from <code>{inPlace.folder}</code>
            </span>
            {#if canWrite}
              <button class="btn quiet small" disabled={scanning} onclick={scan}><Icon name="refresh" size={14} /> {scanning ? "Looking…" : "Look for new files"}</button>
            {/if}
          {/if}
        </p>
      {/if}
    </div>
    <div class="controls">
      <form class="search" role="search" onsubmit={(e) => { e.preventDefault(); if (draftQ.trim()) navigate(`${base}/search?q=${encodeURIComponent(draftQ.trim())}`); }}>
        <Icon name="search" size={16} />
        <input class="input" type="search" bind:value={draftQ} placeholder="Search photos" title="What is in them: a dog on the beach, a red car, a birthday cake" aria-label="Search photos" />
      </form>
      {#if libraries.length > 1}
        <select class="select lib" value={library.id} onchange={(e) => navigate(`/photos/${(e.currentTarget as HTMLSelectElement).value}`)} aria-label="Library">
          {#each libraries as lib (lib.id)}<option value={lib.id}>{lib.name}{lib.ownerId === null ? " (shared)" : ""}</option>{/each}
        </select>
      {/if}
      {#if view !== "album" && view !== "tag" && view !== "search"}
        <div class="tabs" role="tablist">
          <button role="tab" aria-selected={view === "timeline"} onclick={() => navigate(base)}>Timeline</button>
          <button role="tab" aria-selected={view === "albums"} onclick={() => navigate(`${base}/albums`)}>
            Albums {#if summary?.albums.length}<span class="count">{count(summary.albums.length)}</span>{/if}
          </button>
          {#if summary?.areas.undated}
            <button role="tab" aria-selected={view === "undated"} onclick={() => navigate(`${base}/undated`)}>
              Undated <span class="count">{count(summary.areas.undated)}</span>
            </button>
          {/if}
          {#if summary?.questions}
            <button role="tab" aria-selected={view === "review"} onclick={() => navigate(`${base}/review`)}>
              Needs you <span class="count attention">{count(summary.questions)}</span>
            </button>
          {/if}
          {#if summary?.areas.received}
            <button role="tab" aria-selected={view === "received"} onclick={() => navigate(`${base}/received`)}>
              Received <span class="count">{count(summary.areas.received)}</span>
            </button>
          {/if}
        </div>
      {/if}
    </div>
  </header>

  {#if error}<p class="error-box">{error}</p>{/if}

  {#if view === "timeline" && summary && summary.tags.length > 0 && total > 0}
    <nav class="tagbar" aria-label="Tags">
      {#each summary.tags as t (t.name)}
        <button class="chip tagchip" onclick={() => navigate(`${base}/tag/${encodeURIComponent(t.name)}`)}>
          {tagName(t.name)} <span>{count(t.count)}</span>
        </button>
      {/each}
    </nav>
  {/if}

  {#if summary && total === 0 && inPlace}
    <Empty mark="/brand/apps/photos.svg" title="Reading your folder">
      Allod reads <code>{inPlace.folder}</code> as it is: nothing in it is renamed or moved. A big folder takes a
      while the first time; photos show up here once it is done.
      {#snippet actions()}
        {#if canWrite}<button class="btn" disabled={scanning} onclick={scan}><Icon name="refresh" size={18} /> {scanning ? "Looking…" : "Look again"}</button>{/if}
      {/snippet}
    </Empty>
  {:else if summary && total === 0}
    <Empty mark="/brand/apps/photos.svg" title="Your photos will live here">
      Bring them in from a Google Photos Takeout, or upload a folder of exports. Every photo keeps its
      details, and nothing is changed but its name.
      {#snippet actions()}
        {#if canWrite}<button class="btn" onclick={() => navigate(`/import?app=photos&library=${library.id}`)}><Icon name="import" size={18} /> Import photos</button>{/if}
      {/snippet}
    </Empty>
  {:else if view === "review"}
    <Review library={library.id} {canWrite} undated={summary?.areas.undated ?? 0} onChange={refresh} {navigate} />
  {:else if view === "albums"}
    {#if summary && summary.albums.length === 0}
      <Empty title="No albums yet">
        {#if inPlace}Your folders become albums, except ones every camera makes (like DCIM or 2024-05).{:else}Albums from your imports show up here, as folders of links in <code>albums/</code>.{/if}
      </Empty>
    {/if}
    <div class="albums">
      {#each summary?.albums ?? [] as a (a.name)}
        <button class="album" onclick={() => navigate(`${base}/album/${encodeURIComponent(a.name)}`)}>
          <span class="cover">
            {#if a.cover}<img src={thumbUrl(library.id, a.cover)} alt="" loading="lazy" />{/if}
          </span>
          <strong title={a.title ?? a.name}>{a.title ?? a.name.split("/").at(-1)}</strong>
          <small>{plural(a.count, "item")}</small>
        </button>
      {/each}
    </div>
  {:else if summary}
    {#if view === "undated"}
      <div class="note warn">
        <Icon name="undated" />
        <p>
          <strong>These have no trustworthy date.</strong> Their files carried none, and the only time known is when
          they were uploaded or copied. They wait here instead of piling up on one day in your timeline. If you know
          when they were taken, choose them and give them the date.
        </p>
      </div>
      {#if canWrite}
        <div class="choose" class:on={choosing}>
          {#if choosing}
            <strong>{plural(chosen.length, "photo")} chosen</strong>
            <button class="btn quiet small" onclick={() => (chosen = chosen.length === shown.length ? [] : [...shown])}>{chosen.length === shown.length && shown.length ? "None" : "All"}</button>
            <span class="grow"></span>
            <button class="btn ghost small" onclick={() => { choosing = false; chosen = []; }}>Cancel</button>
            <button class="btn small" disabled={chosen.length === 0} onclick={() => { dateError = ""; dating = true; }}><Icon name="undated" size={16} /> Set the date…</button>
          {:else}
            <button class="btn small" onclick={() => (choosing = true)}><Icon name="check" size={16} /> Choose photos to date</button>
          {/if}
        </div>
      {/if}
    {:else if view === "received"}
      <div class="note">
        <Icon name="inbox" />
        <p>
          <strong>Received, not taken.</strong> Images from chats, downloads and the like, kept out of your timeline.
          Your rules for this are in <code>allod.toml</code>.
        </p>
      </div>
    {/if}
    {#key galleryKey}
    <Gallery
      library={library.id}
      selecting={choosing && view === "undated"}
      bind:selected={chosen}
      bind:loaded={shown}
      area={view === "album" || view === "tag" || view === "search" ? undefined : view === "timeline" ? "library" : view}
      album={view === "album" ? album : undefined}
      tag={view === "tag" ? tag : undefined}
      search={view === "search" ? q : undefined}
      onCoverage={(c) => (coverage = c)}
      years={view === "timeline" ? summary.years : []}
      {canWrite}
      onChange={refresh}
    />
    {/key}
  {/if}
</div>

<Dialog bind:open={dating} title="When were they taken?" width={420}>
  <form id="date-form" class="dateform" onsubmit={(e) => { e.preventDefault(); setDate(); }}>
    <p class="muted">{chosen.length === 1 ? "It gets" : `${plural(chosen.length, "photo")} get`} this date and join your timeline. The date is written into the photo's details, marked as yours.</p>
    <label class="field"><span>Day</span><input class="input" type="date" bind:value={day} required max={new Date().toISOString().slice(0, 10)} /></label>
    <label class="field"><span>Time (if you know it)</span><input class="input" type="time" bind:value={at} /></label>
    {#if dateError}<p class="error-box">{dateError}</p>{/if}
  </form>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (dating = false)}>Cancel</button>
    <button class="btn" type="submit" form="date-form" disabled={!day}>Set the date</button>
  {/snippet}
</Dialog>

<style>
  .choose {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin: -4px 0 14px;
  }
  .choose.on {
    position: sticky;
    top: 0;
    z-index: 6;
    padding: 10px 12px;
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--shadow-lg);
  }
  .choose .grow {
    flex: 1;
  }
  .dateform {
    display: grid;
    gap: 12px;
  }
  .search {
    position: relative;
    display: flex;
    align-items: center;
    flex: 1 1 220px;
    max-width: 320px;
    min-width: 0;
  }
  .search :global(svg) {
    position: absolute;
    left: 12px;
    color: var(--muted);
    pointer-events: none;
  }
  .search .input {
    width: 100%;
    padding-left: 36px;
  }
  .inplace code {
    font-size: 12px;
  }
  .titles {
    min-width: 0;
  }
  .subtitle .btn {
    margin-left: 6px;
    vertical-align: middle;
  }
  .rename {
    display: flex;
    gap: 8px;
    align-items: center;
    margin: 4px 0;
  }
  .rename .input {
    font: 500 22px var(--display);
    max-width: 360px;
    min-width: 0;
  }
  .tagbar {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    padding: 0 0 6px;
    scrollbar-width: none;
  }
  .tagchip {
    border: 0;
    cursor: pointer;
    height: 30px;
    padding: 0 12px;
    font-size: 13px;
  }
  .tagchip:hover {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .tagchip span {
    color: var(--muted);
    font-weight: 500;
  }
  .count.attention {
    color: var(--accent);
    font-weight: 700;
  }
  .page {
    padding: 0 clamp(16px, 3vw, 36px) 40px;
  }
  .head {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding: 28px 0 14px;
  }
  .back {
    margin: 0 0 8px -10px;
  }
  .controls {
    display: flex;
    min-width: 0;
    max-width: 100%;
    gap: 10px;
    align-items: center;
    flex-wrap: wrap;
  }
  .lib {
    width: auto;
    height: 38px;
  }
  .note {
    display: flex;
    gap: 14px;
    align-items: flex-start;
    padding: 14px 18px;
    margin: 6px 0 8px;
    border-radius: var(--radius);
    background: var(--surface);
    border: 1px solid var(--line);
    color: var(--ink-2);
  }
  .note.warn {
    background: color-mix(in srgb, var(--warn) 9%, var(--surface));
    border-color: color-mix(in srgb, var(--warn) 25%, transparent);
  }
  .note :global(svg) {
    flex: none;
    margin-top: 2px;
    color: var(--muted);
  }
  .note p {
    margin: 0;
  }
  .albums {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(190px, 100%), 1fr));
    gap: 22px 18px;
    padding-top: 10px;
  }
  .album {
    display: grid;
    /* A long name must not widen the card past its column (it would overlap the next). */
    grid-template-columns: minmax(0, 1fr);
    align-content: start;
    min-width: 0;
    gap: 4px;
    text-align: left;
    padding: 0;
    border: 0;
    background: none;
    cursor: pointer;
  }
  .cover {
    display: block;
    aspect-ratio: 1;
    border-radius: 14px;
    overflow: hidden;
    background: var(--surface-2);
    margin-bottom: 8px;
    box-shadow: var(--shadow);
    transition: transform 0.35s var(--ease), box-shadow 0.35s;
  }
  .cover img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .album:hover .cover {
    transform: translateY(-3px) rotate(-0.6deg);
    box-shadow: var(--shadow-lg);
  }
  .album strong {
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .album small {
    color: var(--muted);
  }
</style>
