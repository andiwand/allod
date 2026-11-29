<script lang="ts">
import { bytes, Dialog, Icon, post, type User } from "@allod/web-ui";
import { install } from "./install.svelte.ts";

let {
  open = $bindable(false),
  user,
  usedBytes,
  onSignOut,
  onAdmin,
}: {
  open?: boolean;
  user: User;
  usedBytes: number;
  onSignOut: () => void;
  onAdmin: () => void;
} = $props();

let current = $state("");
let next = $state("");
let message = $state("");
let error = $state("");

async function change(e: SubmitEvent) {
  e.preventDefault();
  error = "";
  message = "";
  try {
    await post("/api/me/password", { current, next });
    current = "";
    next = "";
    message = "Password changed. Other devices are signed out.";
  } catch (err) {
    error = (err as Error).message;
  }
}
</script>

<Dialog bind:open title={user.displayName} width={440}>
  <p class="who">@{user.username}{user.isAdmin ? " · admin" : ""}</p>
  <div class="use">
    <span>Storage</span>
    <strong>{bytes(usedBytes)}{user.quotaBytes ? ` of ${bytes(user.quotaBytes)}` : ""}</strong>
    {#if user.quotaBytes}<div class="bar"><i style:width="{Math.min(100, (usedBytes / user.quotaBytes) * 100)}%"></i></div>{/if}
  </div>
  {#if install.way}
    <div class="install">
      <img src="/icons/icon-192.png" alt="" width="40" height="40" />
      <span>
        <strong>Allod on this device</strong>
        {#if install.way === "ios"}
          <small>In Safari, tap Share, then “Add to Home Screen”. Allod then opens like an app.</small>
        {:else}
          <small>Opens like an app, in its own window, from your home screen or dock.</small>
        {/if}
      </span>
      {#if install.way === "prompt"}<button class="btn small" onclick={() => install.prompt()}><Icon name="download" size={16} /> Install</button>{/if}
    </div>
  {/if}
  <form onsubmit={change} class="pw">
    <h3>Change password</h3>
    <label class="field"><span>Current password</span><input class="input" type="password" bind:value={current} autocomplete="current-password" required /></label>
    <label class="field"><span>New password</span><input class="input" type="password" bind:value={next} minlength="8" autocomplete="new-password" required /></label>
    {#if error}<p class="error-box">{error}</p>{/if}
    {#if message}<p class="ok">{message}</p>{/if}
    <button class="btn ghost">Change password</button>
  </form>
  {#snippet actions()}
    {#if user.isAdmin}<button class="btn quiet" onclick={() => { open = false; onAdmin(); }}>Admin</button>{/if}
    <button class="btn ghost" onclick={onSignOut}>Sign out</button>
  {/snippet}
</Dialog>

<style>
  .install {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px;
    border-radius: 12px;
    background: var(--surface-2);
    margin-bottom: 16px;
  }
  .install img {
    border-radius: 9px;
    flex: none;
  }
  .install span {
    flex: 1;
    display: grid;
    gap: 2px;
  }
  .install small {
    color: var(--muted);
  }
  .who {
    margin: -10px 0 0;
    color: var(--muted);
  }
  .use {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 8px;
    padding: 14px 16px;
    border-radius: 12px;
    background: var(--hover);
  }
  .use .bar {
    grid-column: 1 / -1;
  }
  .pw {
    display: grid;
    gap: 12px;
    justify-items: start;
  }
  .pw label {
    width: 100%;
  }
  h3 {
    font: 600 15px var(--body);
  }
  .ok {
    color: var(--good);
    margin: 0;
  }
</style>
