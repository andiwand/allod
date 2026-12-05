<script lang="ts">
// Where Allod opens: one search across the apps, and what is new in them. The photos taken
// last, the files changed last, the notes written in last; each leads into its app.
import { bytes, formatDateTime, formatDay, get, Icon, qs } from "@allod/web-ui";

let { name = "", navigate }: { name?: string; navigate: (to: string) => void } = $props();

interface Lib {
  id: number;
  name: string;
}
interface Recent {
  photos: { library: Lib; hits: { path: string; taken?: string; rotation?: number }[] }[];
  files: {
    library: Lib;
    hits: { path: string; name: string; size: number; modified: string }[];
    reading: boolean;
  }[];
  notes: {
    library: Lib;
    hits: { path: string; title: string; snippet: string; updated: string }[];
  }[];
}

let draft = $state("");
let recent: Recent | undefined = $state();
let error = $state("");
let input: HTMLInputElement | undefined = $state();

get<Recent>("/api/recent")
  .then((r) => (recent = r))
  .catch((e) => (error = (e as Error).message));

$effect(() => {
  input?.focus();
});

const hour = new Date().getHours();
const greeting =
  hour < 5
    ? "Good night"
    : hour < 12
      ? "Good morning"
      : hour < 18
        ? "Good afternoon"
        : "Good evening";
const many = (list: unknown[]) => list.length > 1;
const parentOf = (p: string) => p.split("/").slice(0, -1).join("/");
const at = (base: string, p: string) =>
  `${base}${p ? `/${p.split("/").map(encodeURIComponent).join("/")}` : ""}`;
const empty = $derived(
  recent !== undefined && !recent.photos.length && !recent.files.length && !recent.notes.length,
);
</script>

