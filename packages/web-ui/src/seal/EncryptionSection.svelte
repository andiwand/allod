<script lang="ts">
// The "Encryption" part of the account page: set it up, see whether this device is unlocked and
// where it decrypts, change the passphrase, check the recovery words.
import { passphraseStrength } from "@allod/seal";
import { tick } from "svelte";
import { formatWhen } from "../format.ts";
import Icon from "../Icon.svelte";
import SetUp from "./SetUp.svelte";
import {
  changePassphrase,
  lockSeal,
  requireUnlock,
  type SealMode,
  seal,
  setSealMode,
  wordsMatch,
} from "./seal.svelte.ts";

let settingUp = $state(false);
let open: "" | "passphrase" | "words" = $state("");
let next = $state("");
let again = $state("");
let words = $state("");
let busy = $state(false);
let error = $state("");
let message = $state("");

const strength = $derived(passphraseStrength(next));

function toggle(what: "passphrase" | "words") {
  open = open === what ? "" : what;
  error = message = "";
  next = again = words = "";
}

async function slow<T>(run: () => Promise<T>): Promise<T | undefined> {
  error = message = "";
  busy = true;
  await tick();
  await new Promise((r) => setTimeout(r, 30));
  try {
    return await run();
  } catch (err) {
    error = (err as Error).message;
    return undefined;
  } finally {
    busy = false;
  }
}

async function savePassphrase(e: SubmitEvent) {
  e.preventDefault();
  if (strength.score === 0) {
    error = strength.hint;
    return;
  }
  if (next !== again) {
    error = "The two passphrases aren't the same.";
    return;
  }
  const done = await slow(async () => {
    await changePassphrase(next);
    return true;
  });
  if (done) {
    open = "";
    next = again = "";
    message = "Passphrase changed. Your recovery words stay the same.";
  }
}

async function checkWords(e: SubmitEvent) {
  e.preventDefault();
  const ok = await slow(() => wordsMatch(words));
  if (ok === true) {
    words = "";
    open = "";
    message = "These are the right recovery words. Keep them safe.";
  } else if (ok === false) error = "These are recovery words, but not the ones of this account.";
}

async function mode(m: SealMode) {
  await slow(() => setSealMode(m));
}
</script>

<section class="seal">
  <h3><Icon name="lock" size={16} /> Encryption</h3>
  {#if !seal.ready}
    <p class="muted">…</p>
  {:else if !seal.setUp}
    <p class="muted">
      Keep files and photos you choose from whoever runs this server: they are encrypted on your
      device, and the server can't read them.
    </p>
    <button type="button" class="btn ghost" onclick={() => (settingUp = true)}>Set up encryption</button>
  {:else}
    <div class="state" class:unlocked={!seal.locked}>
      <Icon name={seal.locked ? "lock" : "unlock"} size={18} />
      <span>
        {#if seal.locked}
          <strong>Locked on this device</strong>
          <small>Encrypted things can't be opened here until you unlock.</small>
        {:else}
          <strong>Unlocked {seal.mode === "server" ? "· decrypting on the server" : "in this browser"}</strong>
          <small>
            {seal.keep ? "Kept for 30 days on this device" : "Locks after 12 hours without use"}{seal.mode === "server"
              ? ". The server holds your key until 30 minutes after its last use."
              : "."}
          </small>
        {/if}
      </span>
      {#if seal.locked}
        <button type="button" class="btn small" onclick={() => requireUnlock()}>Unlock</button>
      {:else}
        <button type="button" class="btn small ghost" onclick={() => lockSeal()}>Lock</button>
      {/if}
    </div>
    {#if !seal.locked}
      <div class="tabs" role="tablist" aria-label="Where to decrypt">
        <button type="button" role="tab" aria-selected={seal.mode === "browser"} disabled={busy} onclick={() => mode("browser")}>In this browser</button>
        <button type="button" role="tab" aria-selected={seal.mode === "server"} disabled={busy} onclick={() => mode("server")}>On the server</button>
      </div>
    {/if}
    <p class="muted small">
      On since {seal.createdAt ? formatWhen(seal.createdAt) : "—"}{seal.changedAt && seal.changedAt !== seal.createdAt
        ? `; passphrase changed ${formatWhen(seal.changedAt)}`
        : ""}. Your 24 recovery words are the only way back if you forget the passphrase.
    </p>
    <div class="row">
      <button type="button" class="btn small quiet" aria-expanded={open === "passphrase"} onclick={() => toggle("passphrase")}>Change passphrase</button>
      <button type="button" class="btn small quiet" aria-expanded={open === "words"} onclick={() => toggle("words")}>Check recovery words</button>
    </div>
    {#if open === "passphrase"}
      {#if seal.locked}
        <p class="muted small">
          Unlock first, with your passphrase or, if you forgot it, your recovery words. Then choose
          a new one.
        </p>
        <button type="button" class="btn small" onclick={() => requireUnlock()}>Unlock</button>
      {:else}
        <form class="form" onsubmit={savePassphrase}>
          <label class="field"><span>New passphrase</span><input class="input" type="password" bind:value={next} autocomplete="new-password" minlength="10" required /></label>
          <small class="hint s{strength.score}">{next ? `${strength.label} · ${strength.hint}` : "At least 10 characters."}</small>
          <label class="field"><span>The same again</span><input class="input" type="password" bind:value={again} autocomplete="new-password" required /></label>
          <button class="btn ghost" disabled={busy}>{busy ? "Saving…" : "Change passphrase"}</button>
        </form>
      {/if}
    {:else if open === "words"}
      <form class="form" onsubmit={checkWords}>
        <label class="field">
          <span>Your 24 recovery words</span>
          <textarea class="input words" rows="3" bind:value={words} autocomplete="off" autocapitalize="none" spellcheck="false" required></textarea>
          <small>Checked on this device only.</small>
        </label>
        <button class="btn ghost" disabled={busy}>{busy ? "Checking…" : "Check"}</button>
      </form>
    {/if}
  {/if}
  {#if error}<p class="error-box" role="alert">{error}</p>{/if}
  {#if message}<p class="ok">{message}</p>{/if}
</section>

<SetUp bind:open={settingUp} />

<style>
  .seal {
    display: grid;
    gap: 10px;
    justify-items: start;
    margin: 16px 0;
  }
  .seal > * {
    margin: 0;
  }
  h3 {
    display: flex;
    align-items: center;
    gap: 6px;
    font: 600 15px var(--body);
  }
  .muted {
    color: var(--muted);
  }
  .small {
    font-size: 13px;
  }
  .state {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border-radius: 12px;
    background: var(--surface-2);
    color: var(--muted);
  }
  .state.unlocked {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .state span {
    flex: 1;
    display: grid;
    color: var(--ink);
  }
  .state small {
    color: var(--muted);
    font-size: 12.5px;
  }
  .row {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .form {
    width: 100%;
    display: grid;
    gap: 10px;
    justify-items: start;
  }
  .form label {
    width: 100%;
  }
  .words {
    height: auto;
    padding: 8px 12px;
    font: 13.5px/1.5 var(--mono);
  }
  .hint {
    margin-top: -4px;
    color: var(--muted);
    font-size: 12.5px;
  }
  .hint.s1 {
    color: var(--bad);
  }
  .hint.s2 {
    color: var(--warn);
  }
  .hint.s3,
  .hint.s4 {
    color: var(--good);
  }
  .ok {
    color: var(--good);
  }
</style>
