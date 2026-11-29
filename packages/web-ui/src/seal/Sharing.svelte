<script lang="ts">
// Who a library's encrypted things are encrypted for: its people with keys of their own. A change
// encrypts everything there again, on the server while it holds your key (see sharing.ts).
import { get, post } from "../api.ts";
import Dialog from "../Dialog.svelte";
import Icon from "../Icon.svelte";
import { decryptsOnServer, requireUnlock } from "./seal.svelte.ts";

let { library, open = $bindable(false) }: { library: number; open?: boolean } = $props();

interface Person {
  username: string;
  displayName: string;
  hasKeys: boolean;
  included: boolean;
}
interface Shared {
  people: Person[];
  canChange: boolean;
  busy: { done: number } | null;
}

let shared: Shared | undefined = $state();
let chosen: string[] = $state([]);
let error = $state("");
let saving = $state(false);
let timer: ReturnType<typeof setTimeout> | undefined;

async function load() {
  try {
    shared = await get<Shared>(`/api/sharing/${library}`);
    chosen = shared.people.filter((p) => p.included).map((p) => p.username);
    if (shared.busy) timer = setTimeout(load, 1500);
  } catch (e) {
    error = (e as Error).message;
  }
}

$effect(() => {
  if (!open) return;
  error = "";
  shared = undefined;
  load();
  return () => clearTimeout(timer);
});

async function save() {
  error = "";
  if (!decryptsOnServer()) {
    error =
      "Everything here gets encrypted again for the new list, on the server: lock, then unlock with “On the server”, and try again.";
    return;
  }
  if (!(await requireUnlock())) return;
  saving = true;
  try {
    await post(`/api/sharing/${library}`, { usernames: chosen });
    await load();
  } catch (e) {
    error = (e as Error).message;
  } finally {
    saving = false;
  }
}
</script>

<Dialog bind:open title="Who can open them" width={480}>
  {#if shared}
    <p>Encrypted things here open with the keys of the people ticked. Only people who may see this library and have set up encryption can be added.</p>
    <ul class="people">
      {#each shared.people as p (p.username)}
        <li>
          <label class:off={!p.hasKeys}>
            <input type="checkbox" disabled={!shared.canChange || !p.hasKeys || !!shared.busy} checked={chosen.includes(p.username)} onchange={(e) => (chosen = (e.currentTarget as HTMLInputElement).checked ? [...chosen, p.username] : chosen.filter((n) => n !== p.username))} />
            <span><strong>{p.displayName}</strong> <small>@{p.username}{p.hasKeys ? "" : " · hasn't set up encryption"}</small></span>
          </label>
        </li>
      {/each}
    </ul>
    {#if shared.busy}<p class="muted"><Icon name="lock" size={14} /> Encrypting again… {shared.busy.done} done.</p>{/if}
    <p class="muted small">A change encrypts everything here again, on the server while it holds your key. Someone taken out may have kept copies of what they opened before.</p>
    {#if !shared.canChange}<p class="muted small">Only the library's owner can change this.</p>{/if}
  {:else if !error}
    <div class="skeleton" style="height: 100px; border-radius: 12px"></div>
  {/if}
  {#if error}<p class="error-box">{error}</p>{/if}
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (open = false)}>Close</button>
    {#if shared?.canChange}<button class="btn" disabled={saving || !!shared.busy} onclick={save}>Save</button>{/if}
  {/snippet}
</Dialog>

<style>
  .people {
    list-style: none;
    margin: 12px 0;
    padding: 0;
    display: grid;
    gap: 6px;
  }
  label {
    display: flex;
    gap: 10px;
    align-items: center;
  }
  label.off {
    color: var(--muted);
  }
  small,
  .small {
    color: var(--muted);
    font-size: 13px;
  }
</style>
