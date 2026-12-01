<script lang="ts">
import {
  Avatar,
  count,
  Dialog,
  del,
  Empty,
  formatWhen,
  get,
  Icon,
  type Library,
  post,
  qs,
  requireUnlock,
  seal,
  setSealMode,
} from "@allod/web-ui";
import { untrack } from "svelte";
import ChatView from "./ChatView.svelte";
import { learn, who } from "./names.svelte.ts";
import { type ChatSummary, type Conversation, type SearchHit, service } from "./services.ts";

let {
  libraries,
  library,
  open: openChats = [],
  focus,
  navigate,
}: {
  libraries: Library[];
  library: Library;
  /** The chats shown, as one conversation. */
  open?: string[];
  /** A time to scroll to (from a search hit). */
  focus?: string;
  navigate: (path: string) => void;
} = $props();

let chats: ChatSummary[] | undefined = $state();
let conversations: Conversation[] = $state([]);
let error = $state("");
/** Services shown in the list; empty means all. */
let filter: string[] = $state([]);
let query = $state("");
let hits: SearchHit[] | undefined = $state();
let searching = $state(false);
let searchError = $state("");

async function refresh() {
  const id = library.id;
  try {
    const res = await get<{
      chats: ChatSummary[];
      conversations: Conversation[];
      names?: Record<string, string>;
    }>(`/api/messages/${id}/chats`);
    // A quick switch to another archive: the older answer must not win.
    if (id !== library.id) return;
    learn(res.names);
    chats = res.chats;
    conversations = res.conversations;
    // A conversation that was split or linked: follow the chats it now has.
    if (openChats.length > 0) {
      const now = res.conversations.find((c) => c.chats.includes(openChats[0] as string));
      if (now && now.chats.join("|") !== openChats.join("|")) show(now.chats);
    }
    error = "";
  } catch (e) {
    if (id === library.id) error = (e as Error).message;
  }
}

$effect(() => {
  void library.id;
  chats = undefined;
  conversations = [];
  untrack(refresh);
});

// ---------- encryption (see "Encryption" in spec/messages.md) ----------

interface Encryption {
  everything: boolean;
  encrypted: number;
  plain: number;
  open: boolean;
  writable: boolean;
  job: { status: string; progress: { done?: number; total?: number } | null } | null;
}
let encryption: Encryption | undefined = $state();
let encryptionOpen = $state(false);
let encryptionError = $state("");
const locked = $derived((chats ?? []).filter((c) => c.locked).length);

async function loadEncryption() {
  const id = library.id;
  const r = await get<Encryption>(`/api/messages/${id}/encryption`);
  if (id === library.id) encryption = r;
}
async function setEncrypt(on: boolean) {
  encryptionError = "";
  try {
    await post(`/api/messages/${library.id}/encryption`, { everything: on });
    await loadEncryption();
  } catch (e) {
    encryptionError = (e as Error).message;
  }
}
/** Encrypted chats are read on the server: unlock there. */
async function openEncrypted() {
  try {
    if (seal.locked) {
      const was = seal.mode;
      seal.mode = "server";
      if (!(await requireUnlock())) {
        seal.mode = was;
        return;
      }
    }
    if (seal.mode !== "server" || !seal.serverSession) await setSealMode("server");
    await refresh();
  } catch (e) {
    error = (e as Error).message;
  }
}
$effect(() => {
  void seal.locked;
  void seal.mode;
  void seal.serverSession;
  void library.id;
  untrack(() => {
    loadEncryption().catch(() => {});
    if (chats !== undefined) refresh();
  });
});
$effect(() => {
  const j = encryption?.job;
  if (!j || (j.status !== "queued" && j.status !== "running")) return;
  const t = setInterval(() => {
    loadEncryption()
      .then(() => {
        const now = encryption?.job;
        if (!now || (now.status !== "queued" && now.status !== "running")) refresh();
      })
      .catch(() => {});
  }, 2000);
  return () => clearInterval(t);
});

$effect(() => {
  // Searches as you type, after a short pause; only the newest answer counts.
  const q = query.trim();
  const id = library.id;
  searchError = "";
  if (q.length < 2) {
    hits = undefined;
    searching = false;
    return;
  }
  let stale = false;
  searching = true;
  const timer = setTimeout(async () => {
    try {
      const res = await get<{ hits: SearchHit[]; names?: Record<string, string> }>(
        `/api/messages/${id}/search${qs({ q })}`,
      );
      learn(res.names);
      if (!stale) hits = res.hits;
    } catch (e) {
      if (!stale) searchError = (e as Error).message;
    } finally {
      if (!stale) searching = false;
    }
  }, 250);
  return () => {
    stale = true;
    clearTimeout(timer);
  };
});

