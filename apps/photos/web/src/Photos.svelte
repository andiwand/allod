<script lang="ts">
import { count, Empty, get, Icon, type Library, plural } from "@allod/web-ui";
import { untrack } from "svelte";
import Gallery from "./Gallery.svelte";
import Review from "./Review.svelte";
import { type Summary, tagName, thumbUrl } from "./types.ts";

type View = "timeline" | "albums" | "undated" | "received" | "album" | "tag" | "review";

let {
  libraries,
  library,
  view = "timeline",
  album,
  tag,
  navigate,
}: {
  libraries: Library[];
  library: Library;
  view?: View;
  album?: string;
  tag?: string;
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
</script>

<div class="page">
  <header class="head">
    <div class="titles">
      {#if view === "album" && album}
        <button class="btn quiet small back" onclick={() => navigate(`${base}/albums`)}>
          <Icon name="back" size={16} /> Albums
        </button>
        <h1 class="title">{album.split("/").at(-1)}</h1>
        {#if album.includes("/")}<p class="subtitle">{album}</p>{/if}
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
        </p>
      {/if}
    </div>
    <div class="controls">
      {#if libraries.length > 1}
        <select class="select lib" value={library.id} onchange={(e) => navigate(`/photos/${(e.currentTarget as HTMLSelectElement).value}`)} aria-label="Library">
          {#each libraries as lib (lib.id)}<option value={lib.id}>{lib.name}{lib.ownerId === null ? " (shared)" : ""}</option>{/each}
        </select>
      {/if}
      {#if view !== "album" && view !== "tag"}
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

  {#if summary && total === 0}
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
      <Empty title="No albums yet">Albums from your imports show up here, as folders of links in <code>albums/</code>.</Empty>
    {/if}
    <div class="albums">
      {#each summary?.albums ?? [] as a (a.name)}
        <button class="album" onclick={() => navigate(`${base}/album/${encodeURIComponent(a.name)}`)}>
          <span class="cover">
            {#if a.cover}<img src={thumbUrl(library.id, a.cover)} alt="" loading="lazy" />{/if}
          </span>
          <strong>{a.name.split("/").at(-1)}</strong>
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
          they were uploaded or copied. They wait here instead of piling up on one day in your timeline.
        </p>
      </div>
    {:else if view === "received"}
      <div class="note">
        <Icon name="inbox" />
        <p>
          <strong>Received, not taken.</strong> Images from chats, downloads and the like, kept out of your timeline.
          Your rules for this are in <code>allod.toml</code>.
        </p>
      </div>
    {/if}
    <Gallery
      library={library.id}
      area={view === "album" || view === "tag" ? undefined : view === "timeline" ? "library" : view}
      album={view === "album" ? album : undefined}
      tag={view === "tag" ? tag : undefined}
      years={view === "timeline" ? summary.years : []}
      {canWrite}
      onChange={refresh}
    />
  {/if}
</div>

<style>
  .tagbar {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    padding: 0 54px 6px 0;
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
    margin: 6px 54px 8px 0;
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
    grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
    gap: 22px 18px;
    padding-top: 10px;
  }
  .album {
    display: grid;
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
  .album small {
    color: var(--muted);
  }
</style>
