<script lang="ts">
// What "All files" shows and how it is sorted: words, a kind, labels.

import { count, Icon } from "@allod/web-ui";
import { hasLabel, KINDS, type Kind, type LabelCount, SORTS, type Sort } from "./all.ts";

let {
  words = $bindable(""),
  kind = $bindable(""),
  sort = $bindable("modified"),
  labels,
  wanted,
  onLabel,
}: {
  words?: string;
  kind?: Kind | "";
  sort?: Sort;
  labels: LabelCount[];
  wanted: string[];
  onLabel: (label: string) => void;
} = $props();

const FEW = 12;
let every = $state(false);
/** Those chosen always show, also one no file has any more. */
const shown = $derived([
  ...wanted.map((w) => labels.find((l) => hasLabel([l.name], w)) ?? { name: w, count: 0 }),
  ...labels.filter((l) => !hasLabel(wanted, l.name)).slice(0, every ? undefined : FEW),
]);
const more = $derived(labels.length - FEW);
</script>

<div class="finder">
  <label class="search">
    <Icon name="search" size={16} />
    <input class="input" type="search" bind:value={words} placeholder="Find in all files" aria-label="Find in all files" />
  </label>
  <select class="select" bind:value={kind} aria-label="Kind of file">
    <option value="">Every kind</option>
    {#each KINDS as k (k.id)}<option value={k.id}>{k.label}</option>{/each}
  </select>
  <select class="select" bind:value={sort} aria-label="Sort by">
    {#each SORTS as s (s.id)}<option value={s.id}>{s.label}</option>{/each}
  </select>
</div>
{#if shown.length}
  <nav class="labels" aria-label="Labels">
    {#each shown as l (l.name)}
      {@const on = hasLabel(wanted, l.name)}
      <button class="chip pick" class:on aria-pressed={on} onclick={() => onLabel(l.name)}>
        <Icon name={on ? "close" : "tag"} size={13} />{l.name}<span>{count(l.count)}</span>
      </button>
    {/each}
    {#if more > 0}
      <button class="chip pick" onclick={() => (every = !every)}>{every ? "Fewer" : `${count(more)} more`}</button>
    {/if}
  </nav>
{/if}

<style>
  .finder {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 12px;
  }
  .search {
    flex: 1 1 220px;
    position: relative;
    display: flex;
    align-items: center;
    color: var(--muted);
  }
  .search :global(svg) {
    position: absolute;
    left: 12px;
    pointer-events: none;
  }
  .search .input {
    padding-left: 36px;
  }
  .select {
    width: auto;
    flex: 0 1 auto;
  }
  @media (max-width: 600px) {
    .search {
      flex-basis: 100%;
    }
    .select {
      flex: 1;
    }
  }
  .labels {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 14px;
  }
  .pick {
    height: 28px;
    border: 1px solid var(--line);
    background: var(--surface);
    cursor: pointer;
    max-width: 100%;
  }
  .pick:hover {
    background: var(--hover);
  }
  .pick.on {
    background: var(--accent-soft);
    border-color: var(--accent);
    color: var(--accent);
  }
  .pick span {
    opacity: 0.6;
    font-weight: 500;
  }
</style>