const byFolder = $derived(new Map((chats ?? []).map((c) => [c.folder, c])));
const services = $derived([...new Set((chats ?? []).map((c) => c.service))]);
const entries = $derived(
  conversations
    .map((c) => ({
      ...c,
      sources: c.chats.map((f) => byFolder.get(f)).filter((x): x is ChatSummary => !!x),
    }))
    .map((c) => ({
      ...c,
      sources: filter.length ? c.sources.filter((s) => filter.includes(s.service)) : c.sources,
    }))
    .filter((c) => c.sources.length > 0),
);
const current = $derived(
  openChats.length
    ? openChats.map((f) => byFolder.get(f)).filter((x): x is ChatSummary => !!x)
    : [],
);
const currentTitle = $derived(
  who(
    conversations.find((c) => c.chats.includes(openChats[0] ?? ""))?.title ||
      current[0]?.title ||
      "",
  ),
);
const base = $derived(`/messages/${library.id}`);
function show(folders: string[], at?: string) {
  const q = new URLSearchParams();
  for (const f of folders) q.append("c", f);
  if (at) q.set("at", at);
  navigate(`${base}?${q}`);
}
const conversationOf = (folder: string) =>
  conversations.find((c) => c.chats.includes(folder))?.chats ?? [folder];

function lastOf(sources: ChatSummary[]): ChatSummary | undefined {
  return [...sources].sort((a, b) => (b.last?.time ?? "").localeCompare(a.last?.time ?? ""))[0];
}
function snippet(c: ChatSummary | undefined): string {
  const l = c?.last;
  if (!c || !l) return "";
  const from = l.sender && c.kind === "group" ? `${who(l.sender)}: ` : "";
  return from + (who(l.text) ?? (l.media ? "📎 Media" : ""));
}
function toggleFilter(s: string) {
  filter = filter.includes(s) ? filter.filter((x) => x !== s) : [...filter, s];
}

/** The text cut into pieces, with the searched words marked; rendered as text, never HTML. */
function marked(text: string, q: string): { text: string; hit: boolean }[] {
  const words = q
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (words.length === 0) return [{ text, hit: false }];
  // With one capture group, split puts the matches at the odd places.
  return text
    .split(new RegExp(`(${words.join("|")})`, "giu"))
    .map((part, i) => ({ text: part, hit: i % 2 === 1 }))
    .filter((p) => p.text !== "");
}

async function deleteConversation(sources: ChatSummary[]) {
  try {
    for (const c of sources)
      await del(`/api/messages/${library.id}/chat${qs({ folder: c.folder })}`);
    navigate(base);
    refresh();
  } catch (e) {
    error = (e as Error).message;
  }
}
</script>

