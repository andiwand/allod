<script lang="ts">
// "Needs you": what Allod isn't sure of, for the user to decide. Copies of the same picture side
// by side with what tells them apart, and tags a model wasn't sure of. Every answer is written
// into the files, so it's never asked again.
import {
  bytes,
  count,
  Dialog,
  Empty,
  formatDateTime,
  get,
  Icon,
  plural,
  post,
} from "@allod/web-ui";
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

/** From this score on, a photo is ticked already: more likely it fits than not. */
const LIKELY = 0.35;

let questions: Questions | undefined = $state();
let error = $state("");
let busy = $state("");
let tagging = $state(false);
/** The tag being checked, and which of its photos are ticked (they fit). */
let tag = $state("");
let ticked = $state(new Set<string>());
let confirmPick = $state(false);

async function load() {
  const id = library;
  const about = tag;
  try {
    const next = await get<Questions>(
      `/api/photos/${id}/questions${about ? `?tag=${encodeURIComponent(about)}` : ""}`,
    );
    if (id !== library || about !== tag) return;
    questions = next;
    // No tag picked yet, or its questions are all answered: the one with the most.
    if (!next.tagCounts.some((t) => t.tag === about)) {
      const first = next.tagCounts[0]?.tag ?? "";
      if (first !== about) {
        tag = first;
        if (first) return load();
      }
    }
    ticked = new Set(next.tags.filter((t) => (t.score ?? 0) >= LIKELY).map((t) => t.item.path));
  } catch (e) {
    if (id === library) error = (e as Error).message;
  }
}

$effect(() => {
  void library;
  questions = undefined;
  error = "";
  tagging = false;
  tag = "";
  untrack(load);
});

