<script lang="ts">
// "Needs you": what Allod isn't sure of, for the user to decide. Copies of the same picture side
// by side with what tells them apart, and tags a model wasn't sure of. Every answer is written
// into the files, so it's never asked again.
import { bytes, count, Empty, formatDateTime, get, Icon, plural, post } from "@allod/web-ui";
import { untrack } from "svelte";
import { type CopySide, type Questions, TAG_QUESTIONS, tagName, thumbUrl } from "./types.ts";

let {
  library,
  canWrite,
  undated = 0,
  onChange,
  navigate,
}: {
  library: number;
  canWrite: boolean;
  undated?: number;
  onChange: () => void;
  navigate: (path: string) => void;
} = $props();

let questions: Questions | undefined = $state();
let error = $state("");
let busy = $state("");
let tagging = $state(false);

async function load() {
  const id = library;
  try {
    const next = await get<Questions>(`/api/photos/${id}/questions`);
    if (id === library) questions = next;
  } catch (e) {
    if (id === library) error = (e as Error).message;
  }
}

$effect(() => {
  void library;
  questions = undefined;
  error = "";
  tagging = false;
  untrack(load);
});

async function answer(key: string, body: Record<string, unknown>) {
  busy = key;
  error = "";
  try {
    await post(`/api/photos/${library}/answer`, body);
    await load();
    onChange();
  } catch (e) {
    error = (e as Error).message;
  } finally {
    busy = "";
  }
}

async function tagNow() {
  tagging = true;
  try {
    await post(`/api/photos/${library}/tag`);
  } catch (e) {
    error = (e as Error).message;
    tagging = false;
  }
}

const SOURCE_NAMES: Record<string, string> = {
  "google-takeout": "Google Takeout",
  push: "Phone backup",
};
const pixels = (s: CopySide) =>
  s.item.width && s.item.height ? `${s.item.width} × ${s.item.height}` : "size unknown";
const empty = $derived(
  !!questions && questions.duplicates.length === 0 && questions.tags.length === 0,
);
</script>

