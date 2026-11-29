<script lang="ts">
// The lock in the app's frame: closed while encrypted things are locked (a click unlocks),
// open while they are readable on this device (a click locks). Hidden until encryption is set up.
import Icon from "../Icon.svelte";
import { lockSeal, requireUnlock, seal } from "./seal.svelte.ts";

let { size = 20 }: { size?: number } = $props();

const label = $derived(
  seal.locked
    ? "Encrypted things are locked. Unlock"
    : `Unlocked${seal.mode === "server" ? " (decrypting on the server)" : " in this browser"}. Lock`,
);
</script>

{#if seal.ready && seal.setUp}
  <button
    type="button"
    class="icon-btn lock"
    class:open={!seal.locked}
    aria-label={label}
    title={label}
    onclick={() => (seal.locked ? requireUnlock() : lockSeal())}
  >
    <Icon name={seal.locked ? "lock" : "unlock"} {size} />
  </button>
{/if}

<style>
  .lock.open {
    color: var(--accent);
  }
</style>
