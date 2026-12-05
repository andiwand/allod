<script lang="ts">
// A document, full-screen: the server's page of it in a sandboxed frame (scripts of its own, no
// way into the app), with find, zoom, download and close around it. The frame and this view
// talk by postMessage only (see the bridge in documents-server); the page's own callbacks (the
// selection's style, undo, the sheet shown, the zoom, search hits, refused edits, marks) come
// through it too. Locked files ask for their password.
// Edited, it is a document others may be writing in too: the page's edits go to the server, and
// theirs come in on a stream (see spec/documents.md). An encrypted one is edited alone, and
// saved; a pdf is marked up, and saved.
import { ApiError, Icon, plural, post as send } from "@allod/web-ui";
import { onMount } from "svelte";
import EditBar from "./EditBar.svelte";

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
  /** Saves what was changed in the page where it isn't saved as it goes: the edits of an
   *  encrypted document, or the marks on a pdf. */
  save?: (change: { operations?: string; annotations?: string }) => Promise<void>;
  onClose: () => void;
} = $props();

/** What the page said of itself when it was ready. */
interface Facts {
  searchable: boolean;
  editable: boolean;
  sheet: boolean;
  sheetEdits: boolean;
  formats: boolean;
  slideLayouts: string[];
  textBoxes: boolean;
  zoom: number | null;
  annotatable: boolean;
  cut: boolean;
}
const NONE: Facts = {
  searchable: false,
  editable: false,
  sheet: false,
  sheetEdits: false,
  formats: false,
  slideLayouts: [],
  textBoxes: false,
  zoom: null,
  annotatable: false,
  cut: false,
};
let facts: Facts = $state(NONE);

/** The page is opened for editing (a second page, made editable on the server). */
let editMode = $state(false);
let editing = $state(false);
let saving = $state(false);
let note = $state("");
/** What to do once the page has said what changed: save, or save and leave editing. */
let after: "save" | "done" | undefined;

// What the page reports as it is used.
let style: Record<string, unknown> = $state({});
let canUndo = $state(false);
let canRedo = $state(false);
let dirty = $state(false);
let sheets: string[] = $state([]);
let sheetShown = $state(0);
let zoom = $state(1);
let hits = $state("");
let stale = $state(0);

// Marking up a pdf: the marks not saved yet, and the tool armed.
let marking = $state(false);
let marks = $state(0);
let savedMarks = $state(0);
let tool: string | null = $state(null);
const unsavedMarks = $derived(marks > savedMarks);
/** Leaving with marks not saved: said once, then let through. */
let warned = false;

/** A passing word: an edit that wasn't taken, a problem. */
let alert = $state("");
let alertTimer: ReturnType<typeof setTimeout> | undefined;
function say(text: string) {
  alert = text;
  clearTimeout(alertTimer);
  alertTimer = setTimeout(() => (alert = ""), 6000);
}

/** Why the page didn't take an edit, by the reason it gives. */
const REFUSALS: Record<string, string> = {
  newLine: "A line break inside a paragraph can't be kept here.",
  formula: "That cell's formula is shared with other cells, so it stays as it is.",
  formulaInput: "This cell can't take a formula; a number or text it can.",
  formulaInvalid: "That formula doesn't work, so the cell keeps what it had.",
  array: "That cell is part of an array formula, so it stays as it is.",
  rich: "That cell holds more than plain text, so it stays as it is.",
  shapes: "That cell holds a drawing, so it stays as it is.",
  readOnly: "This document can't be changed.",
  unsupportedEdit: "That kind of change can't be made here yet.",
  range: "A change can't reach over a picture or a table.",
  unnameableEdit: "That change couldn't be kept here.",
  outOfScope: "That change reaches past what can be edited here.",
  sheetCut: "That part of the sheet isn't shown here, so it can't be changed.",
};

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
/** Whose place in the document is kept in view. */
let following: number | null = $state(null);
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

function follow(client: number) {
  following = following === client ? null : client;
  post({ type: "follow", client: following });
}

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
  following = null;
}

/** Something was written since the page was opened. */
let wrote = false;