<div class="review">
  <p class="lede">
    Where Allod isn't sure, it asks instead of guessing. Your answers go into the files, so nothing is asked twice.
  </p>
  {#if error}<p class="error-box">{error}</p>{/if}

  {#if undated > 0}
    <button class="card banner" onclick={() => navigate(`/photos/${library}/undated`)}>
      <Icon name="undated" />
      <span><strong>{plural(undated, "photo")} without a trustworthy date</strong><small>They wait in Undated, out of your timeline.</small></span>
      <Icon name="right" />
    </button>
  {/if}

  {#if questions === undefined}
    <div class="skeleton" style="height: 240px; border-radius: 16px"></div>
  {:else if empty}
    <Empty title="Nothing to decide">
      Allod has no questions right now. New ones come with imports, and with tags once they are looked for.
      {#snippet actions()}
        {#if canWrite}<button class="btn ghost" onclick={tagNow} disabled={tagging}><Icon name="refresh" size={18} /> {tagging ? "Looking at photos…" : "Look at photos now"}</button>{/if}
      {/snippet}
    </Empty>
  {/if}

  {#if questions?.duplicates.length}
    <section>
      <h2>The same picture? <span>{count(questions.duplicates.length)}</span></h2>
      {#each questions.duplicates as q (q.key)}
        <article class="card pair">
          {#each [["a", q.a], ["b", q.b]] as const as [side, copy] (side)}
            <div class="copy" class:suggested={q.suggest === side}>
              <img src={thumbUrl(library, copy.item.path, "l", copy.item.rotation)} alt="" loading="lazy" />
              {#if q.suggest === side}<span class="chip accent badge">Looks better</span>{/if}
              <div class="facts">
                <strong>{pixels(copy)} · {bytes(copy.bytes)}</strong>
                <small>{copy.device ?? "No camera details"}</small>
                <small>{copy.item.taken ? formatDateTime(copy.item.taken) : "No date"}</small>
                <small>{copy.originalName ?? ""}{copy.sources.length ? ` · from ${copy.sources.map((s) => SOURCE_NAMES[s] ?? s).join(", ")}` : ""}</small>
              </div>
              {#if canWrite}
                <button class="btn small" disabled={busy === q.key} onclick={() => answer(q.key, { duplicate: q.key, keep: side })}>Keep this one</button>
              {/if}
            </div>
          {/each}
          {#if canWrite}
            <div class="both">
              <button class="btn ghost small" disabled={busy === q.key} onclick={() => answer(q.key, { duplicate: q.key, keep: "stack" })}>
                <Icon name="stack" size={16} /> Keep both as versions
              </button>
              <button class="btn quiet small" disabled={busy === q.key} onclick={() => answer(q.key, { duplicate: q.key, keep: "both" })}>
                They are different pictures
              </button>
              <small>Keeping one moves albums, people and descriptions to it; the other is deleted for good. Versions stay together, one shown in the gallery.</small>
            </div>
          {/if}
        </article>
      {/each}
    </section>
  {/if}

  {#if questions?.tags.length}
    <section>
      <h2>Tags to check <span>{count(questions.tags.length)}</span></h2>
      <div class="tags">
        {#each questions.tags as t (t.item.path)}
          <article class="card tagq">
            <img src={thumbUrl(library, t.item.path, "s", t.item.rotation)} alt="" loading="lazy" />
            <div class="asks">
              {#each t.asks as tag (tag)}
                {@const key = `${t.item.path}:${tag}`}
                <div class="ask">
                  <span>{TAG_QUESTIONS[tag] ?? `Is this “${tagName(tag)}”?`}</span>
                  {#if canWrite}
                    <span class="yn">
                      <button class="icon-btn yes" disabled={busy === key} aria-label="Yes, {tagName(tag)}" onclick={() => answer(key, { path: t.item.path, tag, fits: true })}><Icon name="check" size={18} /></button>
                      <button class="icon-btn no" disabled={busy === key} aria-label="No, not {tagName(tag)}" onclick={() => answer(key, { path: t.item.path, tag, fits: false })}><Icon name="close" size={18} /></button>
                    </span>
                  {/if}
                </div>
              {/each}
            </div>
          </article>
        {/each}
      </div>
    </section>
  {/if}
</div>

<style>
  .review {
    display: grid;
    gap: 22px;
    padding-top: 6px;
    max-width: 1100px;
  }
  .lede {
    margin: 0;
    color: var(--muted);
  }
  .banner {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 14px 18px;
    text-align: left;
    cursor: pointer;
    color: var(--ink);
    background: color-mix(in srgb, var(--warn) 8%, var(--surface));
  }
  .banner span {
    flex: 1;
    display: grid;
  }
  .banner small {
    color: var(--muted);
  }
  section {
    display: grid;
    gap: 14px;
  }
  h2 {
    font: 500 22px var(--display);
  }
  h2 span {
    font: 600 14px var(--body);
    color: var(--muted);
    margin-left: 6px;
  }
  .pair {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 18px;
    padding: 18px;
  }
  .copy {
    margin: 0;
    display: grid;
    gap: 10px;
    position: relative;
    justify-items: start;
  }
  .copy img {
    width: 100%;
    aspect-ratio: 4 / 3;
    object-fit: contain;
    background: var(--surface-2);
    border-radius: 12px;
    border: 2px solid transparent;
  }
  .copy.suggested img {
    border-color: var(--accent);
  }
  .badge {
    position: absolute;
    top: 10px;
    left: 10px;
  }
  .facts {
    display: grid;
    gap: 2px;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .facts small {
    color: var(--muted);
  }
  .both {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    gap: 14px;
    flex-wrap: wrap;
    padding-top: 6px;
    border-top: 1px solid var(--line);
  }
  .both small {
    color: var(--muted);
  }
  .tags {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(260px, 100%), 1fr));
    gap: 14px;
  }
  .tagq {
    overflow: hidden;
  }
  .tagq img {
    display: block;
    width: 100%;
    aspect-ratio: 4 / 3;
    object-fit: cover;
    background: var(--surface-2);
  }
  .asks {
    padding: 10px 12px 12px;
    display: grid;
    gap: 6px;
  }
  .ask {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .yn {
    display: flex;
    gap: 2px;
  }
  .yes:hover {
    color: var(--good);
  }
  .no:hover {
    color: var(--bad);
  }
  @media (max-width: 700px) {
    .pair {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