<div class="page">
  <h1>{greeting}{name ? `, ${name}` : ""}</h1>
  <form class="box" role="search" onsubmit={(e) => { e.preventDefault(); if (draft.trim()) navigate(`/search${qs({ q: draft.trim() })}`); }}>
    <Icon name="search" size={22} />
    <input bind:this={input} class="input" type="search" bind:value={draft} placeholder="Search photos, mail, messages, notes and files" aria-label="Search" />
    <button class="btn" disabled={!draft.trim()}>Search</button>
  </form>
  <p class="hint">Photos are found by what is in them: “a dog on the beach”, “birthday cake”.</p>

  {#if error}<p class="error-box">{error}</p>{/if}

  {#if !recent && !error}
    <div class="skeleton" style="height: 160px; border-radius: 16px"></div>
  {:else if empty}
    <p class="hint">Nothing here yet. <a href="/import" onclick={(e) => { e.preventDefault(); navigate("/import"); }}>Import</a> photos, mail or chats to begin.</p>
  {:else if recent}
    {#each recent.photos as g (g.library.id)}
      <section>
        <header>
          <h2><img src="/brand/apps/photos.svg" alt="" width="22" height="22" /> Latest photos{#if many(recent.photos)} · {g.library.name}{/if}</h2>
          <button class="btn quiet small" onclick={() => navigate(`/photos/${g.library.id}`)}>All photos <Icon name="right" size={15} /></button>
        </header>
        <div class="thumbs">
          {#each g.hits as p (p.path)}
            <button class="thumb" onclick={() => navigate(`/photos/${g.library.id}`)} aria-label={p.taken ? formatDateTime(p.taken) : "Photo"} title={p.taken ? formatDay(p.taken) : undefined}>
              <img src="/api/photos/{g.library.id}/thumb?size=s&path={encodeURIComponent(p.path)}{p.rotation ? `&r=${p.rotation}` : ''}" alt="" loading="lazy" />
            </button>
          {/each}
        </div>
      </section>
    {/each}

    <div class="cols">
      {#each recent.files as g (g.library.id)}
        <section>
          <header>
            <h2><img src="/brand/apps/files.svg" alt="" width="22" height="22" /> Changed lately{#if many(recent.files) || g.library.name !== "My files"} · {g.library.name}{/if}</h2>
          </header>
          {#if g.reading && !g.hits.length}<p class="hint small">Still reading this folder for the first time.</p>{/if}
          <ul class="list">
            {#each g.hits as f (f.path)}
              <li>
                <button onclick={() => navigate(`${at(`/files/${g.library.id}`, parentOf(f.path))}${qs({ open: f.name })}`)}>
                  <span class="line"><strong><Icon name="file" size={16} /> {f.name}</strong><small>{formatDateTime(f.modified)}</small></span>
                  <span class="sub">{parentOf(f.path) ? `in ${parentOf(f.path)} · ` : ""}{bytes(f.size)}</span>
                </button>
              </li>
            {/each}
          </ul>
        </section>
      {/each}

      {#each recent.notes as g (g.library.id)}
        <section>
          <header>
            <h2><img src="/brand/apps/notes.svg" alt="" width="22" height="22" /> Notes{#if many(recent.notes)} · {g.library.name}{/if}</h2>
            <button class="btn quiet small" onclick={() => navigate(`/notes/${g.library.id}`)}>All notes <Icon name="right" size={15} /></button>
          </header>
          <ul class="list">
            {#each g.hits as n (n.path)}
              <li>
                <button onclick={() => navigate(`/notes/${g.library.id}${qs({ open: n.path })}`)}>
                  <span class="line"><strong>{n.title || "Untitled"}</strong><small>{formatDateTime(n.updated)}</small></span>
                  {#if n.snippet}<span class="sub muted">{n.snippet}</span>{/if}
                </button>
              </li>
            {/each}
          </ul>
        </section>
      {/each}
    </div>
  {/if}
</div>

<style>
  .page {
    max-width: 1040px;
    padding: clamp(28px, 8vh, 72px) clamp(16px, 3vw, 36px) 80px;
  }
  h1 {
    margin: 0 0 18px;
    font: 500 clamp(30px, 4vw, 40px) / 1.1 var(--display);
    letter-spacing: -0.02em;
  }
  .box {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 8px 8px 18px;
    border: 1px solid var(--line);
    border-radius: 18px;
    background: var(--surface);
    color: var(--muted);
    box-shadow: 0 1px 2px rgb(0 0 0 / 0.04), 0 8px 24px rgb(0 0 0 / 0.04);
  }
  .box:focus-within {
    border-color: var(--line-strong);
  }
  .box .input {
    flex: 1;
    min-width: 0;
    border: 0;
    background: none;
    font-size: 19px;
    padding: 10px 0;
    box-shadow: none;
  }
  .hint {
    color: var(--muted);
    margin: 10px 4px 0;
  }
  .small {
    font-size: 13px;
  }
  .skeleton {
    margin-top: 40px;
  }
  section {
    margin-top: 40px;
    min-width: 0;
  }
  section header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    /* Side by side, headers with a button and without line up. */
    min-height: 34px;
    margin-bottom: 12px;
  }
  h2 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    font: 500 20px var(--display);
  }
  .thumbs {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
    gap: 6px;
  }
  .thumb {
    aspect-ratio: 1;
    padding: 0;
    border: 0;
    border-radius: 10px;
    overflow: hidden;
    background: var(--surface);
    cursor: pointer;
  }
  .thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    transition: transform 0.2s;
  }
  .thumb:hover img {
    transform: scale(1.04);
  }
  .cols {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
    column-gap: 36px;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--line);
  }
  .list li {
    border-bottom: 1px solid var(--line);
  }
  .list button {
    display: grid;
    gap: 2px;
    width: 100%;
    padding: 10px 6px;
    border: 0;
    background: none;
    color: var(--ink);
    font: inherit;
    text-align: left;
    cursor: pointer;
    min-width: 0;
  }
  .list button:hover {
    background: var(--hover);
  }
  .line {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    min-width: 0;
  }
  .line strong {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .line small {
    color: var(--muted);
    white-space: nowrap;
  }
  .sub {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
    font-size: 13px;
    color: var(--muted);
  }
</style>
