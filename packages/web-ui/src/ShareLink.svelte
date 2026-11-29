<script lang="ts">
// A link to a file, folder or album for anyone who has it: to look and download, never to
// change. It can end after some days and ask for a password. See spec/sharing.md.

import { post } from "./api.ts";
import Dialog from "./Dialog.svelte";
import Icon from "./Icon.svelte";

let {
  open = $bindable(false),
  library,
  path,
  album,
  title,
}: {
  open: boolean;
  library: number;
  /** A file or folder of Files. */
  path?: string;
  /** An album of Photos. */
  album?: string;
  title: string;
} = $props();

let days = $state("");
let password = $state("");
let usePassword = $state(false);
let link = $state("");
let busy = $state(false);
let error = $state("");
let copied = $state(false);

$effect(() => {
  if (open) {
    link = "";
    error = "";
    password = "";
    usePassword = false;
    days = "";
    copied = false;
  }
});

async function make() {
  busy = true;
  error = "";
  try {
    const r = await post<{ url: string }>("/api/shares", {
      libraryId: library,
      ...(album !== undefined ? { album } : { path: path ?? "" }),
      ...(days ? { days: Number(days) } : {}),
      ...(usePassword && password ? { password } : {}),
    });
    link = new URL(r.url, location.origin).href;
  } catch (e) {
    error = (e as Error).message;
  } finally {
    busy = false;
  }
}

async function copy() {
  try {
    await navigator.clipboard.writeText(link);
    copied = true;
  } catch {
    copied = false;
  }
}
</script>

<Dialog bind:open title="Share “{title}” by link" width={460}>
  {#if link}
    <p class="lead">Anyone with this link can look at it and download it, without an account. Keep it among people you trust.</p>
    <div class="row">
      <input class="input" value={link} readonly aria-label="The link" onfocus={(e) => e.currentTarget.select()} />
      <button class="btn" onclick={copy}><Icon name="link" size={16} /> {copied ? "Copied" : "Copy"}</button>
    </div>
    <p class="muted">It is shown only now. Your links, and taking one back: under your name → Shared links.</p>
  {:else}
    <form id="share-link" class="form" onsubmit={(e) => { e.preventDefault(); make(); }}>
      <p class="lead">A link to look at and download {album !== undefined ? "the album's photos" : "it"}, for anyone you give it to. Nobody can change anything through it.</p>
      <label>Ends
        <select class="select" bind:value={days}>
          <option value="">Never (until you take it back)</option>
          <option value="1">After a day</option>
          <option value="7">After a week</option>
          <option value="30">After a month</option>
          <option value="365">After a year</option>
        </select>
      </label>
      <label class="check"><input type="checkbox" bind:checked={usePassword} /> Ask for a password</label>
      {#if usePassword}
        <input class="input" type="text" bind:value={password} placeholder="At least 4 characters" aria-label="Password" autocomplete="off" />
      {/if}
      {#if error}<p class="error-box">{error}</p>{/if}
    </form>
  {/if}
  {#snippet actions()}
    {#if link}
      <button class="btn" onclick={() => (open = false)}>Done</button>
    {:else}
      <button class="btn ghost" onclick={() => (open = false)}>Cancel</button>
      <button class="btn" type="submit" form="share-link" disabled={busy || (usePassword && password.length < 4)}>{busy ? "Making…" : "Make the link"}</button>
    {/if}
  {/snippet}
</Dialog>

<style>
  .form {
    display: grid;
    gap: 12px;
  }
  .form label {
    display: grid;
    gap: 4px;
    font-size: 14px;
  }
  .form label.check {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  .lead {
    margin: 0 0 10px;
    line-height: 1.5;
  }
  .row {
    display: flex;
    gap: 8px;
  }
  .row .input {
    flex: 1;
    min-width: 0;
  }
  .muted {
    color: var(--muted);
    font-size: 13px;
  }
</style>