let sheetsTimer: ReturnType<typeof setTimeout> | undefined;
/** Someone else's change may have added, removed or moved a sheet: the tabs ask again. */
function askSheets() {
  if (!facts.sheet) return;
  clearTimeout(sheetsTimer);
  sheetsTimer = setTimeout(() => post({ type: "get-sheets" }), 150);
}

function hear(m: Message) {
  if (m.type === "people") {
    people = m.people as Person[];
    if (following !== null && !people.some((p) => p.client === following)) following = null;
  } else if (m.type === "saving") {
    note = "Saving…";
    wrote = true;
  }
  // Said on joining too: only once something was written.
  else if (m.type === "saved") note = wrote ? "Saved" : note;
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
    if (m.type === "refuse") say("That change didn't fit with someone else's and was taken back.");
    post({ type: "live-in", message: m });
    if (m.type === "transaction") askSheets();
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
  if (marking) return stopMarking();
  if (!live) return askChanges("done");
  await finish();
  leaveEditing();
  note = "";
}

async function close() {
  if (saving) return;
  if (unsavedMarks && !warned) {
    warned = true;
    say("Your marks aren't saved. Save them, or close again to leave them.");
    return;
  }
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
      await save({ operations });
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

// ---------- marking a pdf ----------

function startMarking() {
  marking = true;
  note = "";
  frame?.focus();
}

function stopMarking() {
  post({ type: "tool", tool: null });
  marking = false;
}

function saveMarks() {
  saving = true;
  post({ type: "annotations-get" });
}

async function gotMarks(annotations: string | null) {
  const count = marks;
  try {
    if (!annotations || !save) throw new Error("the marks couldn't be read");
    await save({ annotations });
    savedMarks = count;
    warned = false;
    note = "Saved";
  } catch (e) {
    note = `Not saved: ${(e as Error).message}`;
  } finally {
    saving = false;
  }
}

// ---------- the page ----------

/** The connection the page asks for, made once it edits. */
let starting: { key: string; client: number; revision: number } | undefined;
let frame: HTMLIFrameElement | undefined = $state();
let key: string | undefined = $state();
let loading = $state(true);
let finding = $state(false);
let query = $state("");
let locked: { wrong: boolean } | undefined = $state();
let password = $state("");
let problem = $state("");
let findBox: HTMLInputElement | undefined = $state();
let closeButton: HTMLButtonElement | undefined = $state();

function ready(m: Record<string, unknown>) {
  loading = false;
  facts = {
    searchable: m.searchable === true,
    editable: m.editable === true,
    sheet: m.sheet === true,
    sheetEdits: m.sheetEdits === true,
    formats: m.formats === true,
    slideLayouts: Array.isArray(m.slideLayouts) ? m.slideLayouts.map(String) : [],
    textBoxes: m.textBoxes === true,
    zoom: typeof m.zoom === "number" ? m.zoom : null,
    annotatable: m.annotatable === true,
    cut: m.cut === true,
  };
  sheets = Array.isArray(m.sheets) ? m.sheets.map(String) : [];
  sheetShown = Number(m.page) || 0;
  zoom = facts.zoom ?? 1;
  style = {};
  canUndo = canRedo = dirty = false;
  stale = 0;
  marking = false;
  marks = savedMarks = 0;
  tool = null;
  // A page made again keeps the search going.
  if (finding && query) search(0);
  if (editMode && m.editing === true) {
    post({ type: "edit-start" });
    if (m.live) starting = m.live as typeof starting;
  }
}

/** A callback of the page (`odr.on*`), as one JSON `{type, detail}`. */
function fromPage(message: unknown) {
  let type: unknown;
  // biome-ignore lint/suspicious/noExplicitAny: the page's own shapes
  let detail: any;
  try {
    ({ type, detail } = JSON.parse(String(message)));
  } catch {
    return;
  }
  if (type === "zoomChange") zoom = Number(detail?.zoom) || 1;
  else if (type === "editChange") {
    dirty = detail?.dirty === true;
    canUndo = detail?.canUndo === true;
    canRedo = detail?.canRedo === true;
    if (facts.sheetEdits) askSheets();
  } else if (type === "editModeChange") {
    if (detail?.reason) say(REFUSALS[detail.reason] ?? detail.message ?? "It can't be edited.");
  } else if (type === "pageChange") sheetShown = Number(detail?.page) || 0;
  else if (type === "editRefused")
    say(REFUSALS[detail?.reason] ?? detail?.message ?? "That change wasn't taken.");
  else if (type === "cellsStale") stale = Array.isArray(detail?.cells) ? detail.cells.length : 0;
  else if (type === "selectionChange") style = detail ?? {};
  else if (type === "searchChange") {
    const count = Number(detail?.count) || 0;
    const more = detail?.complete === false;
    hits = !query
      ? ""
      : count === 0
        ? more
          ? "Searching…"
          : "No matches"
        : `${(Number(detail?.current) || 0) + 1} of ${count.toLocaleString()}${more ? "…" : ""}`;
  } else if (type === "annotationChange") {
    marks = Number(detail?.count) || 0;
    if (marks < savedMarks) savedMarks = -1;
    canRedo = detail?.canRedo === true;
  } else if (type === "annotationToolChange")
    tool = typeof detail?.tool === "string" ? detail.tool : null;
}

function onMessage(event: MessageEvent) {
  if (!frame || event.source !== frame.contentWindow) return;
  const m = event.data as { allodDocument?: boolean; type?: string; [k: string]: unknown };
  if (!m || m.allodDocument !== true) return;
  if (m.type === "ready") ready(m);
  else if (m.type === "page") fromPage(m.message);
  else if (m.type === "sheets") {
    if (Array.isArray(m.names) && m.names.length) sheets = m.names.map(String);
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
  } else if (m.type === "refused") {
    say(String(m.message ?? "That change wasn't taken."));
  } else if (m.type === "operations") {
    gotChanges(String(m.operations ?? ""));
  } else if (m.type === "annotations") {
    gotMarks(typeof m.annotations === "string" ? m.annotations : null);
  } else if (m.type === "locked") {
    loading = false;
    locked = { wrong: m.wrong === true };
  } else if (m.type === "error") {
    loading = false;
    problem = String(m.message ?? "");
  } else if (m.type === "escape") {
    // While writing, Escape belongs to the document (a menu, a cell); marking, it puts the
    // tool down.
    if (marking) tool ? post({ type: "tool", tool: null }) : stopMarking();
    else if (finding) closeFind();
    else if (!editing) close();
  } else if (m.type === "find" && facts.searchable) openFind();
}

function search(step: number) {
  if (!query) hits = "";
  post({ type: "search", text: query, step });
}

function openFind() {
  finding = true;
  queueMicrotask(() => {
    findBox?.focus();
    findBox?.select();
  });
}

function closeFind() {
  finding = false;
  query = "";
  search(0);
}

const ZOOM_STEP = 1.25;
function nudge(factor: number) {
  post({ type: "zoom", value: Math.min(4, Math.max(0.25, zoom * factor)) });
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
    if (finding) closeFind();
    else if (marking) stopMarking();
    else close();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && facts.searchable) {
    e.preventDefault();
    openFind();
  }
}

