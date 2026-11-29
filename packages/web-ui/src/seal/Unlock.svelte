<script lang="ts">
// Unlocks encrypted things on this device: with the passphrase, or the recovery words if it is
// forgotten. Chooses where decrypting happens, and whether the device keeps the key for 30 days.
import { tick, untrack } from "svelte";
import Dialog from "../Dialog.svelte";
import Icon from "../Icon.svelte";
import {
  preferredMode,
  type SealMode,
  seal,
  unlockCancelled,
  unlockWithPassphrase,
  unlockWithWords,
} from "./seal.svelte.ts";

let { open = $bindable(false) }: { open?: boolean } = $props();

let way: "passphrase" | "words" = $state("passphrase");
let passphrase = $state("");
let words = $state("");
let mode: SealMode = $state(preferredMode());
let keep = $state(false);
let busy = $state(false);
let error = $state("");

$effect(() => {
  const showing = open;
  untrack(() => {
    if (showing) {
      // The device's choice, unless the app asked for one (Mail reads on the server).
      mode = seal.mode;
      error = "";
    } else {
      passphrase = "";
      words = "";
      busy = false;
      unlockCancelled();
    }
  });
});

async function submit(e: SubmitEvent) {
  e.preventDefault();
  error = "";
  busy = true;
  // Let "Unlocking…" show before the passphrase's key derivation takes the main thread.
  await tick();
  await new Promise((r) => setTimeout(r, 30));
  try {
    if (way === "passphrase") await unlockWithPassphrase(passphrase, { mode, keep });
    else await unlockWithWords(words, { mode, keep });
    open = false;
  } catch (err) {
    error = (err as Error).message;
  } finally {
    busy = false;
  }
}
</script>

<Dialog bind:open title="Unlock encrypted things" width={460}>
  <form id="unlock-form" class="form" onsubmit={submit}>
    <div class="tabs" role="tablist">
      <button type="button" role="tab" aria-selected={way === "passphrase"} onclick={() => { way = "passphrase"; error = ""; }}>Passphrase</button>
      <button type="button" role="tab" aria-selected={way === "words"} onclick={() => { way = "words"; error = ""; }}>Recovery words</button>
    </div>
    {#if way === "passphrase"}
      <label class="field">
        <span>Your encryption passphrase</span>
        <input class="input" type="password" bind:value={passphrase} autocomplete="current-password" required />
        <small>Not your sign-in password: the one you chose when you turned encryption on.</small>
      </label>
    {:else}
      <label class="field">
        <span>Your 24 recovery words</span>
        <textarea class="input words" bind:value={words} rows="4" autocomplete="off" autocapitalize="none" spellcheck="false" required></textarea>
        <small>In order, separated by spaces. They are checked here; they don't leave this device.</small>
      </label>
    {/if}

    <fieldset class="modes">
      <legend>Where to decrypt</legend>
      <label class="mode" class:on={mode === "browser"}>
        <input type="radio" name="mode" value="browser" bind:group={mode} />
        <span>
          <strong>In this browser</strong>
          <small>Your key stays on this device. The server never sees it.</small>
        </span>
      </label>
      <label class="mode" class:on={mode === "server"}>
        <input type="radio" name="mode" value="server" bind:group={mode} />
        <span>
          <strong>On the server</strong>
          <small>
            Faster on a slow device. Your key is in the server's memory until 30 minutes after
            you last use it: whoever runs the server could read your encrypted things then. Still
            safe from stolen disks, backups and other users.
          </small>
        </span>
      </label>
    </fieldset>

    <label class="check">
      <input type="checkbox" bind:checked={keep} />
      <span>Keep unlocked on this device <small>for 30 days, not 12 hours. Only on a device that is yours.</small></span>
    </label>

    {#if error}<p class="error-box" role="alert">{error}</p>{/if}
  </form>
  {#snippet actions()}
    <button type="button" class="btn quiet" onclick={() => (open = false)}>Cancel</button>
    <button class="btn" form="unlock-form" disabled={busy || !seal.setUp}>
      <Icon name="unlock" size={16} />
      {busy ? "Unlocking…" : "Unlock"}
    </button>
  {/snippet}
</Dialog>

<style>
  .form {
    display: grid;
    gap: 16px;
  }
  .tabs {
    justify-self: start;
  }
  .words {
    height: auto;
    padding: 10px 12px;
    font: 14px/1.5 var(--mono);
    resize: vertical;
  }
  .modes {
    border: 0;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  legend {
    font-size: 13px;
    font-weight: 600;
    color: var(--ink-2);
    margin-bottom: 6px;
  }
  .mode {
    display: flex;
    gap: 10px;
    align-items: flex-start;
    padding: 10px 12px;
    border: 1px solid var(--line-strong);
    border-radius: 12px;
    cursor: pointer;
  }
  .mode.on {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .mode input {
    margin-top: 3px;
    accent-color: var(--accent);
  }
  .mode span {
    display: grid;
    gap: 2px;
  }
  .mode small,
  .check small {
    color: var(--muted);
    font-size: 12.5px;
  }
  .check {
    align-items: flex-start;
  }
  .check input {
    margin-top: 2px;
    flex: none;
  }
  .check small {
    display: block;
  }
</style>
