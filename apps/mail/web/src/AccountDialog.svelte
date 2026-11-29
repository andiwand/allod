<script lang="ts">
// Adding or changing an IMAP account: the address picks the provider's server, the user gives
// an app password. The server tries the login before it saves anything.
import { Dialog, patch, post } from "@allod/web-ui";
import { untrack } from "svelte";
import { PRESETS, presetFor } from "./presets.ts";
import type { Account } from "./types.ts";

let {
  open = $bindable(false),
  library,
  account,
  onSaved,
  onRemove,
}: {
  open?: boolean;
  library: number;
  /** The account to change; none to add one. */
  account?: Account | undefined;
  onSaved: (name: string) => void;
  /** Offers to remove the account (when changing one). */
  onRemove?: () => void;
} = $props();

let address = $state("");
let preset = $state("other");
let host = $state("");
let port = $state(993);
let tls = $state(true);
let user = $state("");
let password = $state("");
let every = $state(15);
let error = $state("");
let busy = $state(false);
let more = $state(false);

$effect(() => {
  if (!open) return;
  // Each time it opens: from the account, or empty (and not again while it is open).
  untrack(fill);
});

function fill() {
  address = account?.address ?? "";
  host = account?.imap?.host ?? "";
  port = account?.imap?.port ?? 993;
  tls = account?.imap?.tls ?? true;
  user = account?.imap?.user ?? "";
  every = account?.imap?.every ?? 15;
  password = "";
  error = "";
  preset = PRESETS.find((p) => p.host === host)?.id ?? "other";
  more = !!account && preset === "other";
}

const chosen = $derived(PRESETS.find((p) => p.id === preset));

function onAddress() {
  if (account) return;
  const found = presetFor(address);
  if (found) choose(found.id);
  if (!user || user === previousAddress) user = address.trim();
  previousAddress = address.trim();
}
let previousAddress = "";

function choose(id: string) {
  preset = id;
  const p = PRESETS.find((x) => x.id === id);
  if (p) {
    host = p.host;
    port = p.port;
    tls = true;
    more = false;
  } else more = true;
}

async function save(e: SubmitEvent) {
  e.preventDefault();
  busy = true;
  error = "";
  try {
    const body = {
      address: address.trim(),
      host,
      port: Number(port),
      tls,
      user: user.trim(),
      every: Number(every),
      ...(password ? { password } : {}),
    };
    if (account) {
      await patch(`/api/mail/${library}/accounts/${encodeURIComponent(account.name)}`, body);
      onSaved(account.name);
    } else {
      const r = await post<{ account: Account }>(`/api/mail/${library}/accounts`, body);
      onSaved(r.account.name);
    }
    password = "";
    open = false;
  } catch (err) {
    error = (err as Error).message;
  } finally {
    busy = false;
  }
}
</script>

<Dialog bind:open title={account ? `Change ${account.name}` : "Add a mail account"} width={520}>
  <form class="form" id="mail-account" onsubmit={save}>
    <label class="field">
      <span>Email address</span>
      <input class="input" type="email" bind:value={address} oninput={onAddress} placeholder="you@example.org" autocomplete="email" required={!account} />
    </label>
    <div class="field">
      <span>Provider</span>
      <div class="presets" role="radiogroup" aria-label="Provider">
        {#each PRESETS as p (p.id)}
          <button type="button" class="chip" class:on={preset === p.id} role="radio" aria-checked={preset === p.id} onclick={() => choose(p.id)}>{p.name}</button>
        {/each}
        <button type="button" class="chip" class:on={preset === "other"} role="radio" aria-checked={preset === "other"} onclick={() => choose("other")}>Other</button>
      </div>
    </div>
    {#if more || preset === "other"}
      <div class="row">
        <label class="field grow"><span>IMAP server</span><input class="input" bind:value={host} placeholder="imap.example.org" required autocapitalize="off" spellcheck="false" /></label>
        <label class="field port"><span>Port</span><input class="input" type="number" min="1" max="65535" bind:value={port} required /></label>
      </div>
      <label class="check"><input type="checkbox" bind:checked={tls} onchange={() => (port = tls ? 993 : 143)} /> Encrypted from the start (TLS, port 993); off: STARTTLS on 143</label>
    {:else}
      <p class="muted small">Server: <code>{host}</code>, port {port}. <button type="button" class="link" onclick={() => (more = true)}>Change</button></p>
    {/if}
    <label class="field"><span>Username</span><input class="input" bind:value={user} placeholder="usually your address" required autocapitalize="off" spellcheck="false" autocomplete="username" /></label>
    <label class="field">
      <span>App password</span>
      <input class="input" type="password" bind:value={password} placeholder={account?.hasPassword ? "unchanged" : ""} required={!account} autocomplete="new-password" />
      <small>{chosen?.help ?? "Gmail, iCloud, Outlook and most others want an app password here, made in your account's security settings, not your usual password."}</small>
    </label>
    <label class="field">
      <span>Look for new mail</span>
      <select class="select" bind:value={every}>
        <option value={5}>every 5 minutes</option>
        <option value={15}>every 15 minutes</option>
        <option value={30}>every 30 minutes</option>
        <option value={60}>every hour</option>
        <option value={180}>every 3 hours</option>
        <option value={1440}>once a day</option>
        <option value={0}>only when I ask</option>
      </select>
    </label>
    <p class="note">
      The password is stored on this server, encrypted, so it can sync while you're away; an admin of the
      server could read it. It is never shown again. Allod only reads: nothing is sent, moved or deleted
      on your mail server.
    </p>
    {#if error}<p class="error-box" role="alert">{error}</p>{/if}
  </form>
  {#snippet actions()}
    {#if account && onRemove}<button class="btn quiet remove" type="button" onclick={onRemove}>Remove…</button>{/if}
    <button class="btn ghost" type="button" onclick={() => (open = false)}>Cancel</button>
    <button class="btn" type="submit" form="mail-account" disabled={busy}>{busy ? "Signing in…" : account ? "Save" : "Add and sync"}</button>
  {/snippet}
</Dialog>

<style>
  .form {
    display: grid;
    gap: 16px;
  }
  .presets {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .presets .chip {
    border: 0;
    cursor: pointer;
    height: 30px;
    padding: 0 12px;
    font-size: 13px;
  }
  .presets .chip.on {
    background: var(--ink);
    color: var(--paper);
  }
  .row {
    display: flex;
    gap: 10px;
  }
  .grow {
    flex: 1;
  }
  .port {
    width: 96px;
  }
  .muted {
    color: var(--muted);
    margin: 0;
  }
  .small {
    font-size: 13.5px;
  }
  .link {
    border: 0;
    background: none;
    color: var(--accent);
    cursor: pointer;
    padding: 0;
    font: inherit;
  }
  .remove {
    margin-right: auto;
    color: var(--bad);
  }
  .note {
    margin: 0;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    background: var(--hover);
    color: var(--ink-2);
    font-size: 13px;
    line-height: 1.5;
  }
</style>