<div class="messages" class:has-chat={current.length > 0}>
  <aside class="list">
    <div class="list-head">
      <div class="row">
        <h1 class="title">Messages</h1>
        {#if libraries.length > 1}
          <select class="select lib" value={library.id} onchange={(e) => navigate(`/messages/${(e.currentTarget as HTMLSelectElement).value}`)} aria-label="Archive">
            {#each libraries as lib (lib.id)}<option value={lib.id}>{lib.name}</option>{/each}
          </select>
        {/if}
      </div>
      <label class="search">
        <Icon name="search" size={18} />
        <input placeholder="Search all chats" bind:value={query} aria-label="Search all chats" onkeydown={(e) => e.key === "Escape" && (query = "")} />
        {#if query}<button class="icon-btn" onclick={() => (query = "")} aria-label="Clear the search"><Icon name="close" size={16} /></button>{/if}
      </label>
      {#if services.length > 1 && !hits}
        <div class="filters" role="group" aria-label="Services">
          <button class="chip" class:on={filter.length === 0} aria-pressed={filter.length === 0} onclick={() => (filter = [])}>All</button>
          {#each services as s (s)}
            <button class="chip" class:on={filter.includes(s)} aria-pressed={filter.includes(s)} style:--c={service(s).color} onclick={() => toggleFilter(s)}>
              <i></i>{service(s).name}
            </button>
          {/each}
        </div>
      {/if}
    </div>

    <div class="items">
      {#if error}<p class="error-box">{error}</p>{/if}
      {#if searchError}<p class="error-box">{searchError}</p>{/if}
      {#if locked && !hits}
        <div class="sealed-note">
          <Icon name="lock" size={18} />
          <span>{count(locked)} encrypted {locked === 1 ? "chat" : "chats"}: they are read on the server, while it holds your key.</span>
          {#if seal.setUp}<button class="btn small" onclick={openEncrypted}>Unlock</button>{/if}
        </div>
      {/if}
      {#if hits}
        <p class="meta" aria-live="polite">{searching ? "Searching…" : hits.length === 0 ? "No messages found" : `${count(hits.length)}${hits.length === 100 ? "+" : ""} ${hits.length === 1 ? "message" : "messages"}`}</p>
        {#each hits as h (h.folder + h.message.id)}
          <button class="item hit" onclick={() => show(conversationOf(h.folder), h.message.time)}>
            <Avatar name={who(h.title)} size={40} />
            <span class="body">
              <span class="top"><strong>{who(h.title)}</strong><time>{formatWhen(h.message.time)}</time></span>
              <span class="snippet">{#if h.message.sender}<b>{who(h.message.sender)}:</b>{" "}{/if}{#each marked(h.message.text ?? "", query) as part, i (i)}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}</span>
            </span>
          </button>
        {/each}
      {:else if chats === undefined}
        {#each Array(8) as _, i (i)}<div class="item"><span class="skeleton av"></span><span class="skeleton ln"></span></div>{/each}
      {:else}
        {#each entries as c (c.key)}
          {@const last = lastOf(c.sources)}
          {#if c.sources.every((s) => s.locked)}
            <button class="item" onclick={openEncrypted}>
              <span class="av-wrap"><span class="lock-av"><Icon name="lock" size={18} /></span></span>
              <span class="body">
                <span class="top"><strong>Encrypted chat</strong></span>
                <span class="snippet">{count(c.sources[0]?.count ?? 0)} messages · unlock to read</span>
              </span>
            </button>
          {:else}
          <button class="item" class:active={c.chats.includes(openChats[0] ?? "")} onclick={() => show(c.chats)}>
            <span class="av-wrap">
              <Avatar name={who(c.title)} size={44} />
              <span class="dots">
                {#each c.sources as s (s.folder)}<span class="dot" style:background={service(s.service).color} title={service(s.service).name}></span>{/each}
              </span>
            </span>
            <span class="body">
              <span class="top"><strong>{who(c.title)}</strong>{#if c.sources.some((s) => s.encrypted)}<span class="lk" title="Kept encrypted"><Icon name="lock" size={12} /></span>{/if}{#if last?.last}<time>{formatWhen(last.last.time)}</time>{/if}</span>
              <span class="snippet">{snippet(last)}</span>
            </span>
          </button>
          {/if}
        {/each}
      {/if}
    </div>
  </aside>

  <main class="pane">
    {#if current.length > 0}
      <ChatView
        library={library.id}
        title={currentTitle}
        sources={current}
        allChats={chats ?? []}
        canWrite={library.role !== "read"}
        focusTime={focus}
        onBack={() => navigate(base)}
        onChanged={refresh}
        onDelete={() => deleteConversation(current)}
      />
    {:else if chats && chats.length === 0}
      <Empty mark="/brand/apps/messages.svg" title="Your chats will live here">
        Bring in chats from WhatsApp, Telegram, Signal and Threema. Each chat stays a folder you can read
        without Allod.
        {#snippet actions()}
          {#if library.role !== "read"}<button class="btn" onclick={() => navigate(`/import?app=messages&library=${library.id}`)}><Icon name="import" size={18} /> Import chats</button>{/if}
        {/snippet}
      </Empty>
      {#if seal.setUp && library.role !== "read"}
        <p class="center"><button class="btn quiet small" onclick={() => (encryptionOpen = true)}><Icon name="lock" size={16} /> {encryption?.everything ? "Encryption is on" : "Encryption"}</button></p>
      {/if}
    {:else}
      <div class="pick">
        <img src="/brand/apps/messages.svg" alt="" width="64" height="64" />
        <p>{chats ? `${count(chats.length)} chats` : ""}<br />Pick one, or search them all.</p>
        {#if (seal.setUp || encryption?.everything) && library.role !== "read"}
          <button class="btn quiet small" onclick={() => (encryptionOpen = true)}><Icon name="lock" size={16} /> {encryption?.everything ? "Encryption is on" : "Encryption"}</button>
        {/if}
      </div>
    {/if}
  </main>
</div>

<Dialog bind:open={encryptionOpen} title="Encryption" width={500}>
  {#if encryption}
    {@const e = encryption}
    <div class="enc">
      <p>
        With encryption on, every chat is kept encrypted for your key: its messages, its media, its name. Imports still
        work while you are away (encrypting needs no key); reading needs your key on the server, while you are unlocked
        with “decrypt on the server”.
      </p>
      <p class="muted">
        The server sees a chat while it imports it, as before. Without your key it knows only how many chats there are,
        on which services, and how many messages each has. Each chat's folder is named by a code; reading it without
        Allod needs <code>allod seal open</code>.
      </p>
      <p><strong>{count(e.encrypted)}</strong> encrypted{#if e.plain}, <strong>{count(e.plain)}</strong> not{/if}.</p>
      {#if e.job && (e.job.status === "queued" || e.job.status === "running")}
        <p class="busy">Encrypting{#if e.job.progress?.total} · {e.job.progress.done ?? 0} of {e.job.progress.total}{/if}…</p>
      {/if}
      {#if encryptionError}<p class="error-box">{encryptionError}</p>{/if}
    </div>
  {/if}
  {#snippet actions()}
    <span class="grow"></span>
    <button class="btn ghost" onclick={() => (encryptionOpen = false)}>Close</button>
    {#if encryption?.writable}
      {#if encryption.everything}
        <button class="btn ghost" onclick={() => setEncrypt(false)} title="What is encrypted stays encrypted">Stop encrypting new chats</button>
      {:else}
        <button class="btn" onclick={() => setEncrypt(true)} disabled={!seal.setUp}>Encrypt all chats</button>
      {/if}
    {/if}
  {/snippet}
</Dialog>

<style>
  .messages {
    display: grid;
    grid-template-columns: minmax(300px, 380px) 1fr;
    height: 100dvh;
  }
  .list {
    display: flex;
    flex-direction: column;
    border-right: 1px solid var(--line);
    min-height: 0;
    background: var(--surface);
  }
  .list-head {
    padding: 24px 16px 10px;
    display: grid;
    gap: 12px;
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 0 4px;
  }
  .lib {
    width: auto;
    height: 34px;
  }
  .search {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 40px;
    padding: 0 6px 0 12px;
    border-radius: 999px;
    background: var(--hover);
    color: var(--muted);
  }
  .search input {
    flex: 1;
    border: 0;
    background: transparent;
    outline: none;
    color: var(--ink);
    min-width: 0;
  }
  .search .icon-btn {
    width: 28px;
    height: 28px;
  }
  .filters {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .filters .chip {
    border: 0;
    cursor: pointer;
    height: 28px;
  }
  .filters .chip i {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--c);
  }
  .filters .chip.on {
    background: var(--ink);
    color: var(--paper);
  }
  .items {
    flex: 1;
    overflow-y: auto;
    padding: 4px 8px 16px;
  }
  .meta {
    color: var(--muted);
    font-size: 12.5px;
    padding: 4px 10px;
    margin: 0;
  }
  .item {
    display: flex;
    gap: 12px;
    align-items: center;
    width: 100%;
    padding: 10px;
    border: 0;
    border-radius: 12px;
    background: transparent;
    text-align: left;
    cursor: pointer;
    transition: background 0.12s;
  }
  .item:hover {
    background: var(--hover);
  }
  .item.active {
    background: var(--accent-soft);
  }
  .av-wrap {
    position: relative;
    flex: none;
  }
  .dots {
    position: absolute;
    right: -3px;
    bottom: -2px;
    display: flex;
  }
  .dot {
    width: 14px;
    height: 14px;
    border-radius: 50%;
    border: 2.5px solid var(--surface);
  }
  .dot + .dot {
    margin-left: -6px;
  }
  .body {
    display: grid;
    min-width: 0;
    flex: 1;
    gap: 2px;
  }
  .top {
    display: flex;
    justify-content: space-between;
    gap: 8px;
  }
  .top strong {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
  }
  time {
    flex: none;
    font-size: 12px;
    color: var(--muted);
  }
  .snippet {
    font-size: 13.5px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hit .snippet {
    white-space: normal;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
  }
  .snippet mark {
    background: var(--accent-soft);
    color: var(--accent);
    border-radius: 3px;
    padding: 0 1px;
  }
  .skeleton.av {
    width: 44px;
    height: 44px;
    border-radius: 50%;
    flex: none;
  }
  .skeleton.ln {
    height: 14px;
    flex: 1;
    border-radius: 6px;
  }
  .pane {
    min-width: 0;
    min-height: 0;
  }
  .pick {
    height: 100%;
    display: grid;
    place-content: center;
    justify-items: center;
    text-align: center;
    gap: 14px;
    color: var(--muted);
  }
  .pick img {
    opacity: 0.85;
    transform: rotate(-6deg);
  }
  @media (max-width: 820px) {
    .messages {
      grid-template-columns: 1fr;
      height: calc(100dvh - 64px - env(safe-area-inset-bottom));
    }
    .has-chat .list {
      display: none;
    }
    .messages:not(.has-chat) .pane {
      display: none;
    }
  }
  .sealed-note {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 8px 12px;
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--surface);
    font-size: 13px;
    color: var(--muted);
  }
  .sealed-note span {
    flex: 1;
  }
  .lock-av {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    border-radius: 50%;
    background: var(--hover);
    color: var(--muted);
  }
  .lk {
    color: var(--muted);
    display: inline-flex;
    margin-left: 4px;
  }
  .enc p {
    margin: 0 0 10px;
    line-height: 1.5;
  }
  .enc .busy {
    color: var(--accent);
  }
  .center {
    text-align: center;
  }
</style>
