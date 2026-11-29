<script lang="ts">
// A document, full-screen: the server's page of it in a sandboxed frame (scripts of its own, no
// way into the app), with find, download and close around it. The frame and this view talk by
// postMessage only (see the bridge in documents-server). Locked files ask for their password.
import { Icon } from "@allod/web-ui";
import { onMount } from "svelte";

let {
  name,
  page,
  download,
  unlock,
  save,
  onClose,
}: {
  name: string;
  /** The page's address; with a key from `unlock` for a locked file; for editing with `edit`. */
  page: (key?: string, edit?: boolean) => string;
  download: string;
  /** Sends the password; answers the key the page's address then carries. */
  unlock: (password: string) => Promise<string>;
  /** Saves the changes made in the page (where the file may be changed). */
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
    if (editMode && m.editing === true) post({ type: "edit-start" });
  } else if (m.type === "editing") {
    editing = true;
  } else if (m.type === "edit-refused") {
    editMode = false;
    note = "This document can't be changed here.";
  } else if (m.type === "operations") {
    gotChanges(String(m.operations ?? ""));
  } else if (m.type === "locked") {
    loading = false;
    locked = { wrong: m.wrong === true };
  } else if (m.type === "error") {
    loading = false;
    problem = String(m.message ?? "");
  } else if (m.type === "escape") onClose();
  else if (m.type === "find" && searchable) openFind();
}

function send(step: number) {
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
      send(0);
    } else onClose();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && searchable) {
    e.preventDefault();
    openFind();
  }
}

onMount(() => {
  const from = document.activeElement as HTMLElement | null;
  closeButton?.focus();
  return () => from?.focus();
});
</script>

<svelte:window onmessage={onMessage} onkeydown={onKey} />

<div class="doc" role="dialog" aria-modal="true" aria-label={name}>
  <header>
    <strong title={name}>{name}</strong>
    {#if finding}
      <form class="find" role="search" onsubmit={(e) => { e.preventDefault(); send(1); }}>
        <input class="input" bind:this={findBox} bind:value={query} oninput={() => send(0)} placeholder="Find in the document" aria-label="Find in the document" />
        <button type="button" class="icon-btn" aria-label="Previous" onclick={() => send(-1)}><Icon name="left" size={18} /></button>
        <button type="submit" class="icon-btn" aria-label="Next"><Icon name="right" size={18} /></button>
      </form>
    {:else if searchable}
      <button class="icon-btn" aria-label="Find (Ctrl+F)" title="Find" onclick={openFind}><Icon name="search" /></button>
    {/if}
    {#if note}<small class="note" role="status">{note}</small>{/if}
    {#if editing}
      <button class="btn small" disabled={saving} onclick={() => askChanges("save")}>{saving ? "Saving…" : "Save"}</button>
      <button class="btn ghost small" disabled={saving} onclick={() => askChanges("done")}>Done</button>
    {:else if save && editable && !locked && !editMode}
      <button class="icon-btn" aria-label="Edit" title="Edit" onclick={startEditing}><Icon name="edit" /></button>
    {/if}
    <a class="icon-btn" href={download} download aria-label="Download" title="Download"><Icon name="download" /></a>
    <button class="icon-btn" bind:this={closeButton} aria-label="Close (Esc)" title="Close" onclick={onClose}><Icon name="close" /></button>
  </header>
  <div class="stage">
    {#key `${key}:${editMode}`}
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
