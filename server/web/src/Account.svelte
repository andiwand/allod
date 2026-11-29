<script lang="ts">
import { bytes, Dialog, post, type User } from "@allod/web-ui";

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
