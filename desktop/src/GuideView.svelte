<script lang="ts">
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { onDestroy } from "svelte";
import * as api from "./api.ts";
import { bytes, when } from "./format.ts";
import Glyph from "./Glyph.svelte";
import {
  advance,
  type Context,
  current,
  expand,
  hintsFor,
  type PhoneInfo,
  pickPhone,
  type RemoteStat,
} from "./guides/engine.ts";
import type { Guide } from "./guides/index.ts";
import TargetPicker from "./TargetPicker.svelte";

let {
  guide,
  phones,
  chosen,
  onclose,
}: { guide: Guide; phones: PhoneInfo[]; chosen: string | undefined; onclose: () => void } =
  $props();

const TARGET_KEY = "target";

/** What to do when the phone is there but can't be used. */
const trouble: Partial<Record<PhoneInfo["state"], string>> = {
  busy: "Another program holds the phone (another adb, or a phone tool). Close it, then unplug the phone and plug it in again.",
  noperm:
    "This computer doesn't let the app use the phone's USB connection. On Windows: install the phone's USB driver (Pixels: Google USB Driver). On Linux: add the udev rules for Android phones (android-sdk-platform-tools-common, or android-udev). Then plug the phone in again.",
  offline: "The phone doesn't answer. Unplug it, unlock it and plug it in again.",
};
let done = $state(new Set<string>());
const vars: Record<string, string> = {};
let target = $state<api.Target | undefined>(savedTarget());
let picking = $state(false);
let copied = $state(false);
let startedAt = Date.now() / 1000;
let hints = $state<string[]>([]);
let about = $state<RemoteStat | null>(null);
let progress = $state<api.Progress | null>(null);
let summary = $state<api.Summary | null>(null);
let copying = $state(false);
let error = $state<string | null>(null);
/** Why the copy failed: stays until the next one, while `error` is of the last look at the phone. */
let copyError = $state<string | null>(null);

const phone = $derived(pickPhone(phones, chosen));
const step = $derived(current(guide, done));
const index = $derived(step ? guide.steps.indexOf(step) : guide.steps.length);
const share = $derived(
  progress?.bytesTotal ? Math.min(100, (100 * progress.bytes) / progress.bytesTotal) : 0,
);

/** The place chosen before; a plain path from before servers is a folder. */
function savedTarget(): api.Target | undefined {
  const saved = localStorage.getItem(TARGET_KEY);
  if (!saved) return undefined;
  try {
    const t = JSON.parse(saved) as api.Target;
    if (typeof t === "object" && t !== null && ("folder" in t || "server" in t)) return t;
  } catch {}
  return { folder: saved };
}

const label = (t: api.Target) => ("folder" in t ? t.folder : `Allod server: ${t.server}`);

function context(): Context {
  const id = phone?.id;
  return {
    phones,
    phone,
    vars,
    target: target && label(target),
    copied,
    startedAt,
    now: Date.now() / 1000,
    stat: (path) => (id ? api.stat(id, path) : Promise.resolve(null)),
    findDir: (name) => (id ? api.findDir(id, name) : Promise.resolve(null)),
  };
}

// Checks again every two seconds, and moves on when the step is done.
let busy = false;
async function tick() {
  if (busy || copying) return;
  busy = true;
  try {
    const ctx = context();
    const moved = await advance(guide, done, ctx);
    if (moved.length > 0) {
      done = new Set(done);
      startedAt = ctx.startedAt;
    }
    const s = current(guide, done);
    hints = s ? await hintsFor(s, ctx) : [];
    const path = s?.about ? expand(s.about.path, vars) : undefined;
    about = path && phone ? await api.stat(phone.id, path) : null;
    error = null;
  } catch (e) {
    error = String(e);
  } finally {
    busy = false;
  }
}
tick();
const timer = setInterval(tick, 2000);
onDestroy(() => {
  clearInterval(timer);
  if (copying) api.cancelBackup();
});

function skip() {
  if (!step) return;
  done = new Set([...done, step.id]);
  startedAt = Date.now() / 1000;
  tick();
}

function chooseTarget(t: api.Target) {
  target = t;
  picking = false;
  localStorage.setItem(TARGET_KEY, JSON.stringify(t));
  tick();
}

