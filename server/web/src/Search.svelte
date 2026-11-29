<script lang="ts">
// One search across the apps: photos (what is in them, album names), mail, messages and files
// (names and what documents say). Each app shows a few of its best and leads to more.
import { bytes, formatDateTime, get, Icon, plural, qs } from "@allod/web-ui";
import { untrack } from "svelte";

let { q = "", navigate }: { q?: string; navigate: (to: string) => void } = $props();

interface Lib {
  id: number;
  name: string;
}
interface PhotoHit {
  path: string;
  taken?: string;
  kind: string;
}
interface Album {
  name: string;
  title: string;
  cover: string;
  count: number;
}
interface MailHit {
  uid: string;
  from: { name: string; address: string } | null;
  subject: string;
  date: string | null;
  snippet: string;
}
interface MessageHit {
  folder: string;
  title: string;
  message: { time?: string; text?: string; from?: string; sender?: string };
}
interface FileHit {
  path: string;
  name: string;
  dir: boolean;
  size: number;
  modified: string;
  snippet?: string;
}
interface Results {
  q: string;
  photos: { library: Lib; hits: PhotoHit[]; albums: Album[] }[];
  mail: { library: Lib; hits: MailHit[] }[];
  messages: { library: Lib; hits: MessageHit[] }[];
  files: { library: Lib; hits: FileHit[]; reading: boolean }[];
  notes: {
    library: Lib;
    hits: { path: string; title: string; snippet: string; updated: string }[];
  }[];
  calendar: {
    library: Lib;
    hits: { uid: string; summary: string; start: string; allDay: boolean; location?: string }[];
  }[];
  contacts: {
    library: Lib;
    hits: {
      name: string;
      fullName: string;
      org?: string;
      emails: { value: string }[];
      phones: { value: string }[];
    }[];
  }[];
}

let draft = $state("");
let results: Results | undefined = $state();
let loading = $state(false);
let error = $state("");
let input: HTMLInputElement | undefined = $state();

$effect(() => {
  const query = q;
  draft = query;
  untrack(() => run(query));
});
$effect(() => {
  input?.focus();
});

async function run(query: string) {
  results = undefined;
  error = "";
  if (!query.trim()) return;
  loading = true;
  try {
    const r = await get<Results>(`/api/search${qs({ q: query })}`);
    if (query === q) results = r;
  } catch (e) {
    error = (e as Error).message;
  } finally {
    loading = false;
  }
}

const total = $derived(
  results
    ? results.photos.reduce((n, g) => n + g.hits.length + g.albums.length, 0) +
        results.mail.reduce((n, g) => n + g.hits.length, 0) +
        results.messages.reduce((n, g) => n + g.hits.length, 0) +
        results.files.reduce((n, g) => n + g.hits.length, 0) +
        results.notes.reduce((n, g) => n + g.hits.length, 0) +
        results.calendar.reduce((n, g) => n + g.hits.length, 0) +
        results.contacts.reduce((n, g) => n + g.hits.length, 0)
    : 0,
);
const many = (list: unknown[]) => list.length > 1;
const parentOf = (p: string) => p.split("/").slice(0, -1).join("/");
const at = (base: string, p: string) =>
  `${base}${p ? `/${p.split("/").map(encodeURIComponent).join("/")}` : ""}`;
/** Words found in a snippet, «like this», as marked text. */
const marked = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/«/g, "<mark>").replace(/»/g, "</mark>");
</script>

