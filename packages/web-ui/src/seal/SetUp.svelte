<script lang="ts">
// Turning encryption on: what it protects and what not, the 24 recovery words (shown once,
// three asked back), a passphrase. The key pair is made in this browser; the server gets only
// the public key and the key locked with the passphrase.
import { newRecoveryWords, passphraseStrength, splitWords } from "@allod/seal";
import { tick, untrack } from "svelte";
import Dialog from "../Dialog.svelte";
import Icon from "../Icon.svelte";
import { setUpSeal } from "./seal.svelte.ts";

let { open = $bindable(false), onDone }: { open?: boolean; onDone?: () => void } = $props();

type Step = "about" | "words" | "check" | "passphrase" | "done";
let step: Step = $state("about");
let understood = $state(false);
let words: string[] = $state([]);
let asked: number[] = $state([]);
let answers: string[] = $state(["", "", ""]);
let passphrase = $state("");
let again = $state("");
let busy = $state(false);
let error = $state("");

const strength = $derived(passphraseStrength(passphrase));
const titles: Record<Step, string> = {
  about: "Encryption",
  words: "Your recovery words",
  check: "Check the words",
  passphrase: "Choose a passphrase",
  done: "Encryption is on",
};

$effect(() => {
  const showing = open;
  untrack(() => {
    // Nothing secret stays in memory once the dialog is closed.
    if (!showing) reset();
  });
});

function reset() {
  step = "about";
  understood = false;
  words = [];
  asked = [];
  answers = ["", "", ""];
  passphrase = "";
  again = "";
  busy = false;
  error = "";
}

function showWords() {
  words = newRecoveryWords();
  step = "words";
}