/** Changes that are only here: marks on a pdf, or an encrypted document's edits. */
const unsaved = $derived(unsavedMarks || (editing && !live && dirty));

/** Leaving the page (a reload, the tab closed) asks first while something isn't saved. */
function onBeforeUnload(e: BeforeUnloadEvent) {
  if (unsaved) e.preventDefault();
}

onMount(() => {
  const from = document.activeElement as HTMLElement | null;
  closeButton?.focus();
  return () => {
    // Closed another way than by Close (Back, another page): the others see at once that this
    // one left. It outlives the page if it has to.
    if (live)
      fetch(`/api/live/${live.key}`, {
        method: "POST",
        keepalive: true,
        headers: { "content-type": "application/json", "x-allod": "1" },
        body: JSON.stringify({ type: "leave" }),
      }).catch(() => {});
    disconnect();
    clearTimeout(alertTimer);
    clearTimeout(sheetsTimer);
    from?.focus();
  };
});

const canEdit = $derived((edit || !!save) && facts.editable && !locked && !editMode);
const canMark = $derived(!!save && facts.annotatable && !marking);
const tabs = $derived(facts.sheet && (sheets.length > 1 || (editing && facts.sheetEdits)));
</script>

<svelte:window onmessage={onMessage} onkeydown={onKey} onbeforeunload={onBeforeUnload} />