<div class="page">
  <form class="box" role="search" onsubmit={(e) => { e.preventDefault(); if (draft.trim()) navigate(`/search${qs({ q: draft.trim() })}`); }}>
    <Icon name="search" size={20} />
    <input bind:this={input} class="input" type="search" bind:value={draft} placeholder="Search photos, mail, messages, notes and files" aria-label="Search" />
    <button class="btn" disabled={!draft.trim()}>Search</button>
  </form>

  {#if error}<p class="error-box">{error}</p>{/if}

  {#if !q.trim()}
    <p class="hint">
      Words find mail, messages, file names and what documents say. Photos are found by what is in them:
      “a dog on the beach”, “birthday cake”. Album names count too.
    </p>
  {:else if loading}
    <div class="skeleton" style="height: 220px; border-radius: 16px"></div>
  {:else if results && total === 0 && !results.files.some((f) => f.reading)}
    <p class="hint">Nothing found for “{q}”. Try other words, or fewer.</p>
  {:else if results}
    {#each results.photos as g (g.library.id)}
      <section>
        <header>
          <h2><img src="/brand/apps/photos.svg" alt="" width="22" height="22" /> Photos{#if many(results.photos)} · {g.library.name}{/if}</h2>
          {#if g.hits.length}<button class="btn quiet small" onclick={() => navigate(`/photos/${g.library.id}/search${qs({ q })}`)}>See all <Icon name="right" size={15} /></button>{/if}
        </header>
        {#if g.albums.length}
          <div class="albums">
            {#each g.albums as a (a.name)}
              <button class="album" onclick={() => navigate(`/photos/${g.library.id}/album/${encodeURIComponent(a.name)}`)}>
                {#if a.cover}<img src="/api/photos/{g.library.id}/thumb?size=s&path={encodeURIComponent(a.cover)}" alt="" loading="lazy" />{/if}
                <span><strong>{a.title}</strong><small>{plural(a.count, "item")}</small></span>
              </button>
            {/each}
          </div>
        {/if}
        {#if g.hits.length}
          <div class="thumbs">
            {#each g.hits.slice(0, 12) as p (p.path)}
              <button class="thumb" onclick={() => navigate(`/photos/${g.library.id}/search${qs({ q })}`)} aria-label={p.taken ? formatDateTime(p.taken) : "Photo"}>
                <img src="/api/photos/{g.library.id}/thumb?size=s&path={encodeURIComponent(p.path)}" alt="" loading="lazy" />
              </button>
            {/each}
          </div>
        {/if}
      </section>
    {/each}

    {#each results.mail as g (g.library.id)}
      <section>
        <header>
          <h2><img src="/brand/apps/mail.svg" alt="" width="22" height="22" /> Mail{#if many(results.mail)} · {g.library.name}{/if}</h2>
        </header>
        <ul class="list">
          {#each g.hits as m (m.uid)}
            <li>
              <button onclick={() => navigate(`/mail/${g.library.id}${qs({ m: m.uid })}`)}>
                <span class="line"><strong>{m.from?.name || m.from?.address || "Unknown"}</strong>{#if m.date}<small>{formatDateTime(m.date)}</small>{/if}</span>
                <span class="sub">{m.subject || "(no subject)"}</span>
                {#if m.snippet}<span class="snip">{m.snippet}</span>{/if}
              </button>
            </li>
          {/each}
        </ul>
      </section>
    {/each}

    {#each results.messages as g (g.library.id)}
      <section>
        <header>
          <h2><img src="/brand/apps/messages.svg" alt="" width="22" height="22" /> Messages{#if many(results.messages)} · {g.library.name}{/if}</h2>
        </header>
        <ul class="list">
          {#each g.hits as h, i (i)}
            <li>
              <button onclick={() => navigate(`/messages/${g.library.id}${qs({ c: h.folder, at: h.message.time })}`)}>
                <span class="line"><strong>{h.title}</strong>{#if h.message.time}<small>{formatDateTime(h.message.time)}</small>{/if}</span>
                <span class="snip">{#if h.message.from || h.message.sender}<b>{h.message.from ?? h.message.sender}:</b> {/if}{h.message.text ?? ""}</span>
              </button>
            </li>
          {/each}
        </ul>
      </section>
    {/each}

    {#each results.contacts as g (g.library.id)}
      <section>
        <header><h2><img src="/brand/apps/contacts.svg" alt="" width="22" height="22" /> Contacts</h2></header>
        <ul class="list">
          {#each g.hits as c (c.name)}
            <li>
              <button onclick={() => navigate(`/contacts/${g.library.id}`)}>
                <span class="line"><strong>{c.fullName}</strong>{#if c.org}<small>{c.org}</small>{/if}</span>
                <span class="snip">{[c.emails[0]?.value, c.phones[0]?.value].filter(Boolean).join(" · ")}</span>
              </button>
            </li>
          {/each}
        </ul>
      </section>
    {/each}

    {#each results.calendar as g (g.library.id)}
      <section>
        <header><h2><img src="/brand/apps/calendar.svg" alt="" width="22" height="22" /> Calendar</h2></header>
        <ul class="list">
          {#each g.hits as e (e.uid)}
            <li>
              <button onclick={() => navigate(`/calendar/${g.library.id}`)}>
                <span class="line"><strong>{e.summary}</strong><small>{e.allDay ? new Date(`${e.start}T12:00`).toLocaleDateString() : formatDateTime(e.start)}</small></span>
                {#if e.location}<span class="snip">{e.location}</span>{/if}
              </button>
            </li>
          {/each}
        </ul>
      </section>
    {/each}

    {#each results.notes as g (g.library.id)}
      <section>
        <header>
          <h2><img src="/brand/apps/notes.svg" alt="" width="22" height="22" /> Notes{#if many(results.notes)} · {g.library.name}{/if}</h2>
        </header>
        <ul class="list">
          {#each g.hits as n (n.path)}
            <li>
              <button onclick={() => navigate(`/notes/${g.library.id}${qs({ open: n.path })}`)}>
                <span class="line"><strong>{n.title}</strong><small>{formatDateTime(n.updated)}</small></span>
                {#if n.snippet}<span class="snip">{n.snippet}</span>{/if}
              </button>
            </li>
          {/each}
        </ul>
      </section>
    {/each}

    {#each results.files as g (g.library.id)}
      <section>
        <header>
          <h2><img src="/brand/apps/files.svg" alt="" width="22" height="22" /> Files{#if many(results.files) || g.library.name !== "My files"} · {g.library.name}{/if}</h2>
        </header>
        {#if g.reading}<p class="hint small">Still reading this folder for the first time; more shows up in a moment.</p>{/if}
        <ul class="list">
          {#each g.hits as f (f.path)}
            <li>
              <button onclick={() => navigate(at(`/files/${g.library.id}`, f.dir ? f.path : parentOf(f.path)))}>
                <span class="line"><strong><Icon name={f.dir ? "folder" : "file"} size={16} /> {f.name}</strong><small>{f.dir ? "" : bytes(f.size)}</small></span>
                {#if parentOf(f.path)}<span class="sub">in {parentOf(f.path)}</span>{/if}
                <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                {#if f.snippet}<span class="snip">{@html marked(f.snippet)}</span>{/if}
              </button>
            </li>
          {/each}
        </ul>
      </section>
    {/each}
  {/if}
</div>

<style>
  .page {
    max-width: 920px;
    padding: 28px clamp(16px, 3vw, 36px) 80px;
  }
  .box {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 6px 6px 14px;
    border: 1px solid var(--line);
    border-radius: 14px;
    background: var(--surface);
    color: var(--muted);
    margin-bottom: 22px;
  }
  .box .input {
    flex: 1;
    min-width: 0;
    border: 0;
    background: none;
    font-size: 17px;
    padding: 8px 0;
    box-shadow: none;
  }
  .hint {
    color: var(--muted);
    max-width: 560px;
  }
  .small {
    font-size: 13px;
  }
  section {
    margin-bottom: 30px;
  }
  section header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 10px;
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
    grid-template-columns: repeat(auto-fill, minmax(104px, 1fr));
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
  }
  .albums {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 10px;
  }
  .album {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 12px 6px 6px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--surface);
    color: var(--ink);
    cursor: pointer;
    font: inherit;
    text-align: left;
  }
  .album img {
    width: 40px;
    height: 40px;
    border-radius: 8px;
    object-fit: cover;
  }
  .album span {
    display: grid;
  }
  .album small {
    color: var(--muted);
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
  }
  .line small {
    color: var(--muted);
    white-space: nowrap;
  }
  .sub,
  .snip {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .sub {
    font-size: 14px;
  }
  .snip {
    color: var(--muted);
    font-size: 13px;
  }
  .snip :global(mark) {
    background: var(--accent-soft);
    color: var(--ink);
    border-radius: 3px;
    padding: 0 2px;
  }
</style>
