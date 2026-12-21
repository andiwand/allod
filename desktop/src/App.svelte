<script lang="ts">
import { onDestroy } from "svelte";
import * as api from "./api.ts";
import Glyph from "./Glyph.svelte";
import GuideView from "./GuideView.svelte";
import type { PhoneInfo } from "./guides/engine.ts";
import { type Guide, guides } from "./guides/index.ts";
import Mark from "./Mark.svelte";

let phones = $state<PhoneInfo[]>([]);
let adbError = $state<string | null>(null);
let guide = $state<Guide | null>(null);
// The phone chosen when there are several; else the first ready one is used.
let chosen = $state<string | undefined>(undefined);

// The phones, looked at every two seconds: plugged in, allowed, unplugged.
async function look() {
  try {
    phones = await api.phones();
    adbError = null;
  } catch (e) {
    adbError = String(e);
  }
}
look();
const timer = setInterval(look, 2000);
onDestroy(() => clearInterval(timer));

const android = guides.filter((g) => g.platform === "android");
const iphone = guides.filter((g) => g.platform === "iphone");
const ready = $derived(phones.filter((p) => p.state === "ready"));
const name = (p: PhoneInfo) => p.model ?? p.id;
</script>

<div class="shell">
  <header class="top">
    <div class="brand">
      <Mark />
      <span>Phone backup</span>
    </div>
    <div class="phone" class:on={ready.length > 0} class:waiting={ready.length === 0 && phones.length > 0}>
      <span class="dot"></span>
      <Glyph name="phone" size={16} />
      {#if ready.length > 1}
        <select bind:value={chosen} aria-label="Phone">
          {#each ready as p (p.id)}
            <option value={p.id}>{name(p)}</option>
          {/each}
        </select>
      {:else if ready.length === 1 && ready[0]}
        <span>{name(ready[0])}</span>
      {:else if phones.length > 0}
        <span>Waiting to be allowed</span>
      {:else}
        <span>No phone</span>
      {/if}
    </div>
  </header>

  {#if adbError}
    <p class="error-box">Can't reach adb: {adbError}</p>
  {/if}

  {#if guide}
    <svelte:boundary>
      <GuideView {guide} {phones} {chosen} onclose={() => (guide = null)} />
      {#snippet failed(e, reset)}
        <div class="error-box">
          <p>Something went wrong: {String(e)}</p>
          <button class="btn small" onclick={() => { reset(); guide = null; }}>Back to the tasks</button>
        </div>
      {/snippet}
    </svelte:boundary>
  {:else}
    <section class="hero">
      <h1>Get what's yours <em>off your phone.</em></h1>
      <p>
        Pick what you want. The app shows what to do on the phone, checks each step by itself, and
        copies only what is new.
      </p>
    </section>

    <h2 class="kicker">Android</h2>
    <div class="tasks">
      {#each android as g, i (g.id)}
        <button class="task" style:--tint={g.tint} style:--i={i} onclick={() => (guide = g)}>
          <span class="tile"><Glyph name={g.icon} size={22} /></span>
          <strong>{g.title}</strong>
          <span class="summary">{g.summary}</span>
          <span class="go">Start <Glyph name="right" size={14} stroke={2.2} /></span>
        </button>
      {/each}
    </div>

    <h2 class="kicker">iPhone <span class="soon">coming</span></h2>
    <div class="tasks">
      {#each iphone as g, i (g.id)}
        <div class="task off" style:--tint={g.tint} style:--i={i + android.length}>
          <span class="tile"><Glyph name={g.icon} size={22} /></span>
          <strong>{g.title}</strong>
          <span class="summary">{g.summary}</span>
        </div>
      {/each}
    </div>

    <p class="promise">
      <Glyph name="lock" size={15} />
      Nothing is installed on the phone, and nothing on it is changed. Keys are never stored.
    </p>
  {/if}
</div>

<style>
  /* On the page, not the body: the glow stays put and has no seam when the list scrolls. */
  :global(html) {
    background:
      radial-gradient(1200px 500px at 85% -10%, var(--accent-soft), transparent 60%),
      radial-gradient(900px 500px at -10% 110%, color-mix(in srgb, var(--messages) 10%, transparent), transparent 60%),
      var(--paper);
    background-attachment: fixed;
  }
  :global(body) {
    margin: 0;
    background: transparent;
    font-family: var(--body);
    color: var(--ink);
  }
  .shell {
    max-width: 820px;
    margin: 0 auto;
    padding: 18px 28px 48px;
  }
  .top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-weight: 600;
    color: var(--accent);
  }
  .brand span {
    color: var(--ink);
    letter-spacing: 0.01em;
  }
  .phone {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 14px 6px 12px;
    border-radius: 999px;
    background: var(--raised);
    border: 1px solid var(--line);
    box-shadow: var(--shadow-sm);
    font-size: 14px;
    color: var(--muted);
    max-width: 280px;
  }
  .phone.on {
    color: var(--ink);
  }
  .phone .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--faint);
    flex: none;
  }
  .phone.on .dot {
    background: var(--good);
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--good) 20%, transparent);
  }
  .phone.waiting .dot {
    background: var(--warn);
    animation: pulse 1.6s var(--ease) infinite;
  }
  .phone select {
    border: 0;
    background: transparent;
    font: inherit;
    color: inherit;
    padding: 0;
    max-width: 200px;
    cursor: pointer;
  }
  .phone span:last-child {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hero {
    margin: 56px 0 36px;
  }
  .hero h1 {
    font-family: var(--display);
    font-weight: 500;
    font-size: 46px;
    line-height: 1.05;
    letter-spacing: -0.02em;
    margin: 0 0 14px;
  }
  .hero em {
    color: var(--accent);
    font-style: italic;
  }
  .hero p {
    margin: 0;
    max-width: 560px;
    color: var(--ink-2);
    font-size: 17px;
    line-height: 1.55;
  }
  .kicker {
    font-size: 12px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.12em;
    color: var(--muted);
    margin: 30px 0 12px;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .soon {
    text-transform: none;
    letter-spacing: 0;
    font-weight: 500;
    padding: 2px 9px;
    border-radius: 999px;
    background: var(--paper-2);
  }
  .tasks {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
    gap: 14px;
  }
  .task {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    text-align: left;
    padding: 18px 18px 16px;
    border-radius: var(--radius);
    background: var(--surface);
    border: 1px solid var(--line);
    box-shadow: var(--shadow-sm);
    font: inherit;
    color: inherit;
    cursor: pointer;
    overflow: hidden;
    transition:
      transform 0.25s var(--ease),
      box-shadow 0.25s var(--ease),
      border-color 0.25s var(--ease);
    animation: rise 0.5s var(--ease) both;
    animation-delay: calc(var(--i) * 50ms);
  }
  .task::after {
    content: "";
    position: absolute;
    inset: auto -30% -60% auto;
    width: 180px;
    height: 180px;
    border-radius: 50%;
    background: radial-gradient(color-mix(in srgb, var(--tint) 22%, transparent), transparent 70%);
    opacity: 0;
    transition: opacity 0.3s var(--ease);
    pointer-events: none;
  }
  button.task:hover {
    transform: translateY(-3px);
    box-shadow: var(--shadow);
    border-color: color-mix(in srgb, var(--tint) 40%, var(--line));
  }
  button.task:hover::after {
    opacity: 1;
  }
  .tile {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    border-radius: 12px;
    margin-bottom: 8px;
    color: var(--tint);
    background: color-mix(in srgb, var(--tint) 15%, transparent);
  }
  .task strong {
    font-size: 16px;
  }
  .summary {
    color: var(--muted);
    font-size: 14px;
    line-height: 1.45;
  }
  .go {
    margin-top: auto;
    padding-top: 10px;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 13px;
    font-weight: 600;
    color: var(--tint);
    opacity: 0.75;
    transition:
      gap 0.25s var(--ease),
      opacity 0.25s var(--ease);
  }
  button.task:hover .go {
    gap: 8px;
    opacity: 1;
  }
  .task.off {
    cursor: default;
    background: transparent;
    border-style: dashed;
    box-shadow: none;
  }
  .task.off .tile {
    filter: grayscale(0.6);
    opacity: 0.7;
  }
  .task.off strong {
    color: var(--ink-2);
  }
  .promise {
    margin: 40px 0 0;
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--muted);
    font-size: 13px;
  }
  /* Only a slide: a window in the background doesn't run animations, and nothing may stay hidden. */
  @keyframes rise {
    from {
      transform: translateY(8px);
    }
  }
  @keyframes pulse {
    50% {
      opacity: 0.35;
    }
  }
</style>
