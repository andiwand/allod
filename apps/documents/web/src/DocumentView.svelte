<script lang="ts">
// A document, full-screen: the server's page of it in a sandboxed frame (scripts of its own, no
// way into the app), with find, download and close around it. The frame and this view talk by
// postMessage only (see the bridge in documents-server). Locked files ask for their password.
// Edited, it is a document others may be writing in too: the page's edits go to the server, and
// theirs come in on a stream (see spec/documents.md). An encrypted one is edited alone, and saved.
import { ApiError, Icon, plural, post as send } from "@allod/web-ui";
import { onMount } from "svelte";

let {
  name,
  page,
  download,
  unlock,
  edit = false,
  save,
  onClose,
}: {
  name: string;
  /** The page's address; with a key from `unlock` for a locked file; for editing with `edit`. */
  page: (key?: string, edit?: boolean) => string;
  download: string;
  /** Sends the password; answers the key the page's address then carries. */
  unlock?: (password: string) => Promise<string>;
  /** The file may be changed (if it is of a kind that can be edited). */
  edit?: boolean;
  /** Saves the changes made in the page, where it is edited alone (encrypted). */
  save?: (operations: string) => Promise<void>;
  onClose: () => void;
} = $props();

/** The page can be changed and saved (it says so when it is ready). */
let editable = $state(false);
/** The page is opened for editing (a second page, made editable on the server). */
let editMode = $state(false);
let editing = $state(false);
let saving = $state(false);
let note = $state("");
/** What to do once the page has said what changed: save, or save and leave editing. */
let after: "save" | "done" | undefined;

function post(message: Record<string, unknown>) {
  frame?.contentWindow?.postMessage({ allodDocument: true, ...message }, "*");
}

function startEditing() {
  note = "";
  editMode = true;
  loading = true;
}

// ---------- writing together ----------

interface Person {
  client: number;
  name: string;
  color: string;
}
type Message = Record<string, unknown> & { type?: string };

/** This page's connection, and the stream of what happens in the document. */
let live: { key: string; client: number } | undefined = $state();
let stream: EventSource | undefined;
let people: Person[] = $state([]);
/** Opened again, the page is another one. */
let opening = $state(0);
/** The last change heard of: one repeated after a dropped connection isn't passed on again. */
let heard = 0;
/** Called once everything typed has been answered. */
let finished: (() => void) | undefined;
const others = $derived(people.filter((p) => p.client !== live?.client));
const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((w) => w.charAt(0))
    .join("")
    .slice(0, 2)
    .toUpperCase();

function connect(to: { key: string; client: number; revision: number }) {
  disconnect();
  live = { key: to.key, client: to.client };
  heard = to.revision;
  const source = new EventSource(`/api/live/${to.key}?from=${to.revision}`);
  stream = source;
  source.onmessage = (event) => {
    if (stream === source) hear(JSON.parse(event.data) as Message);
  };
  source.onerror = () => {
    if (stream !== source) return;
    // It tries again by itself, unless the server said the document isn't open any more.
    if (source.readyState === EventSource.CLOSED) reopen("The document was opened again.");
    else note = "No connection; trying again…";
  };
}

function disconnect() {
  stream?.close();
  stream = undefined;
  live = undefined;
  people = [];
}

function hear(m: Message) {
  if (m.type === "people") people = m.people as Person[];
  else if (m.type === "saving") note = "Saving…";
  else if (m.type === "saved") note = "Saved";
  else if (m.type === "unsaved") note = "Not saved yet; trying again…";
  else if (m.type === "denied") {
    leaveEditing();
    note = "You can't change this document any more.";
  } else if (m.type === "reload")
    reopen(
      m.copy
        ? `The file was changed elsewhere. What was edited here is in “${m.copy}”.`
        : "The file was changed elsewhere; this is how it is now.",
    );
  else {
    if (typeof m.revision === "number") {
      if (m.revision <= heard) return;
      heard = m.revision;
    }
    if (m.type === "refuse") note = "That edit didn't fit with someone else's and was taken back.";
    post({ type: "live-in", message: m });
  }
}

/** Opens the document again, as it is now on the server. */
function reopen(why: string) {
  disconnect();
  note = why;
  editing = false;
  loading = true;
  opening++;
}