async function start() {
  if (!phone || !target || copying) return;
  const paths = guide.copy.map((p) => expand(p, vars)).filter((p): p is string => p !== undefined);
  copying = true;
  picking = false;
  summary = null;
  progress = null;
  copyError = null;
  try {
    summary = await api.backup(
      { id: phone.id, paths, target, phone: phone.model ?? phone.id },
      (p) => (progress = p),
    );
    if (!summary.cancelled && summary.failed.length === 0) copied = true;
  } catch (e) {
    copyError = String(e);
    progress = null;
  } finally {
    copying = false;
    tick();
  }
}
</script>

<div class="guide" style:--tint={guide.tint}>
  <button class="back" onclick={onclose} disabled={copying}><Glyph name="back" size={16} /> All tasks</button>

  <header>
    <span class="tile"><Glyph name={guide.icon} size={26} /></span>
    <div>
      <h1>{guide.title}</h1>
      <p>{guide.summary}</p>
    </div>
  </header>

  <div class="meter" aria-label="Progress">
    {#each guide.steps as s, i (s.id)}
      <i class:full={i < index} class:now={i === index}></i>
    {/each}
  </div>

  <ol class="rail">
    {#each guide.steps as s, i (s.id)}
      <li class:done={i < index} class:now={i === index}>
        <span class="n">
          {#if i < index}<Glyph name="check" size={14} stroke={2.6} />{:else}{i + 1}{/if}
        </span>
        <div class="body">
          <strong>{s.title}</strong>
          {#if i === index}
            {#each s.text as p}
              <p>{p}</p>
            {/each}
            {#if (s.check.kind === "phone-seen" || s.check.kind === "phone-ready") && phone && trouble[phone.state]}
              <p class="note bad"><Glyph name="alert" size={16} /> {trouble[phone.state]}</p>
            {/if}
            {#each hints as h}
              <p class="note bad"><Glyph name="alert" size={16} /> {h}</p>
            {/each}
            {#if s.about}
              <div class="fact">
                <span>{s.about.label}</span>
                <b>{about ? `${when(about.mtime)} · ${bytes(about.size)}` : "none yet"}</b>
              </div>
            {/if}
            {#if s.check.kind === "target" || s.check.kind === "copied"}
              <div class="fact">
                <Glyph name="folder" size={16} />
                <b class="path">{target ? label(target) : "Nothing chosen yet"}</b>
              </div>
            {/if}

            {#if s.check.kind === "target" || (s.check.kind === "copied" && picking)}
              <TargetPicker onchoose={chooseTarget} />
            {/if}
            {#if s.check.kind === "copied" && progress?.stage === "listing"}
              <p class="current">Looking at what is on the phone and what is there already…</p>
            {:else if s.check.kind === "copied" && progress?.stage === "hashing"}
              <p class="current">
                Asking the server what it has: {progress.files} of {progress.filesTotal} files looked at
                on the phone
              </p>
            {:else if s.check.kind === "copied" && progress}
              <div class="progress">
                <div class="bar"><i style:width="{share}%"></i></div>
                <div class="numbers">
                  <span>{progress.files} of {progress.filesTotal} files</span>
                  <span>{bytes(progress.bytes)} of {bytes(progress.bytesTotal)}</span>
                </div>
                {#if progress.current}<p class="current">{progress.current}</p>{/if}
              </div>
            {/if}
            {#if s.check.kind === "copied" && copyError}
              <p class="note bad"><Glyph name="alert" size={16} /> {copyError}</p>
            {/if}
            {#if summary && !copied}
              <p class="note bad">
                <Glyph name="alert" size={16} />
                <span>
                  {summary.cancelled ? "Stopped. " : ""}
                  {#if summary.failed.length > 0}
                    {summary.failed.length} files couldn't be copied (the phone unplugged?). Start again
                    for the rest.<br />
                    {#each summary.failed.slice(0, 3) as [path, why]}{path}: {why}<br />{/each}
                  {/if}
                </span>
              </p>
            {/if}

            <div class="actions">
              {#if s.open && phone?.state === "ready"}
                <button
                  class="btn"
                  onclick={() => phone && s.open && api.openApp(phone.id, s.open.package)}
                >
                  {s.open.label}
                </button>
              {/if}
              {#if s.check.kind === "copied"}
                {#if copying}
                  <button class="btn ghost" onclick={() => api.cancelBackup()}>Stop</button>
                {:else}
                  <button class="btn" disabled={phone?.state !== "ready"} onclick={start}>
                    <Glyph name="download" size={16} /> Start copying
                  </button>
                  {#if !picking}
                    <button class="btn quiet" onclick={() => (picking = true)}>Another place</button>
                  {/if}
                {/if}
              {/if}
              {#if s.skip}
                <button class="btn quiet" onclick={skip}>{s.skip}</button>
              {/if}
              {#if s.check.kind === "done"}
                <button class="btn" onclick={skip}>Done</button>
              {/if}
            </div>

            {#if s.check.kind !== "target" && s.check.kind !== "copied" && s.check.kind !== "done"}
              <p class="watching"><span class="pulse"></span> Watching the phone; this moves on by itself.</p>
            {/if}
          {/if}
        </div>
      </li>
    {/each}
  </ol>

  {#if error}
    <p class="note bad"><Glyph name="alert" size={16} /> {error}</p>
  {/if}

  {#if !step}
    <section class="end">
      <span class="badge"><Glyph name="check" size={28} stroke={2.4} /></span>
      <h2>All done.</h2>
      {#if summary}
        <div class="stats">
          <div><b>{summary.copied}</b><span>files copied</span></div>
          <div><b>{bytes(summary.bytes)}</b><span>new</span></div>
          {#if summary.kept > 0}<div><b>{summary.kept}</b><span>older copies kept</span></div>{/if}
          {#if summary.known > 0}<div><b>{summary.known}</b><span>on the server already</span></div>{/if}
          {#if summary.refused > 0}<div><b>{summary.refused}</b><span>not photos, left out</span></div>{/if}
        </div>
      {/if}
      {#each guide.after as p}
        <p>{p}</p>
      {/each}
      {#if summary?.folder}
        <div class="actions">
          <button class="btn" onclick={() => summary?.folder && revealItemInDir(summary.folder)}>
            <Glyph name="folder" size={16} /> Show the copy
          </button>
          <button class="btn quiet" onclick={onclose}>Another task</button>
        </div>
      {/if}
      <p class="muted">When you are done with the phone, you can turn USB debugging off again.</p>
    </section>
  {/if}
</div>

<style>
  .guide {
    margin-top: 28px;
    animation: rise 0.4s var(--ease) both;
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border: 0;
    background: none;
    font: inherit;
    font-size: 14px;
    color: var(--muted);
    cursor: pointer;
    padding: 4px 0;
  }
  .back:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .back:not(:disabled):hover {
    color: var(--ink);
  }
  header {
    display: flex;
    align-items: center;
    gap: 16px;
    margin: 18px 0 22px;
  }
  .tile {
    display: grid;
    place-items: center;
    flex: none;
    width: 56px;
    height: 56px;
    border-radius: 16px;
    color: var(--tint);
    background: color-mix(in srgb, var(--tint) 15%, transparent);
  }
  h1 {
    font-family: var(--display);
    font-weight: 500;
    font-size: 34px;
    letter-spacing: -0.015em;
    margin: 0;
    line-height: 1.1;
  }
  header p {
    margin: 4px 0 0;
    color: var(--muted);
  }
  .meter {
    display: flex;
    gap: 6px;
    margin-bottom: 22px;
  }
  .meter i {
    flex: 1;
    height: 4px;
    border-radius: 2px;
    background: var(--paper-2);
    transition: background 0.4s var(--ease);
  }
  .meter i.full {
    background: var(--tint);
  }
  .meter i.now {
    background: color-mix(in srgb, var(--tint) 40%, var(--paper-2));
  }
  .rail {
    list-style: none;
    margin: 0;
    padding: 0;
    position: relative;
  }
  .rail li {
    position: relative;
    display: flex;
    gap: 16px;
    padding: 10px 0 10px;
  }
  /* The line between the numbers. */
  .rail li:not(:last-child)::before {
    content: "";
    position: absolute;
    left: 15px;
    top: 42px;
    bottom: -10px;
    width: 2px;
    background: var(--line-strong);
  }
  .rail li.done::before {
    background: var(--tint);
  }
  .n {
    flex: none;
    position: relative;
    z-index: 1;
    width: 32px;
    height: 32px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    font-size: 13px;
    font-weight: 600;
    color: var(--muted);
    background: var(--paper);
    border: 2px solid var(--line-strong);
    transition: all 0.3s var(--ease);
  }
  li.done .n {
    background: var(--tint);
    border-color: var(--tint);
    color: var(--accent-ink);
  }
  li.now .n {
    border-color: var(--tint);
    color: var(--tint);
    box-shadow: 0 0 0 5px color-mix(in srgb, var(--tint) 16%, transparent);
  }
  .body {
    flex: 1;
    min-width: 0;
    padding-top: 5px;
  }
  .body strong {
    font-size: 15px;
    color: var(--muted);
  }
  li.done .body strong {
    color: var(--ink-2);
    font-weight: 500;
  }
  li.now .body {
    padding: 18px 20px 18px;
    margin-top: -6px;
    border-radius: var(--radius);
    background: var(--raised);
    border: 1px solid var(--line);
    box-shadow: var(--shadow);
    display: flex;
    flex-direction: column;
    gap: 10px;
    animation: rise 0.35s var(--ease) both;
  }
  li.now .body strong {
    font-size: 18px;
    color: var(--ink);
  }
  .body p {
    margin: 0;
    line-height: 1.55;
    color: var(--ink-2);
  }
  .note {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    font-size: 14px;
  }
  .note.bad {
    color: var(--bad);
    background: color-mix(in srgb, var(--bad) 10%, transparent);
  }
  .note :global(svg) {
    flex: none;
    margin-top: 2px;
  }
  .fact {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    font-size: 14px;
    color: var(--muted);
  }
  .fact b {
    color: var(--ink);
    font-weight: 500;
  }
  .fact .path {
    font-family: var(--mono);
    font-size: 13px;
    word-break: break-all;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 4px;
  }
  .actions .btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .watching {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: var(--muted) !important;
  }
  .pulse {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--tint);
    animation: pulse 1.6s var(--ease) infinite;
  }
  .progress {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .progress .bar {
    height: 8px;
    border-radius: 4px;
    background: var(--paper-2);
    overflow: hidden;
  }
  .progress .bar i {
    display: block;
    height: 100%;
    border-radius: 4px;
    background: linear-gradient(90deg, var(--tint), color-mix(in srgb, var(--tint) 60%, white));
    transition: width 0.3s var(--ease);
  }
  .numbers {
    display: flex;
    justify-content: space-between;
    font-size: 13px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .current {
    font-family: var(--mono);
    font-size: 12px !important;
    color: var(--faint) !important;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .end {
    margin-top: 16px;
    padding: 28px;
    border-radius: var(--radius);
    background: var(--raised);
    box-shadow: var(--shadow);
    display: flex;
    flex-direction: column;
    gap: 10px;
    animation: rise 0.4s var(--ease) both;
  }
  .badge {
    display: grid;
    place-items: center;
    width: 56px;
    height: 56px;
    border-radius: 50%;
    color: var(--accent-ink);
    background: var(--good);
    box-shadow: 0 0 0 8px color-mix(in srgb, var(--good) 16%, transparent);
  }
  .end h2 {
    font-family: var(--display);
    font-weight: 500;
    font-size: 28px;
    margin: 8px 0 0;
  }
  .end p {
    margin: 0;
    color: var(--ink-2);
    line-height: 1.55;
  }
  .stats {
    display: flex;
    gap: 28px;
    margin: 6px 0;
  }
  .stats div {
    display: flex;
    flex-direction: column;
  }
  .stats b {
    font-family: var(--display);
    font-size: 26px;
    font-weight: 500;
  }
  .stats span,
  .muted {
    color: var(--muted) !important;
    font-size: 13px;
  }
  /* Only a slide: a window in the background doesn't run animations, and nothing may stay hidden. */
  @keyframes rise {
    from {
      transform: translateY(6px);
    }
  }
  @keyframes pulse {
    50% {
      opacity: 0.3;
    }
  }
</style>