<div class="doc" role="dialog" aria-modal="true" aria-label={name}>
  <header>
    <span class="mark" aria-hidden="true"><Icon name="file" size={18} /></span>
    <div class="title">
      <strong title={name}>{name}</strong>
      {#if note}<small role="status">{note}</small>{/if}
    </div>
    {#if others.length}
      <span class="people" aria-label="{plural(others.length, 'other')} here: {others.map((p) => p.name).join(', ')}">
        {#each others.slice(0, 5) as p (p.client)}
          <button type="button" class="person" class:followed={following === p.client} style:--c={p.color} title={following === p.client ? `Following ${p.name}; click to stop` : `${p.name}: click to follow`} aria-pressed={following === p.client} onclick={() => follow(p.client)}>{initials(p.name)}</button>
        {/each}
        {#if others.length > 5}<small>+{others.length - 5}</small>{/if}
      </span>
    {/if}
    <div class="actions">
      {#if finding}
        <form class="find" role="search" onsubmit={(e) => { e.preventDefault(); search(1); }}>
          <Icon name="search" size={16} />
          <input bind:this={findBox} bind:value={query} oninput={() => search(0)} onkeydown={(e) => { if (e.key === "Enter" && e.shiftKey) { e.preventDefault(); search(-1); } }} placeholder="Find" aria-label="Find in the document" />
          <small aria-live="polite">{hits}</small>
          <button type="button" class="round flat" aria-label="Previous match" title="Previous (Shift+Enter)" onclick={() => search(-1)}><Icon name="up" size={16} /></button>
          <button type="submit" class="round flat" aria-label="Next match" title="Next (Enter)"><Icon name="down" size={16} /></button>
          <button type="button" class="round flat" aria-label="Close find" title="Close (Esc)" onclick={closeFind}><Icon name="close" size={16} /></button>
        </form>
      {:else if facts.searchable}
        <button class="round" aria-label="Find (Ctrl+F)" title="Find (Ctrl+F)" onclick={openFind}><Icon name="search" size={18} /></button>
      {/if}
      {#if facts.zoom !== null && !loading}
        <span class="zoom">
          <button class="round" aria-label="Zoom out" title="Zoom out" disabled={zoom <= 0.25} onclick={() => nudge(1 / ZOOM_STEP)}><Icon name="minus" size={16} /></button>
          <button class="level" title="Fit again" onclick={() => post({ type: "zoom-reset" })}>{Math.round(zoom * 100)}%</button>
          <button class="round" aria-label="Zoom in" title="Zoom in" disabled={zoom >= 4} onclick={() => nudge(ZOOM_STEP)}><Icon name="plus" size={16} /></button>
        </span>
      {/if}
      <span class="sep" aria-hidden="true"></span>
      {#if editing || marking}
        {#if marking}
          <button class="btn small" disabled={saving || !unsavedMarks} onclick={saveMarks}>{saving ? "Saving…" : "Save"}</button>
        {:else if !live}
          <button class="btn small" disabled={saving || !dirty} onclick={() => askChanges("save")}>{saving ? "Saving…" : "Save"}</button>
        {/if}
        <button class="btn ghost small" disabled={saving} onclick={done}>Done</button>
      {:else if canEdit}
        <button class="round accent" aria-label="Edit" title="Edit" onclick={startEditing}><Icon name="edit" size={18} /></button>
      {:else if canMark}
        <button class="round accent" aria-label="Mark up" title="Mark up: highlight, underline, draw" onclick={startMarking}><Icon name="highlighter" size={18} /></button>
      {/if}
      <a class="round" href={download} download aria-label="Download" title="Download"><Icon name="download" size={18} /></a>
      <button class="round" bind:this={closeButton} aria-label="Close (Esc)" title="Close (Esc)" onclick={close}><Icon name="close" size={18} /></button>
    </div>
  </header>
  {#if editing || marking}
    <EditBar send={post} sheet={facts.sheet} formats={facts.formats} slideLayouts={facts.slideLayouts} textBoxes={facts.textBoxes} {marking} {style} {tool} canUndo={marking ? marks > 0 : canUndo} {canRedo} />
  {/if}
  {#if tabs}
    <div class="sheet-tabs" role="tablist" aria-label="Sheets">
      {#each sheets as sheet, i (i)}
        <button type="button" role="tab" aria-selected={i === sheetShown} onmousedown={(e) => e.preventDefault()} onclick={() => post({ type: "set-page", page: i })}>{sheet}</button>
      {/each}
      {#if editing && facts.sheetEdits}
        <span class="sheet-tools">
          <button type="button" class="round flat" title="New sheet after this one" aria-label="New sheet" onmousedown={(e) => e.preventDefault()} onclick={() => post({ type: "sheet", call: "insertSheet" })}><Icon name="plus" size={15} /></button>
          <button type="button" class="round flat" title="Move this sheet left" aria-label="Move this sheet left" disabled={sheetShown === 0} onmousedown={(e) => e.preventDefault()} onclick={() => post({ type: "sheet", call: "moveSheet", step: -1 })}><Icon name="left" size={15} /></button>
          <button type="button" class="round flat" title="Move this sheet right" aria-label="Move this sheet right" disabled={sheetShown >= sheets.length - 1} onmousedown={(e) => e.preventDefault()} onclick={() => post({ type: "sheet", call: "moveSheet", step: 1 })}><Icon name="right" size={15} /></button>
          <button type="button" class="round flat" title="Delete this sheet" aria-label="Delete this sheet" disabled={sheets.length < 2} onmousedown={(e) => e.preventDefault()} onclick={() => post({ type: "sheet", call: "removeSheet" })}><Icon name="trash" size={15} /></button>
        </span>
      {/if}
    </div>
  {/if}
  <div class="stage">
    {#key `${key}:${editMode}:${opening}`}
      <!-- allow-scripts without allow-same-origin: the document's own scripts run, in an
           opaque origin that can't reach the app (the server sends the same sandbox). -->
      <iframe bind:this={frame} title={name} src={page(key, editMode)} sandbox="allow-scripts"></iframe>
    {/key}
    {#if facts.cut && !loading}
      <p class="banner">This sheet is big: only its first part is shown. Download it to see all of it.</p>
    {:else if stale && editing}
      <p class="banner">{plural(stale, "formula cell")} couldn't be worked out here; the saved file has them right.</p>
    {/if}
    {#if alert}<p class="toast" role="alert">{alert}</p>{/if}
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
    display: flex;
    flex-direction: column;
    background: var(--surface);
    color: var(--ink);
  }
  header {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 56px;
    padding: 8px 12px 8px 16px;
    min-width: 0;
    border-bottom: 1px solid var(--line);
  }
  .mark {
    display: grid;
    place-items: center;
    flex: none;
    width: 32px;
    height: 32px;
    border-radius: 9px;
    background: color-mix(in srgb, var(--documents) 16%, transparent);
    color: var(--documents);
  }
  .title {
    flex: 1;
    min-width: 0;
    display: grid;
    line-height: 1.25;
  }
  .title strong,
  .title small {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .title strong {
    font-weight: 600;
    font-size: 15px;
  }
  .title small {
    color: var(--muted);
    font-size: 12px;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .sep {
    width: 1px;
    height: 22px;
    margin: 0 2px;
    background: var(--line-strong);
  }
  /* Round tools, as the viewer of OpenDocument.web has them. */
  .round {
    display: inline-grid;
    place-items: center;
    width: 34px;
    height: 34px;
    flex: none;
    border-radius: 50%;
    border: 1px solid var(--line-strong);
    background: transparent;
    color: var(--ink-2);
    cursor: pointer;
    transition:
      background 0.15s,
      color 0.15s,
      border-color 0.15s;
  }
  .round:hover:not(:disabled) {
    background: var(--hover);
    color: var(--ink);
    text-decoration: none;
  }
  .round:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .round.flat {
    border-color: transparent;
    width: 30px;
    height: 30px;
  }
  .round.accent {
    border-color: var(--accent);
    color: var(--accent);
  }
  .round.accent:hover {
    background: var(--accent);
    color: var(--accent-ink);
  }
  .zoom {
    display: inline-flex;
    align-items: center;
    gap: 2px;
  }
  .zoom .round {
    width: 30px;
    height: 30px;
  }
  .level {
    min-width: 50px;
    border: 0;
    background: none;
    color: var(--ink-2);
    font: 500 13px var(--body);
    font-variant-numeric: tabular-nums;
    cursor: pointer;
  }
  .find {
    display: flex;
    align-items: center;
    gap: 2px;
    height: 36px;
    padding: 0 2px 0 12px;
    border-radius: 999px;
    border: 1px solid var(--line-strong);
    background: var(--raised);
    color: var(--muted);
  }
  .find:focus-within {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .find input {
    width: min(200px, 30vw);
    border: 0;
    outline: none;
    background: none;
    color: var(--ink);
    font: inherit;
    padding: 0 6px;
  }
  .find small {
    font-size: 12px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .people {
    display: flex;
    align-items: center;
    flex: none;
  }
  .person {
    width: 30px;
    height: 30px;
    margin-left: -6px;
    border-radius: 50%;
    border: 2px solid var(--surface);
    background: var(--c);
    color: #fff;
    font: 600 11px var(--body);
    cursor: pointer;
  }
  .person.followed {
    box-shadow: 0 0 0 2px var(--c);
  }
  .people small {
    margin-left: 6px;
    color: var(--muted);
  }
  .sheet-tabs {
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 6px 12px;
    overflow-x: auto;
    border-bottom: 1px solid var(--line);
  }
  .sheet-tabs [role="tab"] {
    flex: none;
    height: 28px;
    padding: 0 12px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--ink-2);
    font: 500 13px var(--body);
    cursor: pointer;
  }
  .sheet-tabs [role="tab"]:hover {
    background: var(--hover);
  }
  .sheet-tabs [role="tab"][aria-selected="true"] {
    background: var(--raised);
    border-color: var(--line-strong);
    color: var(--ink);
    box-shadow: var(--shadow-sm);
  }
  .sheet-tools {
    display: flex;
    margin-left: 6px;
    padding-left: 6px;
    border-left: 1px solid var(--line);
  }
  .stage {
    position: relative;
    flex: 1;
    min-height: 0;
    background: var(--surface-2);
  }
  iframe {
    width: 100%;
    height: 100%;
    border: 0;
    display: block;
  }
  .banner {
    position: absolute;
    top: 10px;
    left: 50%;
    transform: translateX(-50%);
    max-width: calc(100% - 32px);
    margin: 0;
    padding: 8px 14px;
    border-radius: 10px;
    background: var(--raised);
    box-shadow: var(--shadow);
    color: var(--ink-2);
    font-size: 13px;
  }
  .toast {
    position: absolute;
    bottom: 20px;
    left: 50%;
    transform: translateX(-50%);
    max-width: min(520px, calc(100% - 32px));
    margin: 0;
    padding: 10px 16px;
    border-radius: 12px;
    background: var(--ink);
    color: var(--surface);
    box-shadow: var(--shadow-lg);
    font-size: 14px;
    animation: rise 0.2s var(--ease);
  }
  @keyframes rise {
    from {
      opacity: 0;
      transform: translate(-50%, 8px);
    }
  }
  .veil {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    background: var(--surface-2);
  }
  .spinner {
    width: 28px;
    height: 28px;
    border-radius: 50%;
    border: 3px solid var(--line-strong);
    border-top-color: var(--accent);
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
  /* A phone: the name and the tools share one row, so the less used ones go. */
  @media (max-width: 640px) {
    header {
      padding-left: 12px;
      gap: 6px;
    }
    .mark,
    .zoom,
    .sep {
      display: none;
    }
    .find input {
      width: 28vw;
    }
  }
</style>
