<script lang="ts">
// Labels of one or several things: those they have, and the place's others to pick from.

import { Dialog, Icon } from "@allod/web-ui";
import { hasLabel } from "./all.ts";

let {
  open = $bindable(false),
  title,
  have,
  known,
  onSave,
}: {
  open?: boolean;
  title: string;
  /** The labels of each of them. */
  have: string[][];
  /** Labels in use in the place. */
  known: string[];
  /** Resolves true when they are written. */
  onSave: (add: string[], remove: string[]) => Promise<boolean>;
} = $props();

let add: string[] = $state([]);
let remove: string[] = $state([]);
let typed = $state("");
let saving = $state(false);
$effect(() => {
  if (!open) return;
  add = [];
  remove = [];
  typed = "";
});

const theirs = $derived.by(() => {
  const out: string[] = [];
  for (const l of have.flat()) if (!hasLabel(out, l)) out.push(l);
  return out;
});
/** On all of them, on some, or on none, with what was changed here. */
function where(label: string): "all" | "some" | "none" {
  if (hasLabel(add, label)) return "all";
  if (hasLabel(remove, label)) return "none";
  const n = have.filter((h) => hasLabel(h, label)).length;
  return n === 0 ? "none" : n === have.length ? "all" : "some";
}
const without = (list: string[], label: string) => list.filter((l) => !hasLabel([l], label));
function set(label: string, on: boolean) {
  const n = have.filter((h) => hasLabel(h, label)).length;
  add = without(add, label);
  remove = without(remove, label);
  if (on && n < have.length) add = [...add, label];
  if (!on && n > 0) remove = [...remove, label];
}
const shown = $derived.by(() => {
  const out = [...theirs];
  for (const l of [...add, ...known]) if (!hasLabel(out, l)) out.push(l);
  const words = typed.trim().toLowerCase();
  // Those it has stay in sight while another is looked for.
  return words
    ? out.filter((l) => l.toLowerCase().includes(words) || where(l) !== "none")
    : out.slice(0, 40);
});
const fresh = $derived.by(() => {
  const label = typed.trim().replace(/\s+/g, " ");
  return label && !hasLabel([...theirs, ...add, ...known], label) ? label : "";
});

function enter() {
  const label = typed.trim().replace(/\s+/g, " ");
  if (!label) return void save();
  // As it is written already, if it is.
  set([...theirs, ...add, ...known].find((l) => hasLabel([l], label)) ?? label, true);
  typed = "";
}
async function save() {
  // What is typed and not entered yet counts too.
  if (typed.trim()) enter();
  saving = true;
  try {
    if ((!add.length && !remove.length) || (await onSave(add, remove))) open = false;
  } finally {
    saving = false;
  }
}
</script>

<Dialog bind:open title="Labels" width={440}>
  <p class="for">{title}</p>
  <form id="labels" onsubmit={(e) => { e.preventDefault(); enter(); }}>
    <input class="input" bind:value={typed} maxlength="64" placeholder="Find or add a label" aria-label="Find or add a label" autocomplete="off" />
  </form>
  <div class="all">
    {#if fresh}
      <button class="chip pick new" onclick={enter}><Icon name="plus" size={13} />Add “{fresh}”</button>
    {/if}
    {#each shown as l (l)}
      {@const s = where(l)}
      <button class="chip pick" class:on={s === "all"} class:some={s === "some"} aria-pressed={s === "some" ? "mixed" : s === "all"} title={s === "some" ? "On some of them" : undefined} onclick={() => set(l, s !== "all")}>
        <Icon name={s === "all" ? "check" : s === "some" ? "minus" : "tag"} size={13} />{l}
      </button>
    {/each}
    {#if !shown.length && !fresh}<p class="none">No labels yet. Type one and press Enter.</p>{/if}
  </div>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (open = false)}>Cancel</button>
    <button class="btn" disabled={saving} onclick={save}>Save</button>
  {/snippet}
</Dialog>

<style>
  .for {
    margin: 0 0 10px;
    color: var(--muted);
    overflow-wrap: anywhere;
  }
  .all {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 12px;
    max-height: 260px;
    overflow: auto;
  }
  .pick {
    height: 30px;
    border: 1px solid var(--line);
    background: var(--surface);
    cursor: pointer;
  }
  .pick:hover {
    background: var(--hover);
  }
  .pick.on {
    background: var(--accent-soft);
    border-color: var(--accent);
    color: var(--accent);
  }
  .pick.some {
    border-color: var(--accent);
  }
  .pick.new {
    border-style: dashed;
  }
  .none {
    margin: 0;
    color: var(--muted);
  }
</style>