/** What the page says: a change (until it arrives), or where the reader is (the latest). */
async function tell(m: Message) {
  const to = live?.key;
  if (!to) return;
  if (m.type !== "transaction") {
    where = m;
    whereTimer ??= setTimeout(() => {
      whereTimer = undefined;
      if (live?.key === to && where) send(`/api/live/${to}`, where).catch(() => {});
    }, 80);
    return;
  }
  for (let wait = 500; live?.key === to; wait = Math.min(wait * 2, 8000)) {
    try {
      await send(`/api/live/${to}`, m);
      return;
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      if (live?.key !== to) return;
      if (status >= 400 && status < 500) {
        reopen("The document was opened again; check your last change.");
        return;
      }
      note = "No connection; trying again…";
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}
let where: Message | undefined;
let whereTimer: ReturnType<typeof setTimeout> | undefined;

/** Waits (a few seconds at most) until what was typed has arrived, then leaves. */
async function finish() {
  if (!live) return;
  const { key: was } = live;
  saving = true;
  await new Promise<void>((done) => {
    finished = done;
    post({ type: "live-finish" });
    setTimeout(done, 4000);
  });
  finished = undefined;
  await send(`/api/live/${was}`, { type: "leave" }).catch(() => {});
  saving = false;
  disconnect();
}

function leaveEditing() {
  disconnect();
  editMode = false;
  editing = false;
  loading = true;
}

async function done() {
  if (!live) return askChanges("done");
  await finish();
  leaveEditing();
  note = "";
}

async function close() {
  if (saving) return;
  await finish();
  onClose();
}

function askChanges(then: "save" | "done") {
  after = then;
  saving = true;
  post({ type: "edit-get" });
}

async function gotChanges(operations: string) {
  const then = after;
  after = undefined;
  let changed = true;
  try {
    changed = (JSON.parse(operations) as { ops?: unknown[] }).ops?.length !== 0;
  } catch {}
  try {
    if (changed && save) {
      await save(operations);
      post({ type: "edit-committed" });
      note = "Saved";
    } else note = "Nothing changed";
    if (then === "done") {
      editMode = false;
      editing = false;
      loading = true;
    }
  } catch (e) {
    note = `Not saved: ${(e as Error).message}`;
  } finally {
    saving = false;
  }
}

/** The connection the page asks for, made once it edits. */
let starting: { key: string; client: number; revision: number } | undefined;
let frame: HTMLIFrameElement | undefined = $state();
let key: string | undefined = $state();
let loading = $state(true);
let searchable = $state(false);
let finding = $state(false);
let query = $state("");
let locked: { wrong: boolean } | undefined = $state();
let password = $state("");
let problem = $state("");
let findBox: HTMLInputElement | undefined = $state();
let closeButton: HTMLButtonElement | undefined = $state();

function onMessage(event: MessageEvent) {
  if (!frame || event.source !== frame.contentWindow) return;
  const m = event.data as { allodDocument?: boolean; type?: string; [k: string]: unknown };
  if (!m || m.allodDocument !== true) return;
  if (m.type === "ready") {
    loading = false;
    searchable = m.searchable === true;
    editable = m.editable === true;
    if (editMode && m.editing === true) {
      post({ type: "edit-start" });
      if (m.live) starting = m.live as typeof starting;
    }
  } else if (m.type === "editing") {
    editing = true;
    if (starting) connect(starting);
    starting = undefined;
  } else if (m.type === "live-out") {
    tell(m.message as Message);
  } else if (m.type === "live-lost") {
    reopen("The document was opened again; check your last change.");
  } else if (m.type === "live-finished") {
    finished?.();
  } else if (m.type === "edit-refused") {
    starting = undefined;
    leaveEditing();
    note = "This document can't be changed here.";
  } else if (m.type === "operations") {
    gotChanges(String(m.operations ?? ""));
  } else if (m.type === "locked") {
    loading = false;
    locked = { wrong: m.wrong === true };
  } else if (m.type === "error") {
    loading = false;
    problem = String(m.message ?? "");
  } else if (m.type === "escape") {
    // While writing, Escape belongs to the document (a menu, a cell).
    if (!editing) onClose();
  } else if (m.type === "find" && searchable) openFind();
}

function search(step: number) {
  frame?.contentWindow?.postMessage(
    { allodDocument: true, type: "search", text: query, step },
    "*",
  );
}

function openFind() {
  finding = true;
  queueMicrotask(() => findBox?.focus());
}

async function submitPassword(e: SubmitEvent) {
  e.preventDefault();
  if (!unlock) return;
  key = await unlock(password);
  password = "";
  locked = undefined;
  loading = true;
}

function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") {
    if (finding) {
      finding = false;
      query = "";
      search(0);
    } else close();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && searchable) {
    e.preventDefault();
    openFind();
  }
}

onMount(() => {
  const from = document.activeElement as HTMLElement | null;
  closeButton?.focus();
  return () => {
    disconnect();
    from?.focus();
  };
});
</script>

<svelte:window onmessage={onMessage} onkeydown={onKey} />

