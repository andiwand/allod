<script lang="ts">
// A conversation: one chat, or the same conversation from several services blended into one
// timeline. Sources can be switched on and off; bubbles show where a message came from.
import {
  bytes,
  colorFor,
  Dialog,
  downloadZip,
  formatDay,
  formatShortDay,
  formatTime,
  get,
  Icon,
  plural,
  post,
  put,
} from "@allod/web-ui";
import { tick, untrack } from "svelte";
import { learn, numberOf, who } from "./names.svelte.ts";
import {
  type BlendedMessage,
  type ChatSummary,
  cursor,
  mediaUrl,
  reactionGroups,
  service,
} from "./services.ts";

let {
  library,
  title,
  sources,
  allChats,
  canWrite = false,
  focusTime,
  onBack,
  onChanged,
  onDelete,
}: {
  library: number;
  title: string;
  sources: ChatSummary[];
  allChats: ChatSummary[];
  canWrite?: boolean;
  focusTime?: string;
  onBack?: () => void;
  onChanged?: () => void;
  onDelete?: () => void;
} = $props();

const PAGE = 250;
let messages: BlendedMessage[] = $state([]);
let older = $state(false);
let newer = $state(false);
let loading = $state(false);
let error = $state("");
let scroller: HTMLElement | undefined = $state();
let highlight: string | undefined = $state();
let lightbox: string | undefined = $state();
let hidden: string[] = $state([]);
let showSources = $state(false);
let pickMe: ChatSummary | undefined = $state();
let confirmDelete = $state(false);
let selected: BlendedMessage | undefined = $state();
let linkChoice = $state("");
let mes: Record<string, string | undefined> = $state({});

const key = $derived(sources.map((s) => s.folder).join("|"));
const enabled = $derived(sources.filter((s) => !hidden.includes(s.folder)));
const multi = $derived(sources.length > 1);
const total = $derived(enabled.reduce((n, s) => n + s.count, 0));
const first = $derived(
  enabled
    .map((s) => s.first ?? "")
    .filter(Boolean)
    .sort()[0],
);
const people = $derived([...new Set(enabled.flatMap((s) => s.participants))]);
const group = $derived(enabled.some((s) => s.kind === "group") || people.length > 2);

$effect(() => {
  // A new conversation: all sources on. Not when the same one is refreshed.
  void key;
  untrack(() => {
    hidden = [];
    mes = Object.fromEntries(sources.map((s) => [s.folder, s.me]));
  });
});

function url(params: { before?: string; after?: string; around?: string }) {
  const q = new URLSearchParams();
  for (const s of enabled) q.append("c", s.folder);
  q.set("limit", String(PAGE));
  if (params.before) q.set("before", params.before);
  if (params.after) q.set("after", params.after);
  if (params.around) q.set("around", params.around);
  return `/api/messages/${library}/blend?${q}`;
}

/** Counts loads, so an answer for a conversation no longer shown is dropped. */
let generation = 0;
type Page = {
  messages: BlendedMessage[];
  older: boolean;
  newer: boolean;
  names?: Record<string, string>;
};
const idOf = (m: { folder: string; id: string }) => `${m.folder}\u0000${m.id}`;

async function load(around?: string) {
  const gen = ++generation;
  highlight = undefined;
  if (enabled.length === 0) {
    messages = [];
    older = newer = false;
    loading = false;
    return;
  }
  loading = true;
  error = "";
  try {
    const res = await get<Page>(url(around ? { around } : {}));
    learn(res.names);
    if (gen !== generation) return;
    messages = res.messages;
    older = res.older;
    newer = res.newer;
    await tick();
    if (around) {
      const at = Date.parse(around);
      const target = res.messages.find((m) => Date.parse(m.time) >= at) ?? res.messages.at(-1);
      highlight = target && idOf(target);
      document
        .getElementById(`m-${target?.folder}-${target?.id}`)
        ?.scrollIntoView({ block: "center" });
    } else if (scroller) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  } catch (e) {
    if (gen === generation) error = (e as Error).message;
  } finally {
    if (gen === generation) loading = false;
  }
}