function toCheck() {
  const picks = new Set<number>();
  while (picks.size < 3) picks.add((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % 24);
  asked = [...picks].sort((a, b) => a - b);
  answers = ["", "", ""];
  error = "";
  step = "check";
}

function check(e: SubmitEvent) {
  e.preventDefault();
  const wrong = asked.filter((n, i) => splitWords(answers[i] ?? "")[0] !== words[n]);
  if (wrong.length) {
    error =
      wrong.length === 1
        ? `Word ${(wrong[0] ?? 0) + 1} isn't right. Look at what you wrote down.`
        : `Words ${wrong.map((n) => n + 1).join(" and ")} aren't right. Look at what you wrote down.`;
    return;
  }
  error = "";
  step = "passphrase";
}

async function finish(e: SubmitEvent) {
  e.preventDefault();
  error = "";
  if (strength.score === 0) {
    error = strength.hint;
    return;
  }
  if (passphrase !== again) {
    error = "The two passphrases aren't the same.";
    return;
  }
  busy = true;
  await tick();
  await new Promise((r) => setTimeout(r, 30));
  try {
    await setUpSeal(words.join(" "), passphrase);
    words = [];
    passphrase = again = "";
    step = "done";
    onDone?.();
  } catch (err) {
    error = (err as Error).message;
  } finally {
    busy = false;
  }
}
</script>

<Dialog bind:open title={titles[step]} width={520}>
  {#if step === "about"}
    <p class="lead">
      Encrypted things are locked on your device before they reach the server. The server keeps
      them, but can't read them.
    </p>
    <div class="cols">
      <section class="good">
        <h3><Icon name="lock" size={16} /> Kept from others</h3>
        <ul>
          <li>What is in your encrypted files and photos</li>
          <li>Their names, dates, places, people, albums and tags</li>
          <li>From whoever runs this server, from someone with its disks or backups, and from other users</li>
        </ul>
      </section>
      <section class="plain">
        <h3><Icon name="info" size={16} /> Not hidden</h3>
        <ul>
          <li>How many things there are, how big, and when they changed</li>
          <li>Which folder they are in, and that you use encryption</li>
        </ul>
      </section>
    </div>
    <div class="note">
      <strong>The weak spot of this web app:</strong> its code comes from the server. Whoever runs
      the server could change it to take your key. The phone and computer apps, when they come,
      don't have this weak spot.
    </div>
    <div class="note warn">
      <strong>There is no way back without your key.</strong> If you lose both your passphrase and
      your 24 recovery words, your encrypted things are gone for good. Nobody can get them back,
      not the server's admin either.
    </div>
    <label class="check">
      <input type="checkbox" bind:checked={understood} />
      <span>I understand. I'll write down my recovery words and keep them safe.</span>
    </label>
  {:else if step === "words"}
    <p class="lead">
      Write these 24 words down on paper, in order, and keep them somewhere safe. With them you
      get your key back if you forget your passphrase. They are shown only now.
    </p>
    <ol class="grid">
      {#each words as word, i (i)}
        <li><span>{i + 1}</span>{word}</li>
      {/each}
    </ol>
    <p class="muted small">Anyone who has these words can read your encrypted things. Don't keep them in a photo or an email.</p>
  {:else if step === "check"}
    <form id="seal-check" class="form" onsubmit={check}>
      <p class="lead">To be sure you have them, type these three words from your list.</p>
      {#each asked as n, i (n)}
        <label class="field">
          <span>Word {n + 1}</span>
          <input class="input" bind:value={answers[i]} autocomplete="off" autocapitalize="none" spellcheck="false" required />
        </label>
      {/each}
      {#if error}<p class="error-box" role="alert">{error}</p>{/if}
    </form>
  {:else if step === "passphrase"}
    <form id="seal-pass" class="form" onsubmit={finish}>
      <p class="lead">
        You'll type it to unlock your encrypted things. It is not your sign-in password, and the
        server never sees it. Someone with a copy of the server could try to guess it, so make it
        long: a few unrelated words are good.
      </p>
      <label class="field">
        <span>Passphrase</span>
        <input class="input" type="password" bind:value={passphrase} autocomplete="new-password" minlength="10" required />
      </label>
      <div class="meter s{strength.score}" aria-live="polite">
        <div class="bars"><i></i><i></i><i></i><i></i></div>
        <small><strong>{passphrase ? strength.label : "At least 10 characters"}</strong>{passphrase ? ` · ${strength.hint}` : ""}</small>
      </div>
      <label class="field">
        <span>The same again</span>
        <input class="input" type="password" bind:value={again} autocomplete="new-password" required />
      </label>
      {#if error}<p class="error-box" role="alert">{error}</p>{/if}
    </form>
  {:else}
    <div class="done">
      <span class="badge"><Icon name="lock" size={28} /></span>
      <p>
        Your key is made and this browser is unlocked. Encrypted things show a small lock.
        To lock them again: your name → Encryption → Lock.
      </p>
    </div>
  {/if}

  {#snippet actions()}
    {#if step === "about"}
      <button type="button" class="btn quiet" onclick={() => (open = false)}>Not now</button>
      <button type="button" class="btn" disabled={!understood} onclick={showWords}>Show my recovery words</button>
    {:else if step === "words"}
      <button type="button" class="btn" onclick={toCheck}>I wrote them down</button>
    {:else if step === "check"}
      <button type="button" class="btn quiet" onclick={() => { error = ""; step = "words"; }}>Show the words again</button>
      <button class="btn" form="seal-check">Next</button>
    {:else if step === "passphrase"}
      <button type="button" class="btn quiet" onclick={() => (step = "check")} disabled={busy}>Back</button>
      <button class="btn" form="seal-pass" disabled={busy || strength.score === 0 || !again}>
        {busy ? "Making your key…" : "Turn on encryption"}
      </button>
    {:else}
      <button type="button" class="btn" onclick={() => (open = false)}>Done</button>
    {/if}
  {/snippet}
</Dialog>

<style>
  .lead {
    margin: 0;
    color: var(--ink-2);
  }
  .muted {
    color: var(--muted);
  }
  .small {
    font-size: 13px;
    margin: 0;
  }
  .cols {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    gap: 10px;
  }
  .cols section {
    padding: 12px 14px;
    border-radius: 12px;
    background: var(--surface-2);
  }
  .cols h3 {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0 0 6px;
    font: 600 14px var(--body);
  }
  .cols .good h3 {
    color: var(--good);
  }
  .cols .plain h3 {
    color: var(--muted);
  }
  .cols ul {
    margin: 0;
    padding-left: 18px;
    display: grid;
    gap: 4px;
    font-size: 13.5px;
    color: var(--ink-2);
  }
  .note {
    padding: 10px 14px;
    border-left: 3px solid var(--line-strong);
    font-size: 13.5px;
    color: var(--ink-2);
  }
  .note.warn {
    border-color: var(--warn);
  }
  .check {
    align-items: flex-start;
  }
  .check input {
    margin-top: 2px;
    flex: none;
  }
  .grid {
    list-style: none;
    margin: 0;
    padding: 14px;
    border-radius: 12px;
    background: var(--surface-2);
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px 14px;
    font: 15px/1.4 var(--mono);
    user-select: text;
  }
  .grid li {
    display: flex;
    gap: 8px;
    align-items: baseline;
  }
  .grid span {
    color: var(--faint);
    font-size: 12px;
    min-width: 18px;
    text-align: right;
  }
  @media (max-width: 420px) {
    .grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  .form {
    display: grid;
    gap: 14px;
  }
  .meter {
    display: grid;
    gap: 6px;
    margin-top: -6px;
  }
  .meter small {
    color: var(--muted);
    font-size: 12.5px;
  }
  .bars {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 4px;
  }
  .bars i {
    height: 4px;
    border-radius: 2px;
    background: var(--line-strong);
  }
  .s1 .bars i:nth-child(-n + 1) {
    background: var(--bad);
  }
  .s2 .bars i:nth-child(-n + 2) {
    background: var(--warn);
  }
  .s3 .bars i:nth-child(-n + 3),
  .s4 .bars i {
    background: var(--good);
  }
  .done {
    display: grid;
    justify-items: center;
    text-align: center;
    gap: 10px;
    padding: 8px 0;
  }
  .done p {
    margin: 0;
    color: var(--ink-2);
  }
  .badge {
    display: grid;
    place-items: center;
    width: 56px;
    height: 56px;
    border-radius: 50%;
    background: var(--accent-soft);
    color: var(--accent);
  }
</style>
