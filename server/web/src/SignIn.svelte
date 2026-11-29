<script lang="ts">
// Sign-in, and on a new server the setup of the first admin (with the code from the log).
import { post } from "@allod/web-ui";

let { setupNeeded, onDone }: { setupNeeded: boolean; onDone: () => void } = $props();

let username = $state("");
let password = $state("");
let displayName = $state("");
let code = $state("");
let error = $state("");
let busy = $state(false);

async function submit(e: SubmitEvent) {
  e.preventDefault();
  busy = true;
  error = "";
  try {
    if (setupNeeded) await post("/api/setup", { code, username, password, displayName });
    else await post("/api/login", { username, password });
    onDone();
  } catch (err) {
    error = (err as Error).message;
  } finally {
    busy = false;
  }
}
</script>

<div class="page">
  <svg class="topo" viewBox="0 0 800 800" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    {#each Array(14) as _, i (i)}
      <ellipse cx={560 + i * 6} cy={300 - i * 4} rx={60 + i * 34} ry={44 + i * 26} transform="rotate({-18 + i * 2} 560 300)" />
    {/each}
    {#each Array(9) as _, i (i)}
      <ellipse cx={170} cy={640} rx={40 + i * 30} ry={30 + i * 22} transform="rotate(24 170 640)" />
    {/each}
  </svg>

  <form class="card box" onsubmit={submit}>
    <img src="/brand/allod.svg" alt="" width="52" height="52" />
    {#if setupNeeded}
      <h1>Welcome to Allod</h1>
      <p class="lede">Set up the first account. It can add everyone else. The setup code is in the server's log.</p>
      <label class="field"><span>Setup code</span><input class="input" bind:value={code} inputmode="numeric" autocomplete="one-time-code" required /></label>
      <label class="field"><span>Your name</span><input class="input" bind:value={displayName} autocomplete="name" /></label>
    {:else}
      <h1>Welcome back</h1>
      <p class="lede">Your photos and messages, held outright.</p>
    {/if}
    <label class="field"><span>Username</span><input class="input" bind:value={username} autocomplete="username" autocapitalize="off" required /></label>
    <label class="field">
      <span>Password</span>
      <input class="input" type="password" bind:value={password} autocomplete={setupNeeded ? "new-password" : "current-password"} minlength={setupNeeded ? 8 : undefined} required />
      {#if setupNeeded}<small>At least 8 characters.</small>{/if}
    </label>
    {#if error}<p class="error-box">{error}</p>{/if}
    <button class="btn wide" disabled={busy}>{busy ? "One moment…" : setupNeeded ? "Create account" : "Sign in"}</button>
  </form>
</div>

<style>
  .page {
    min-height: 100dvh;
    display: grid;
    place-items: center;
    padding: 24px;
    position: relative;
    overflow: hidden;
  }
  .topo {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    fill: none;
    stroke: var(--ink);
    stroke-opacity: 0.07;
    stroke-width: 1.2;
  }
  .box {
    position: relative;
    width: min(400px, 100%);
    padding: 34px 32px 30px;
    display: grid;
    gap: 16px;
    box-shadow: var(--shadow-lg);
    animation: rise 0.5s var(--ease);
  }
  @keyframes rise {
    from {
      opacity: 0;
      transform: translateY(16px);
    }
  }
  h1 {
    font: 500 30px/1.1 var(--display);
    margin-top: 6px;
  }
  .lede {
    margin: -6px 0 6px;
    color: var(--muted);
  }
  .wide {
    height: 44px;
    margin-top: 6px;
  }
</style>