<div class="doc" role="dialog" aria-modal="true" aria-label={name}>
  <header>
    <strong title={name}>{name}</strong>
    {#if finding}
      <form class="find" role="search" onsubmit={(e) => { e.preventDefault(); search(1); }}>
        <input class="input" bind:this={findBox} bind:value={query} oninput={() => search(0)} placeholder="Find in the document" aria-label="Find in the document" />
        <button type="button" class="icon-btn" aria-label="Previous" onclick={() => search(-1)}><Icon name="left" size={18} /></button>
        <button type="submit" class="icon-btn" aria-label="Next"><Icon name="right" size={18} /></button>
      </form>
    {:else if searchable}
      <button class="icon-btn" aria-label="Find (Ctrl+F)" title="Find" onclick={openFind}><Icon name="search" /></button>
    {/if}
    {#if note}<small class="note" role="status">{note}</small>{/if}
    {#if others.length}
      <span class="people" aria-label="{plural(others.length, 'other')} here: {others.map((p) => p.name).join(', ')}">
        {#each others.slice(0, 5) as p (p.client)}<span class="person" style:background={p.color} title={p.name}>{initials(p.name)}</span>{/each}
        {#if others.length > 5}<small>+{others.length - 5}</small>{/if}
      </span>
    {/if}
    {#if editing}
      {#if !live}<button class="btn small" disabled={saving} onclick={() => askChanges("save")}>{saving ? "Saving…" : "Save"}</button>{/if}
      <button class="btn ghost small" disabled={saving} onclick={done}>Done</button>
    {:else if (edit || save) && editable && !locked && !editMode}
      <button class="icon-btn" aria-label="Edit" title="Edit" onclick={startEditing}><Icon name="edit" /></button>
    {/if}
    <a class="icon-btn" href={download} download aria-label="Download" title="Download"><Icon name="download" /></a>
    <button class="icon-btn" bind:this={closeButton} aria-label="Close (Esc)" title="Close" onclick={close}><Icon name="close" /></button>
  </header>
  <div class="stage">
    {#key `${key}:${editMode}:${opening}`}
      <!-- allow-scripts without allow-same-origin: the document's own scripts run, in an
           opaque origin that can't reach the app (the server sends the same sandbox). -->
      <iframe bind:this={frame} title={name} src={page(key, editMode)} sandbox="allow-scripts"></iframe>
    {/key}
    {#if loading}<div class="veil"><span class="spinner" aria-label="Opening"></span></div>{/if}
    {#if locked}
      <form class="card lock" onsubmit={submitPassword}>
        <Icon name="lock" size={28} />
        <strong>This document is locked</strong>
        <small>{locked.wrong ? "That password didn't open it. Try again." : "It opens with its password, here on the server; the password isn't kept."}</small>
        <!-- svelte-ignore a11y_autofocus -->
        <input class="input" type="password" bind:value={password} placeholder="Password" aria-label="Password" autofocus />
        <button class="btn" disabled={!password}>Open</button>
      </form>
    {/if}
    {#if problem}
      <div class="card lock">
        <Icon name="alert" size={28} />
        <strong>Sorry: {problem}</strong>
        <a class="btn ghost" href={download} download>Download it instead</a>
      </div>
    {/if}
  </div>
</div>

<style>
  .doc {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: grid;
    grid-template-rows: auto 1fr;
    background: #2b2825;
    color: #f4efe6;
  }
  header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px 8px 18px;
    min-width: 0;
  }
  header strong {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  header .icon-btn {
    color: inherit;
  }
  .find {
    display: flex;
    align-items: center;
    gap: 2px;
    flex: 0 1 320px;
    min-width: 0;
  }
  .find .input {
    height: 34px;
    min-width: 0;
  }
  .stage {
    position: relative;
    min-height: 0;
  }
  iframe {
    width: 100%;
    height: 100%;
    border: 0;
    display: block;
    background: #fff;
  }
  .veil {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    background: #2b2825;
  }
  .spinner {
    width: 28px;
    height: 28px;
    border-radius: 50%;
    border: 3px solid rgb(255 255 255 / 0.2);
    border-top-color: #fff;
    animation: spin 0.9s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(1turn);
    }
  }
  .lock {
    position: absolute;
    left: 50%;
    top: 40%;
    transform: translate(-50%, -50%);
    width: min(360px, calc(100% - 32px));
    display: grid;
    justify-items: center;
    gap: 10px;
    padding: 24px;
    text-align: center;
    color: var(--ink);
  }
  .lock small {
    color: var(--muted);
  }
  .lock .input {
    width: 100%;
  }
  .people {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .person {
    width: 26px;
    height: 26px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    color: #fff;
    font-size: 11px;
    font-weight: 600;
  }
  .note {
    color: #cfc6b8;
    font-size: 13px;
    white-space: nowrap;
  }
  header .btn.ghost {
    color: #f4efe6;
    border-color: rgb(255 255 255 / 0.3);
    background: transparent;
  }
</style>
