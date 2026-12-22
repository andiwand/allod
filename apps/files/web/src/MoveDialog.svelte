<script lang="ts">
// Where something goes: into a folder, into none ("Unsorted"), or back where it was released from.

import type { NameLine } from "@allod/seal";
import { Dialog, get, Icon, plural, qs } from "@allod/web-ui";
import { untrack } from "svelte";
import { isLoose, LOOSE_FOLDER, ownFolders } from "./loose.ts";

interface Item {
  name: string;
  path: string;
  dir: boolean;
  encrypted?: NameLine;
  from?: string;
  extra?: boolean;
}

let {
  items,
  place,
  placeName,
  loose,
  label,
  reveal,
  whence,
  here,
  onMove,
  onAdd,
  onRelease,
  onPutBack,
  onClose,
}: {
  items: Item[];
  place: number;
  placeName: string;
  /** Things can be in no folder here (not in someone's photos, or a share). */
  loose: boolean;
  label: (e: Item) => string;
  /** Opens encrypted names, as far as they can be. */
  reveal: (lines: (NameLine | undefined)[]) => Promise<unknown>;
  /** A path to show of where something was. */
  whence: (from: string) => string;
  /** The folder they are shown in. */
  here: string | undefined;
  onMove: (to: string) => void;
  /** Into a folder too, besides where they are (`where`: its name). */
  onAdd: (to: string, where: string) => void;
  onRelease: (options: { apart?: boolean; label?: string }) => void;
  onPutBack: () => void;
  onClose: () => void;
} = $props();

const parentOf = (p: string) => p.split("/").slice(0, -1).join("/");
const first = $derived(items[0] as Item);
let to = $state("");
let dirs: Item[] | undefined = $state();
let names: string[] = $state([]);
let error = $state("");
let named = $state(true);

async function browse(path: string, above: string[]) {
  to = path;
  names = above;
  dirs = undefined;
  error = "";
  try {
    const res = await get<{ entries: Item[] }>(`/api/files/${place}/list${qs({ path })}`);
    const list = res.entries.filter(
      (e) => e.dir && !e.extra && !(loose && e.path === LOOSE_FOLDER),
    );
    await reveal(list.map((e) => e.encrypted));
    if (to === path) dirs = list;
  } catch (e) {
    error = (e as Error).message;
    dirs = [];
  }
}
// Begins at the top: what is moved is seldom going somewhere near.
$effect(() => {
  untrack(() => browse("", []));
});

/** Not where they are already, a folder not into itself, and a file not beside the folders. */
const canMove = $derived(
  items.every(
    (e) =>
      to !== e.path &&
      !to.startsWith(`${e.path}/`) &&
      to !== parentOf(e.path) &&
      !(loose && !to && !e.dir),
  ),
);
/** Also here: in a folder of the user's that they aren't in yet. */
const canAdd = $derived(canMove && (to !== "" || items.every((e) => e.dir)) && to !== here);
const inFolder = $derived(loose && items.some((e) => e.extra || !isLoose(e)));
const whole = $derived(items.every((e) => e.dir && !e.encrypted && !e.extra));
const back = $derived(items.every((e) => e.from && !e.extra));
/** Only shown in this folder: they stay where they really are. */
const extra = $derived(items.every((e) => e.extra));
const it = $derived(items.length === 1 ? "it" : "them");
</script>

<Dialog bind:open={() => true, (v) => !v && onClose()} title="Move to…" width={460}>
  <p class="where">Where should <strong>{items.length === 1 ? label(first) : plural(items.length, "thing")}</strong> go?</p>
  {#if back || inFolder || (loose && whole)}
    <ul class="ways">
      {#if back}
        <li>
          <button class="dir" onclick={onPutBack}><Icon name="undo" size={18} /><span>Back where {items.length === 1 ? "it was" : "they were"}{#if items.length === 1 && first.from}<small>{whence(parentOf(first.from)) || placeName}</small>{/if}</span></button>
        </li>
      {/if}
      {#if inFolder}
        <li>
          <button class="dir" onclick={() => onRelease({})}><Icon name="inbox" size={18} /><span>Out of {extra ? "this folder" : items.length === 1 ? "its folder" : "their folders"}<small>{#if extra}Only this folder; {items.length === 1 ? "it stays" : "they stay"} where {items.length === 1 ? "it is" : "they are"}.{:else}To Unsorted{whole ? ", kept together" : ""}. You can put {it} back later.{/if}</small></span></button>
        </li>
      {/if}
      {#if loose && whole}
        <li>
          <button class="dir" onclick={() => onRelease({ apart: true, ...(named && items.length === 1 ? { label: label(first) } : {}) })}><Icon name="stack" size={18} /><span>Take {it} apart<small>Every file in {it} on its own, in Unsorted</small></span></button>
          {#if items.length === 1}<label class="named"><input type="checkbox" bind:checked={named} /> Label them “{label(first)}”</label>{/if}
        </li>
      {/if}
    </ul>
    <p class="or">Or into a folder:</p>
  {/if}
  <nav class="mcrumbs" aria-label="Folder">
    <button class="btn quiet small" onclick={() => browse("", [])}>{placeName}</button>
    {#each names as c, i (i)}
      <Icon name="right" size={14} />
      <button class="btn quiet small" onclick={() => browse(to.split("/").slice(0, i + 1).join("/"), names.slice(0, i + 1))}>{c}</button>
    {/each}
  </nav>
  <ul class="dirs">
    {#if dirs === undefined}
      <li class="skeleton" style="height: 40px; border-radius: 9px"></li>
    {:else}
      {#each dirs.filter((d) => !items.some((e) => e.path === d.path)) as d (d.path)}
        <li><button class="dir" onclick={() => browse(d.path, [...names, label(d)])}><Icon name="folder" size={18} /><span>{label(d)}</span>{#if d.encrypted}<Icon name="lock" size={13} />{/if}<Icon name="right" size={16} /></button></li>
      {:else}
        <li class="muted">No folders in here.</li>
      {/each}
    {/if}
  </ul>
  {#if error}<p class="error-box">{error}</p>{/if}
  {#snippet actions()}
    <button class="btn ghost" onclick={onClose}>Cancel</button>
    {#if loose}<button class="btn ghost" disabled={!canAdd} title="{items.length === 1 ? 'It stays' : 'They stay'} where {items.length === 1 ? 'it is' : 'they are'}, and this folder shows {it} too" onclick={() => onAdd(to, names.at(-1) ?? placeName)}>Show here too</button>{/if}
    <button class="btn" disabled={!canMove || to === here} onclick={() => onMove(to)}>Move here</button>
  {/snippet}
</Dialog>

<style>
  .where {
    margin: 0 0 10px;
    overflow-wrap: anywhere;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .ways {
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 4px;
  }
  .or {
    margin: 14px 0 4px;
    color: var(--muted);
    font-size: 13.5px;
  }
  .mcrumbs {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px;
    margin-left: -8px;
  }
  .dirs {
    max-height: 260px;
    overflow: auto;
  }
  .dirs .muted {
    padding: 8px;
  }
  .dir {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 9px 8px;
    border: 0;
    border-radius: 9px;
    background: none;
    font: inherit;
    color: var(--ink);
    text-align: left;
    cursor: pointer;
  }
  .dir:hover {
    background: var(--hover);
  }
  .dir span {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .dir small {
    display: block;
    color: var(--muted);
    font-size: 12.5px;
  }
  .named {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 8px 8px 36px;
    font-size: 13.5px;
  }
</style>