const enabledKey = $derived(enabled.map((s) => s.folder).join("|"));
$effect(() => {
  // Load again when the conversation, its shown sources or the time to show change.
  void enabledKey;
  const at = focusTime;
  untrack(() => load(at));
});

async function loadOlder() {
  if (loading || !older || !scroller || !messages[0]) return;
  const gen = generation;
  loading = true;
  const height = scroller.scrollHeight;
  try {
    const res = await get<Page>(url({ before: cursor(messages[0]) }));
    learn(res.names);
    if (gen !== generation) return;
    messages = [...res.messages, ...messages];
    older = res.older;
    await tick();
    scroller.scrollTop += scroller.scrollHeight - height;
  } catch (e) {
    if (gen === generation) error = (e as Error).message;
  } finally {
    if (gen === generation) loading = false;
  }
}

/** After a jump to a search hit: the messages after the page, as you scroll down. */
async function loadNewer() {
  const last = messages.at(-1);
  if (loading || !newer || !last) return;
  const gen = generation;
  loading = true;
  try {
    const res = await get<Page>(url({ after: cursor(last) }));
    learn(res.names);
    if (gen !== generation) return;
    messages = [...messages, ...res.messages];
    newer = res.newer;
  } catch (e) {
    if (gen === generation) error = (e as Error).message;
  } finally {
    if (gen === generation) loading = false;
  }
}

function scrolled(e: Event) {
  const el = e.currentTarget as HTMLElement;
  if (el.scrollTop < 300) loadOlder();
  else if (el.scrollHeight - el.scrollTop - el.clientHeight < 300) loadNewer();
}

const mine = (m: BlendedMessage) =>
  m.fromMe === true || (mes[m.folder] !== undefined && m.sender === mes[m.folder]);
const sameSpeaker = (a: BlendedMessage | undefined, b: BlendedMessage) =>
  a !== undefined &&
  !a.kind &&
  !b.kind &&
  a.sender === b.sender &&
  a.service === b.service &&
  Math.abs(Date.parse(a.time) - Date.parse(b.time)) < 5 * 60_000;

const rows = $derived.by(() =>
  messages.map((m, i) => {
    const prev = messages[i - 1];
    const next = messages[i + 1];
    const day = !prev || prev.time.slice(0, 10) !== m.time.slice(0, 10);
    const nextDay = next !== undefined && next.time.slice(0, 10) !== m.time.slice(0, 10);
    return {
      m,
      day: day ? formatDay(m.time) : undefined,
      first: day || !sameSpeaker(prev, m),
      last: nextDay || !next || !sameSpeaker(m, next),
    };
  }),
);

function toggle(folder: string) {
  hidden = hidden.includes(folder) ? hidden.filter((f) => f !== folder) : [...hidden, folder];
}

async function setMe(chat: ChatSummary, name: string | null) {
  try {
    await put(`/api/messages/${library}/me`, { folder: chat.folder, me: name });
    mes = { ...mes, [chat.folder]: name ?? undefined };
    pickMe = undefined;
    onChanged?.();
  } catch (e) {
    error = (e as Error).message;
  }
}

async function link() {
  if (!linkChoice) return;
  try {
    await put(`/api/messages/${library}/conversations`, {
      chats: [...sources.map((s) => s.folder), linkChoice],
      title,
    });
    linkChoice = "";
    onChanged?.();
  } catch (e) {
    error = (e as Error).message;
  }
}

async function separate(folder: string) {
  try {
    await post(`/api/messages/${library}/separate`, { folder });
    onChanged?.();
  } catch (e) {
    error = (e as Error).message;
  }
}