async function send(key: string, body: Record<string, unknown>) {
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

function pickTag(name: string) {
  if (name === tag) return;
  tag = name;
  if (questions) questions = { ...questions, tags: [] };
  load();
}

function toggle(path: string) {
  const next = new Set(ticked);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  ticked = next;
}

const shown = $derived(questions?.tags ?? []);
const yes = $derived(shown.filter((t) => ticked.has(t.item.path)).map((t) => t.item.path));
const no = $derived(shown.filter((t) => !ticked.has(t.item.path)).map((t) => t.item.path));
const tagTotal = $derived(questions?.tagCounts.find((t) => t.tag === tag)?.count ?? 0);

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
  !!questions && questions.duplicateCount === 0 && questions.tagCounts.length === 0,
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
      <h2>The same picture? <span>{count(questions.duplicateCount)}</span></h2>
      {#if canWrite}
        <div class="card bulk">
          <p>
            Pictures taken within two seconds that look alike: often a burst, sometimes a copy.
            {#if questions.duplicateCount > questions.duplicates.length}Below are the first {questions.duplicates.length}.{/if}
          </p>
          <div class="row">
            <button class="btn" disabled={!!busy} onclick={() => send("all", { duplicates: "stack" })}>
              <Icon name="stack" size={18} /> {busy === "all" ? "Keeping them…" : `Keep all ${count(questions.duplicateCount)} as versions`}
            </button>
            {#if questions.suggested}
              <button class="btn ghost" disabled={!!busy} onclick={() => (confirmPick = true)}>
                Keep the better copy where Allod can tell ({count(questions.suggested)})
              </button>
            {/if}
          </div>
          <small>As versions, nothing is deleted: each pair stays together, the better one shown in the gallery, the other a click away. You can still take a version out later.</small>
        </div>
      {/if}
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
                <button class="btn small" disabled={busy === q.key} onclick={() => send(q.key, { duplicate: q.key, keep: side })}>Keep this one</button>
              {/if}
            </div>
          {/each}
          {#if canWrite}
            <div class="both">
              <button class="btn ghost small" disabled={busy === q.key} onclick={() => send(q.key, { duplicate: q.key, keep: "stack" })}>
                <Icon name="stack" size={16} /> Keep both as versions
              </button>
              <button class="btn quiet small" disabled={busy === q.key} onclick={() => send(q.key, { duplicate: q.key, keep: "both" })}>
                They are different pictures
              </button>
              <small>Keeping one moves albums, people and descriptions to it; the other is deleted for good. Versions stay together, one shown in the gallery.</small>
            </div>
          {/if}
        </article>
      {/each}
    </section>
  {/if}

  {#if questions?.tagCounts.length}
    <section>
      <h2>Tags to check <span>optional</span></h2>
      <p class="lede">
        Where the model wasn't sure, a tag isn't given. Checking helps finding by tag; search by words works without it.
      </p>
      <div class="chips" role="tablist">
        {#each questions.tagCounts as t (t.tag)}
          <button role="tab" class="chip" aria-selected={t.tag === tag} onclick={() => pickTag(t.tag)}>
            {tagName(t.tag)} <span>{count(t.count)}</span>
          </button>
        {/each}
      </div>
      {#if tag}
        <div class="card bulk">
          <p>
            <strong>{TAG_QUESTIONS[tag] ?? `Is this “${tagName(tag)}”?`}</strong>
            Tick the ones where it is; the likely ones are ticked already. {#if tagTotal > shown.length}These are {shown.length} of {count(tagTotal)}; the next ones come when you save.{/if}
          </p>
          {#if canWrite}
            <div class="row">
              <button class="btn" disabled={!!busy || shown.length === 0} onclick={() => send("tags", { tag, yes, no })}>
                <Icon name="check" size={18} /> {busy === "tags" ? "Saving…" : `Save: ${count(yes.length)} are, ${count(no.length)} aren't`}
              </button>
              <button class="btn ghost small" onclick={() => (ticked = new Set(shown.map((t) => t.item.path)))}>Tick all</button>
              <button class="btn ghost small" onclick={() => (ticked = new Set())}>Tick none</button>
            </div>
          {/if}
        </div>
        <div class="grid">
          {#each shown as t (t.item.path)}
            {@const on = ticked.has(t.item.path)}
            <button class="pick" class:on aria-pressed={on} disabled={!canWrite} onclick={() => toggle(t.item.path)}>
              <img src={thumbUrl(library, t.item.path, "s", t.item.rotation)} alt="" loading="lazy" />
              <span class="tick"><Icon name={on ? "check" : "close"} size={16} /></span>
            </button>
          {/each}
        </div>
      {/if}
    </section>
  {/if}

  <Dialog bind:open={confirmPick} title="Keep the better copies?">
    <p>
      In {plural(questions?.suggested ?? 0, "pair")} Allod can tell which copy is better (bigger, or with more details).
      It keeps that one and deletes the other for good; albums, people and descriptions move to the one kept.
    </p>
    {#snippet actions()}
      <button class="btn ghost" onclick={() => (confirmPick = false)}>Cancel</button>
      <button class="btn danger" onclick={() => { confirmPick = false; send("all", { duplicates: "suggested" }); }}>Keep the better ones</button>
    {/snippet}
  </Dialog>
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
  .bulk {
    display: grid;
    gap: 10px;
    padding: 16px 18px;
  }
  .bulk p {
    margin: 0;
  }
  .bulk small {
    color: var(--muted);
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .chip {
    height: 30px;
    padding: 0 12px;
    border: 0;
    font-size: 13px;
    cursor: pointer;
    transition: background 0.12s;
  }
  .chip:hover {
    background: color-mix(in srgb, var(--ink) 10%, transparent);
  }
  .chip[aria-selected="true"] {
    background: var(--ink);
    color: var(--surface);
  }
  .chip span {
    font-weight: 500;
    opacity: 0.6;
    font-variant-numeric: tabular-nums;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(130px, 30%), 1fr));
    gap: 8px;
  }
  .pick {
    position: relative;
    padding: 0;
    border: 3px solid transparent;
    border-radius: 12px;
    overflow: hidden;
    background: var(--surface-2);
    cursor: pointer;
  }
  .pick img {
    display: block;
    width: 100%;
    aspect-ratio: 1;
    object-fit: cover;
    opacity: 0.45;
  }
  .pick.on {
    border-color: var(--good);
  }
  .pick.on img {
    opacity: 1;
  }
  .tick {
    position: absolute;
    top: 6px;
    right: 6px;
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    background: var(--surface);
    color: var(--muted);
  }
  .pick.on .tick {
    background: var(--good);
    color: white;
  }
  @media (max-width: 700px) {
    .pair {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