async function deleteMessage(m: BlendedMessage) {
  try {
    await post(`/api/messages/${library}/delete`, { folder: m.folder, ids: [m.id] });
    messages = messages.filter((x) => !(x.id === m.id && x.folder === m.folder));
    selected = undefined;
    onChanged?.();
  } catch (e) {
    error = (e as Error).message;
  }
}

const others = $derived(allChats.filter((c) => !sources.some((s) => s.folder === c.folder)));
</script>

<section class="chat">
  <header>
    {#if onBack}<button class="icon-btn" onclick={onBack} aria-label="Back to chats"><Icon name="back" /></button>{/if}
    <div class="who">
      <h2>{title}</h2>
      <p>
        {plural(total, "message")}
        {#if first}· since {formatShortDay(first)}{/if}
        {#if group}· {plural(people.length, "person", "people")}{/if}
      </p>
    </div>
    <div class="sources" role="group" aria-label="Sources">
      {#each sources as s (s.folder)}
        {@const svc = service(s.service)}
        <button
          class="src"
          class:off={hidden.includes(s.folder)}
          style:--c={svc.color}
          onclick={() => multi && toggle(s.folder)}
          aria-pressed={!hidden.includes(s.folder)}
          title={multi ? `Show or hide ${svc.name}` : svc.name}
          disabled={!multi}
        >
          <i></i>{svc.name}
        </button>
      {/each}
    </div>
    <button class="icon-btn" onclick={() => (showSources = true)} aria-label="Sources and settings" title="Sources and settings"><Icon name="more" /></button>
  </header>

  <div class="scroll" bind:this={scroller} onscroll={scrolled}>
    {#if older}<div class="older">{loading ? "Loading…" : "Scroll for older messages"}</div>{/if}
    {#if error}<p class="error-box">{error}</p>{/if}
    {#if enabled.length === 0}<p class="older">All sources are hidden.</p>{/if}
    {#each rows as row (row.m.folder + row.m.id)}
      {@const m = row.m}
      {#if row.day}<div class="day"><span>{row.day}</span></div>{/if}
      {#if m.kind === "system"}
        <div class="system">{who(m.text)}</div>
      {:else}
        <div id="m-{m.folder}-{m.id}" class="msg" class:mine={mine(m)} class:first={row.first} class:last={row.last} class:hl={highlight === idOf(m)}>
          <div class="bubble" class:media-only={!m.text && (m.attachments?.length ?? 0) > 0}>
            {#if group && row.first && !mine(m)}
              <span class="sender" style:color={colorFor(m.sender ?? "")} title={numberOf(m.sender)}>{who(m.sender)}</span>
            {/if}
            {#each m.attachments ?? [] as a (a.file)}
              {@const src = mediaUrl(library, m.folder, a.file)}
              {#if a.kind === "image" || a.kind === "sticker"}
                <button class="media" class:sticker={a.kind === "sticker"} onclick={() => (lightbox = src)} aria-label="Show the {a.kind === 'sticker' ? 'sticker' : 'picture'} larger">
                  <img {src} alt="" loading="lazy" />
                </button>
              {:else if a.kind === "video"}
                <!-- svelte-ignore a11y_media_has_caption -->
                <video class="media" {src} controls preload="metadata"></video>
              {:else if a.kind === "voice" || a.kind === "audio"}
                <div class="audio"><Icon name={a.kind === "voice" ? "mic" : "file"} size={18} /><audio {src} controls preload="none"></audio></div>
              {:else}
                <a class="doc" href={src} download>
                  <Icon name="file" size={22} />
                  <span><strong>{a.file.replace(/^media\//, "")}</strong><small>{bytes(a.size)}</small></span>
                </a>
              {/if}
            {/each}
            {#if m.omitted}<p class="omitted"><Icon name="image" size={15} /> Media not in the export</p>{/if}
            {#if m.text}<p class="text">{m.text}</p>{/if}
            {#if m.reactions?.length}
              <span class="reactions">
                {#each reactionGroups(m) as g (g.emoji)}
                  <span class="reaction" title={g.who.map((w) => who(w)).join(", ")}>{g.emoji}{#if g.who.length > 1}<small>{g.who.length}</small>{/if}</span>
                {/each}
              </span>
            {/if}
            <span class="time">
              {#if multi}<i class="via" style:--c={service(m.service).color} title={service(m.service).name}></i>{/if}
              {m.edited ? "edited · " : ""}{formatTime(m.time)}
            </span>
            {#if canWrite}
              <button class="more" onclick={() => { error = ""; selected = m; }} aria-label="Delete this message"><Icon name="trash" size={14} /></button>
            {/if}
          </div>
        </div>
      {/if}
    {/each}
    {#if newer && !loading}
      <button class="btn ghost small latest" onclick={() => load()}>Jump to the newest messages</button>
    {/if}
  </div>
</section>

<svelte:window onkeydown={(e) => e.key === "Escape" && lightbox && (lightbox = undefined)} />

{#if lightbox}
  <!-- svelte-ignore a11y_autofocus -->
  <button class="lightbox" onclick={() => (lightbox = undefined)} aria-label="Close the picture" autofocus><img src={lightbox} alt="" /></button>
{/if}

<Dialog bind:open={showSources} title={title} width={520}>
  <p class="hint">
    {multi
      ? "This conversation blends chats from several services into one timeline. Switch sources on and off in the header."
      : "One chat. Link the same conversation from another service to see them as one."}
  </p>
  <ul class="srclist">
    {#each sources as s (s.folder)}
      {@const svc = service(s.service)}
      <li>
        <span class="src static" style:--c={svc.color}><i></i>{svc.name}</span>
        <span class="grow"><strong title={numberOf(s.title)}>{who(s.title)}</strong><small>{plural(s.count, "message")} · you: {who(mes[s.folder]) ?? "not set"}</small></span>
        {#if canWrite}
          <button class="btn quiet small" onclick={() => { error = ""; pickMe = s; }}>Who's you?</button>
          {#if multi}<button class="btn quiet small" onclick={() => separate(s.folder)}>Separate</button>{/if}
        {/if}
      </li>
    {/each}
  </ul>
  {#if canWrite && others.length > 0}
    <div class="linkrow">
      <select class="select" bind:value={linkChoice} aria-label="Chat to link">
        <option value="">Link another chat…</option>
        {#each others as c (c.folder)}<option value={c.folder}>{who(c.title)} · {service(c.service).name}</option>{/each}
      </select>
      <button class="btn" onclick={link} disabled={!linkChoice}>Link</button>
    </div>
  {/if}
  {#snippet actions()}
    {#if canWrite}<button class="btn ghost danger-text" onclick={() => { showSources = false; confirmDelete = true; }}><Icon name="trash" size={16} /> Delete…</button>{/if}
    <button class="btn ghost" onclick={() => downloadZip(`/api/messages/${library}/zip`, { folders: sources.map((s) => s.folder), name: title }).catch((e: Error) => (error = e.message))} title="Every picture, video and voice note of this chat, as one zip"><Icon name="download" size={16} /> Media as a zip</button>
    <button class="btn" onclick={() => (showSources = false)}>Done</button>
  {/snippet}
</Dialog>

{#if pickMe}
  {@const chat = pickMe}
  <Dialog bind:open={() => true, (v) => !v && (pickMe = undefined)} title="Which one is you?" width={420}>
    <p class="hint">In {service(chat.service).name}. Your messages then show on the right; this is saved with the chat.</p>
    <div class="people">
      {#each chat.participants as p (p)}
        <button class="btn ghost" class:chosen={mes[chat.folder] === p} onclick={() => setMe(chat, p)} title={numberOf(p)}>{who(p)}</button>
      {/each}
      {#if mes[chat.folder]}<button class="btn quiet" onclick={() => setMe(chat, null)}>None of them</button>{/if}
    </div>
    {#if error}<p class="error-box">{error}</p>{/if}
    {#snippet actions()}<button class="btn ghost" onclick={() => (pickMe = undefined)}>Cancel</button>{/snippet}
  </Dialog>
{/if}

<Dialog bind:open={confirmDelete} title="Delete for good?" width={460}>
  <p>
    {multi ? `All ${sources.length} chats of this conversation` : `“${title}”`}, with {plural(sources.reduce((n, s) => n + s.count, 0), "message")}
    and their media, are removed. Allod keeps only fingerprints, so importing them again won't bring them back.
  </p>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (confirmDelete = false)}>Keep it</button>
    <button class="btn danger" onclick={() => { confirmDelete = false; onDelete?.(); }}>Delete</button>
  {/snippet}
</Dialog>

{#if selected}
  <Dialog bind:open={() => true, (v) => !v && (selected = undefined)} title="Delete this message?" width={420}>
    <p class="quote">{selected.text || "(media)"}</p>
    <p class="hint">It and its media are removed; a fingerprint keeps it from coming back with a later import.</p>
    {#if error}<p class="error-box">{error}</p>{/if}
    {#snippet actions()}
      <button class="btn ghost" onclick={() => (selected = undefined)}>Keep it</button>
      <button class="btn danger" onclick={() => selected && deleteMessage(selected)}>Delete</button>
    {/snippet}
  </Dialog>
{/if}

<style>
  .chat {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-width: 0;
    background: var(--paper);
  }
  header {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 16px 12px 20px;
    border-bottom: 1px solid var(--line);
  }
  .who {
    min-width: 0;
    flex: 1;
  }
  h2 {
    font: 500 21px/1.2 var(--display);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .who p {
    margin: 2px 0 0;
    color: var(--muted);
    font-size: 13px;
  }
  .sources {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    justify-content: flex-end;
  }
  .src {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 10px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--c) 35%, transparent);
    background: color-mix(in srgb, var(--c) 12%, transparent);
    color: color-mix(in srgb, var(--c) 75%, var(--ink));
    font-weight: 600;
    font-size: 12.5px;
    cursor: pointer;
    transition: opacity 0.15s, background 0.15s;
  }
  .src:disabled {
    cursor: default;
  }
  .src i {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--c);
  }
  .src.off {
    opacity: 0.45;
    background: transparent;
    text-decoration: line-through;
  }
  @media (max-width: 640px) {
    .sources {
      display: none;
    }
  }
  .scroll {
    flex: 1;
    overflow-y: auto;
    padding: 16px clamp(12px, 4vw, 48px) 28px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    background-image: radial-gradient(color-mix(in srgb, var(--ink) 4%, transparent) 1px, transparent 1px);
    background-size: 22px 22px;
  }
  .older {
    text-align: center;
    color: var(--muted);
    font-size: 12.5px;
    padding: 8px;
  }
  .day {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    justify-content: center;
    margin: 14px 0 8px;
  }
  .day span {
    padding: 5px 12px;
    border-radius: 999px;
    background: var(--surface);
    border: 1px solid var(--line);
    font-size: 12px;
    font-weight: 600;
    color: var(--ink-2);
    box-shadow: var(--shadow-sm);
  }
  .system {
    align-self: center;
    max-width: 80%;
    text-align: center;
    font-size: 12.5px;
    color: var(--muted);
    padding: 6px 12px;
    margin: 4px 0;
    border-radius: 10px;
    background: var(--hover);
  }
  .msg {
    display: flex;
    margin-top: 1px;
  }
  .msg.first {
    margin-top: 8px;
  }
  .msg.mine {
    justify-content: flex-end;
  }
  .bubble {
    position: relative;
    max-width: min(560px, 78%);
    padding: 7px 12px 6px;
    border-radius: 16px;
    background: var(--surface);
    border: 1px solid var(--line);
    box-shadow: var(--shadow-sm);
    display: grid;
    gap: 6px;
  }
  .msg:not(.mine).last .bubble {
    border-bottom-left-radius: 5px;
  }
  .mine .bubble {
    background: color-mix(in srgb, var(--accent) 16%, var(--surface));
    border-color: color-mix(in srgb, var(--accent) 22%, transparent);
  }
  .mine.last .bubble {
    border-bottom-right-radius: 5px;
  }
  .hl .bubble {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    animation: pulse 1.6s var(--ease) 2;
  }
  @keyframes pulse {
    50% {
      outline-color: transparent;
    }
  }
  .bubble.media-only {
    padding: 4px;
  }
  .reactions {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 4px;
  }
  .reaction {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 7px;
    border-radius: 99px;
    background: var(--surface-2);
    border: 1px solid var(--line);
    font-size: 14px;
    line-height: 1.4;
    cursor: default;
  }
  .reaction small {
    font-size: 11px;
    font-weight: 600;
    color: var(--muted);
  }
  .sender {
    font-size: 12.5px;
    font-weight: 700;
  }
  .text {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    line-height: 1.45;
  }
  .time {
    justify-self: end;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    color: var(--muted);
    margin-top: -2px;
  }
  .via {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--c);
  }
  .media-only .time {
    position: absolute;
    right: 10px;
    bottom: 8px;
    color: #fff;
    background: rgb(0 0 0 / 0.4);
    padding: 1px 6px;
    border-radius: 6px;
  }
  .media {
    display: block;
    padding: 0;
    border: 0;
    background: none;
    cursor: zoom-in;
    border-radius: 12px;
    overflow: hidden;
    max-width: 100%;
  }
  .media img,
  video.media {
    display: block;
    max-width: 100%;
    max-height: 360px;
    border-radius: 12px;
  }
  .media.sticker img {
    max-width: 160px;
  }
  .audio {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--muted);
  }
  .audio audio {
    height: 36px;
    max-width: 260px;
  }
  .doc {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-radius: 10px;
    background: var(--hover);
    color: var(--ink);
  }
  .doc span {
    display: grid;
    min-width: 0;
  }
  .doc strong {
    font-size: 13px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .doc small {
    color: var(--muted);
  }
  .omitted {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
    font-style: italic;
    color: var(--muted);
  }
  .more {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    right: -34px;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    border: 0;
    background: var(--surface);
    color: var(--muted);
    display: grid;
    place-items: center;
    cursor: pointer;
    opacity: 0;
    transition: opacity 0.15s;
    box-shadow: var(--shadow-sm);
  }
  .mine .more {
    right: auto;
    left: -34px;
  }
  .msg:hover .more,
  .more:focus-visible {
    opacity: 1;
  }
  @media (hover: none) {
    .more {
      opacity: 0.7;
    }
  }
  .latest {
    align-self: center;
    margin-top: 14px;
  }
  .lightbox {
    position: fixed;
    inset: 0;
    z-index: 100;
    background: rgb(10 8 6 / 0.92);
    border: 0;
    display: grid;
    place-items: center;
    cursor: zoom-out;
    padding: 24px;
  }
  .lightbox img {
    max-width: 100%;
    max-height: 100%;
    border-radius: 6px;
  }
  .hint {
    margin: 0;
    color: var(--muted);
  }
  .srclist {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  .srclist li {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border-radius: 12px;
    background: var(--hover);
  }
  .src.static {
    cursor: default;
  }
  .grow {
    flex: 1;
    display: grid;
    min-width: 0;
  }
  .grow small {
    color: var(--muted);
  }
  .linkrow {
    display: flex;
    gap: 8px;
  }
  .people {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .people .chosen {
    border-color: var(--accent);
    color: var(--accent);
  }
  .danger-text {
    color: var(--bad);
  }
  .quote {
    margin: 0;
    padding: 10px 14px;
    border-left: 3px solid var(--line-strong);
    color: var(--ink-2);
    white-space: pre-wrap;
  }
</style>
