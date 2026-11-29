<script lang="ts">
// Files: folders on the server as they are. Your own, folders an admin gave you, and the folders
// of your Photos libraries. Drop files or whole folders anywhere on the page to add them here.

import { DocumentView, isDocumentName } from "@allod/documents-web";
import {
  bytes,
  count,
  createUpload,
  Dialog,
  del,
  droppedFiles,
  Empty,
  get,
  Icon,
  type Picked,
  pickedFiles,
  plural,
  post,
  qs,
  type UploadInfo,
  upload,
} from "@allod/web-ui";
import { untrack } from "svelte";

interface Place {
  id: number;
  name: string;
  kind: "files" | "photos";
  writable: boolean;
  shared: boolean;
}
interface Entry {
  name: string;
  path: string;
  dir: boolean;
  size: number;
  modified: string;
}
interface Sending {
  key: string;
  file: File;
  folder: string;
  /** The folder it goes into, in its place. */
  into: string;
  place: number;
  received: number;
  error?: string;
  done: boolean;
}

let {
  placeId,
  path = "",
  navigate,
}: { placeId?: string; path?: string; navigate: (path: string) => void } = $props();

let places: Place[] | undefined = $state();
let entries: Entry[] | undefined = $state();
let writable = $state(false);
let error = $state("");
let grid = $state(load("allod.files.grid") === "1");
let dragging = $state(0);
let sending: Sending[] = $state([]);
let preview: Entry | undefined = $state();
let renaming: Entry | undefined = $state();
let newName = $state("");
let making = $state(false);
let folderName = $state("");
let moving: Entry | undefined = $state();
let moveTo = $state("");
let moveDirs: Entry[] | undefined = $state();
/** A folder (its path) something is dragged over, to move it there. */
let over: string | undefined = $state();
let previewClose: HTMLButtonElement | undefined = $state();
/** Where focus was before the preview, to go back to. */
let previewFrom: HTMLElement | null = null;

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

const place = $derived(places?.find((p) => String(p.id) === placeId) ?? places?.[0]);
const crumbs = $derived(path.split("/").filter(Boolean));
const base = $derived(place ? `/files/${place.id}` : "/files");
const at = (p: string) => `${base}${p ? `/${p.split("/").map(encodeURIComponent).join("/")}` : ""}`;
const fileUrl = (e: Entry, download = false) =>
  `/api/files/${place?.id}/file${qs({ path: e.path, download: download ? "1" : undefined })}`;
const thumbUrl = (e: Entry, size: "s" | "l" = "s") =>
  `/api/files/${place?.id}/thumb${qs({ path: e.path, size })}`;

const IMAGE = /\.(jpe?g|png|gif|webp|avif|heic|heif|tiff?|bmp|dng|cr2|cr3|nef|arw|orf|rw2|raf)$/i;
const VIDEO = /\.(mp4|mov|m4v|webm|mkv|avi|3gp)$/i;
const isImage = (e: Entry) => !e.dir && IMAGE.test(e.name);
const isVideo = (e: Entry) => !e.dir && VIDEO.test(e.name);
const when = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

async function loadPlaces() {
  try {
    places = (await get<{ places: Place[] }>("/api/files")).places;
  } catch (e) {
    places = [];
    error = (e as Error).message;
  }
}
loadPlaces();

async function refresh() {
  const id = place?.id;
  const at = path;
  if (id === undefined) return;
  try {
    const res = await get<{ entries: Entry[]; writable: boolean }>(
      `/api/files/${id}/list${qs({ path: at })}`,
    );
    if (id !== place?.id || at !== path) return;
    entries = res.entries;
    writable = res.writable;
    error = "";
  } catch (e) {
    if (id !== place?.id || at !== path) return;
    entries = [];
    error = (e as Error).message;
  }
}

$effect(() => {
  void place?.id;
  void path;
  entries = undefined;
  untrack(refresh);
});

function open(e: Entry) {
  if (e.dir) navigate(at(e.path));
  else if (isImage(e) || isVideo(e)) {
    previewFrom = document.activeElement as HTMLElement | null;
    preview = e;
  } else if (isDocumentName(e.name)) reading = e;
  else window.open(fileUrl(e), "_blank", "noopener");
}

/** A document open as pages (see DocumentView). */
let reading: Entry | undefined = $state();
const docPage = (e: Entry) => (key?: string) =>
  `/api/files/${place?.id}/doc${qs({ path: e.path, key })}`;
const unlockDoc = (e: Entry) => async (password: string) =>
  (await post<{ key: string }>(`/api/files/${place?.id}/doc/unlock`, { path: e.path, password }))
    .key;

function closePreview() {
  preview = undefined;
  previewFrom?.focus();
}

$effect(() => {
  previewClose?.focus();
});

// ---------- adding ----------

const PARALLEL = 3;
const controllers = new Map<string, AbortController>();
$effect(() => () => {
  for (const c of controllers.values()) c.abort();
});

function add(files: Picked[]) {
  if (!place || !writable) return;
  error = "";
  const into = path;
  const id = place.id;
  sending = [
    ...sending.filter((s) => !s.done),
    ...files.map((p) => ({
      key: `${Math.random()}`,
      file: p.file,
      folder: p.folder,
      into,
      place: id,
      received: 0,
      done: false,
    })),
  ];
  pump();
}

function pump() {
  const next = sending.filter((s) => !s.done && !s.error && !controllers.has(s.key));
  for (const s of next.slice(0, Math.max(0, PARALLEL - controllers.size))) send(s);
}

async function send(item: Sending) {
  // `item` is the list's own (reactive) entry: changing it changes only its row.
  const update = (patch: Partial<Sending>) => Object.assign(item, patch);
  const controller = new AbortController();
  controllers.set(item.key, controller);
  let info: UploadInfo | undefined;
  try {
    info = await createUpload(item.file, item.folder);
    info = await upload(item.file, info, (received) => update({ received }), controller.signal);
    await post(`/api/files/${item.place}/upload`, { path: item.into, uploads: [info.id] });
    update({ received: item.file.size, done: true });
  } catch (e) {
    if ((e as Error).name !== "AbortError") update({ error: (e as Error).message });
    if (info) await del(`/api/uploads/${encodeURIComponent(info.id)}`).catch(() => {});
  } finally {
    controllers.delete(item.key);
    pump();
    if (controllers.size === 0) {
      if (item.place === place?.id) refresh();
    }
  }
}

const active = $derived(sending.filter((s) => !s.done));
const total = $derived(sending.reduce((n, s) => n + s.file.size, 0));
const sent = $derived(sending.reduce((n, s) => n + s.received, 0));
const failed = $derived(sending.filter((s) => s.error));

/** Files from outside the browser, not a row of this page being moved. */
const outside = (e: DragEvent) => writable && !!e.dataTransfer?.types.includes("Files");

function onDrop(e: DragEvent) {
  e.preventDefault();
  dragging = 0;
  if (!outside(e) || !e.dataTransfer) return;
  droppedFiles(e.dataTransfer).then(add, (err: Error) => (error = err.message));
}

// ---------- changing ----------

async function makeFolder() {
  if (!place) return;
  try {
    await post(`/api/files/${place.id}/folder`, { path, name: folderName.trim() });
    making = false;
    folderName = "";
    await refresh();
  } catch (e) {
    error = (e as Error).message;
  }
}

async function rename() {
  if (!place || !renaming) return;
  try {
    await post(`/api/files/${place.id}/move`, { path: renaming.path, name: newName.trim() });
    renaming = undefined;
    await refresh();
  } catch (e) {
    error = (e as Error).message;
  }
}

// ---------- moving ----------

const parentOf = (p: string) => p.split("/").slice(0, -1).join("/");
/** Not where it is already, and a folder not into itself. */
const canMove = (e: Entry | undefined, to: string) =>
  !!e && to !== parentOf(e.path) && to !== e.path && !to.startsWith(`${e.path}/`);

async function move(e: Entry, to: string) {
  if (!place || !canMove(e, to)) return;
  try {
    await post(`/api/files/${place.id}/move`, { path: e.path, to, name: e.name });
    moving = undefined;
    await refresh();
  } catch (err) {
    error = (err as Error).message;
  }
}

async function browseMove(to: string) {
  const id = place?.id;
  moveTo = to;
  moveDirs = undefined;
  try {
    const res = await get<{ entries: Entry[] }>(`/api/files/${id}/list${qs({ path: to })}`);
    if (moveTo === to) moveDirs = res.entries.filter((e) => e.dir);
  } catch (err) {
    error = (err as Error).message;
    moveDirs = [];
  }
}

function startMove(e: Entry) {
  error = "";
  moving = e;
  browseMove(parentOf(e.path));
}

// Dragging a row onto a folder (or a folder above, in the path) moves it there.
let dragged: Entry | undefined;
function dragStart(ev: DragEvent, e: Entry) {
  if (!writable || !ev.dataTransfer) return;
  dragged = e;
  ev.dataTransfer.effectAllowed = "move";
  ev.dataTransfer.setData("text/plain", e.name);
}
const dropOn = (to: string) => ({
  ondragover: (ev: DragEvent) => {
    if (!canMove(dragged, to)) return;
    ev.preventDefault();
    over = to;
  },
  ondragleave: () => {
    if (over === to) over = undefined;
  },
  ondrop: (ev: DragEvent) => {
    const e = dragged;
    if (!e || !canMove(e, to)) return;
    ev.preventDefault();
    ev.stopPropagation();
    over = undefined;
    move(e, to);
  },
});
function dragEnd() {
  dragged = undefined;
  over = undefined;
}

// ---------- the bin ----------

interface BinItem {
  id: string;
  name: string;
  path: string;
  deletedAt: string;
  by: string;
  size: number;
  dir: boolean;
}
interface Bin {
  items: BinItem[];
  bytes: number;
  days: number;
  /** Whose quota the bin counts towards: "yours", the owner's username, or nobody's. */
  quota: string | null;
}

/** What was just moved to the bin, to take back. */
let undo: { place: number; item: BinItem } | undefined = $state();
let undoTimer: ReturnType<typeof setTimeout> | undefined;
let binOpen = $state(false);
let bin: Bin | undefined = $state();
/** An item's id, or "all", waiting for a yes before it goes for good. */
let confirming: string | undefined = $state();
let binError = $state("");

/** Deleting moves to the place's bin at once; a note offers to take it back. */
async function remove(e: Entry) {
  if (!place) return;
  const id = place.id;
  try {
    const res = await del<{ item: BinItem }>(`/api/files/${id}/item${qs({ path: e.path })}`);
    clearTimeout(undoTimer);
    undo = { place: id, item: res.item };
    undoTimer = setTimeout(() => (undo = undefined), 10_000);
    await refresh();
  } catch (err) {
    error = (err as Error).message;
  }
}

async function takeBack() {
  const u = undo;
  if (!u) return;
  undo = undefined;
  clearTimeout(undoTimer);
  try {
    await post(`/api/files/${u.place}/bin/${encodeURIComponent(u.item.id)}/restore`);
    if (u.place === place?.id) await refresh();
  } catch (err) {
    error = (err as Error).message;
  }
}

async function loadBin() {
  const id = place?.id;
  if (id === undefined) return;
  try {
    const res = await get<Bin>(`/api/files/${id}/bin`);
    if (id === place?.id) bin = res;
    binError = "";
  } catch (err) {
    binError = (err as Error).message;
  }
}

function openBin() {
  bin = undefined;
  binError = "";
  confirming = undefined;
  binOpen = true;
  loadBin();
}

async function inBin(work: () => Promise<unknown>) {
  try {
    await work();
    confirming = undefined;
    await Promise.all([loadBin(), refresh()]);
  } catch (err) {
    binError = (err as Error).message;
  }
}
const binUrl = (i?: BinItem) =>
  `/api/files/${place?.id}/bin${i ? `/${encodeURIComponent(i.id)}` : ""}`;
const restoreItem = (i: BinItem) => inBin(() => post(`${binUrl(i)}/restore`));
const purgeItem = (i: BinItem) => inBin(() => del(binUrl(i)));
const emptyBin = () => inBin(() => del(binUrl()));
/** Days until something in the bin goes for good. */
const daysLeft = (i: BinItem, days: number) =>
  Math.max(0, days - Math.floor((Date.now() - Date.parse(i.deletedAt)) / 86_400_000));
</script>

<svelte:window onkeydown={(e) => preview && e.key === "Escape" && closePreview()} />

<div
  class="page"
  role="region"
  aria-label="Files"
  ondragenter={(e) => { if (outside(e)) { e.preventDefault(); dragging++; } }}
  ondragover={(e) => { if (outside(e)) e.preventDefault(); }}
  ondragleave={(e) => { if (outside(e)) dragging = Math.max(0, dragging - 1); }}
  ondrop={onDrop}
>
  <aside class="places" aria-label="Places">
    {#each places ?? [] as p (p.id)}
      <button class="placebtn" class:on={p.id === place?.id} onclick={() => navigate(`/files/${p.id}`)}>
        <img src="/brand/apps/{p.kind === 'photos' ? 'photos' : 'files'}.svg" alt="" width="20" height="20" />
        <span>{p.name}</span>
        {#if !p.writable}<small title="You can look, not change">view</small>{/if}
      </button>
    {/each}
  </aside>

  <section class="main">
    <header class="head">
      <div class="titles">
        <select class="select places-select" value={place?.id} onchange={(e) => navigate(`/files/${(e.currentTarget as HTMLSelectElement).value}`)} aria-label="Place">
          {#each places ?? [] as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
        </select>
        <nav class="crumbs" aria-label="Folder">
          <button class="crumb" class:over={over === ""} onclick={() => navigate(at(""))} {...dropOn("")}>{place?.name ?? "Files"}</button>
          {#each crumbs as c, i (i)}
            <Icon name="right" size={14} />
            {@const to = crumbs.slice(0, i + 1).join("/")}
            <button class="crumb" class:over={over === to} onclick={() => navigate(at(to))} {...dropOn(to)}>{c}</button>
          {/each}
        </nav>
        <p class="subtitle">
          {#if entries}{plural(entries.length, "item")}{:else}&nbsp;{/if}
          {#if place?.kind === "photos" && writable}· Photos picks up what you change here{/if}
          {#if place && !writable}· you can look, not change{/if}
        </p>
      </div>
      <div class="controls">
        <div class="tabs" role="tablist" aria-label="View">
          <button role="tab" aria-selected={!grid} aria-label="List" title="List" onclick={() => { grid = false; save("allod.files.grid", "0"); }}><Icon name="file" size={16} /></button>
          <button role="tab" aria-selected={grid} aria-label="Grid" title="Grid" onclick={() => { grid = true; save("allod.files.grid", "1"); }}><Icon name="image" size={16} /></button>
        </div>
        {#if writable}
          <button class="btn ghost small" onclick={() => { folderName = ""; making = true; }}><Icon name="plus" size={16} /> Folder</button>
          <label class="btn small">
            <input class="sr-only" type="file" multiple onchange={(e) => { const i = e.currentTarget as HTMLInputElement; if (i.files) add(pickedFiles(i.files)); i.value = ""; }} />
            <Icon name="upload" size={16} /> Add files
          </label>
          <label class="btn ghost small">
            <input class="sr-only" type="file" webkitdirectory onchange={(e) => { const i = e.currentTarget as HTMLInputElement; if (i.files) add(pickedFiles(i.files)); i.value = ""; }} />
            <Icon name="folder" size={16} /> Add a folder
          </label>
          <button class="btn quiet small" onclick={openBin} title="What was deleted here, for 30 days"><Icon name="trash" size={16} /> Bin</button>
        {/if}
      </div>
    </header>

    {#if error}<p class="error-box">{error}</p>{/if}

    {#if places?.length === 0}
      {#if !error}<Empty mark="/brand/apps/files.svg" title="No folders for you yet">Ask an admin to give you one.</Empty>{/if}
    {:else if entries === undefined}
      <div class="skeleton" style="height: 200px; border-radius: 16px"></div>
    {:else if entries.length === 0 && !error}
      <Empty mark="/brand/apps/files.svg" title={crumbs.length ? "This folder is empty" : "Nothing here yet"}>
        {#if writable}Drop files or whole folders anywhere on this page; they keep their names and folders.{:else}There is nothing in this folder.{/if}
      </Empty>
    {:else if grid}
      <ul class="grid">
        {#each entries as e (e.path)}
          <li class="tile" class:over={over === e.path} draggable={writable} ondragstart={(ev) => dragStart(ev, e)} ondragend={dragEnd} {...e.dir ? dropOn(e.path) : {}}>
            <button class="open" onclick={() => open(e)} title={e.name}>
              <span class="pic">
                {#if isImage(e) || isVideo(e)}
                  <img src={thumbUrl(e)} alt="" loading="lazy" onerror={(ev) => ((ev.currentTarget as HTMLImageElement).style.visibility = "hidden")} />
                {:else}
                  <Icon name={e.dir ? "folder" : "file"} size={34} />
                {/if}
              </span>
              <span class="name">{e.name}</span>
            </button>
          </li>
        {/each}
      </ul>
    {:else}
      <ul class="list">
        {#each entries as e (e.path)}
          <li class="row" class:over={over === e.path} draggable={writable} ondragstart={(ev) => dragStart(ev, e)} ondragend={dragEnd} {...e.dir ? dropOn(e.path) : {}}>
            <button class="open" onclick={() => open(e)}>
              <span class="ico">
                {#if isImage(e) || isVideo(e)}
                  <img src={thumbUrl(e)} alt="" loading="lazy" onerror={(ev) => ((ev.currentTarget as HTMLImageElement).style.visibility = "hidden")} />
                {:else}
                  <Icon name={e.dir ? "folder" : "file"} size={20} />
                {/if}
              </span>
              <span class="name" title={e.name}>{e.name}</span>
              <small class="meta">{e.dir ? "" : bytes(e.size)}</small>
              <small class="meta when">{when(e.modified)}</small>
            </button>
            <span class="acts">
              {#if e.dir}
                <span class="icon-btn spacer" aria-hidden="true"></span>
              {:else}
                <a class="icon-btn" href={fileUrl(e, true)} download aria-label="Download {e.name}" title="Download"><Icon name="download" size={17} /></a>
              {/if}
              {#if writable}
                <button class="icon-btn" aria-label="Rename {e.name}" title="Rename" onclick={() => { renaming = e; newName = e.name; }}><Icon name="edit" size={17} /></button>
                <button class="icon-btn" aria-label="Move {e.name}" title="Move to…" onclick={() => startMove(e)}><Icon name="move" size={17} /></button>
                <button class="icon-btn" aria-label="Delete {e.name}" title="Delete (to the bin)" onclick={() => remove(e)}><Icon name="trash" size={17} /></button>
              {/if}
            </span>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  {#if dragging > 0}
    <div class="dropping" aria-hidden="true">
      <Icon name="upload" size={34} />
      <strong>Drop to add to {crumbs.at(-1) ?? place?.name}</strong>
    </div>
  {/if}

  {#if active.length}
    <div class="card sending" role="status">
      <div class="shead">
        <strong>{failed.length ? `${plural(failed.length, "file")} didn't make it` : `Adding ${plural(active.length, "file")}`}</strong>
        <small>{bytes(sent)} of {bytes(total)}</small>
        {#if failed.length}<button class="icon-btn" aria-label="Close" onclick={() => (sending = sending.filter((s) => !s.error))}><Icon name="close" size={16} /></button>{/if}
      </div>
      <div class="bar"><i style:width="{total ? (sent / total) * 100 : 0}%"></i></div>
      {#each failed.slice(0, 3) as f (f.key)}<small class="bad">{f.file.name}: {f.error}</small>{/each}
    </div>
  {/if}

  {#if undo}
    <div class="card toast" role="status">
      <span><strong>{undo.item.name}</strong> is in the bin.</span>
      <button class="btn quiet small" onclick={takeBack}><Icon name="undo" size={16} /> Undo</button>
      <button class="icon-btn" aria-label="Close" onclick={() => (undo = undefined)}><Icon name="close" size={16} /></button>
    </div>
  {/if}
</div>

{#if reading}
  {@const doc = reading}
  <DocumentView name={doc.name} page={docPage(doc)} download={fileUrl(doc, true)} unlock={unlockDoc(doc)} onClose={() => (reading = undefined)} />
{/if}

{#if preview}
  {@const shown = preview}
  <div class="preview" role="dialog" aria-modal="true" aria-label={shown.name}>
    <header>
      <strong>{shown.name}</strong>
      <a class="icon-btn" href={fileUrl(shown, true)} download aria-label="Download"><Icon name="download" /></a>
      <button class="icon-btn" aria-label="Close (Esc)" bind:this={previewClose} onclick={closePreview}><Icon name="close" /></button>
    </header>
    {#if isVideo(shown)}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video src={fileUrl(shown)} controls autoplay></video>
    {:else}
      <img src={thumbUrl(shown, "l")} alt={shown.name} />
    {/if}
  </div>
{/if}

<Dialog bind:open={making} title="New folder" width={400}>
  <form id="mk" onsubmit={(e) => { e.preventDefault(); makeFolder(); }}>
    <input class="input" bind:value={folderName} placeholder="Name" aria-label="Folder name" />
  </form>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (making = false)}>Cancel</button>
    <button class="btn" type="submit" form="mk" disabled={!folderName.trim()}>Make it</button>
  {/snippet}
</Dialog>

<Dialog bind:open={() => !!moving, (v) => !v && (moving = undefined)} title="Move to…" width={440}>
  <p class="where">Where should <strong>{moving?.name}</strong> go?</p>
  <nav class="mcrumbs" aria-label="Folder">
    <button class="btn quiet small" onclick={() => browseMove("")}>{place?.name}</button>
    {#each moveTo.split("/").filter(Boolean) as c, i (i)}
      <Icon name="right" size={14} />
      <button class="btn quiet small" onclick={() => browseMove(moveTo.split("/").slice(0, i + 1).join("/"))}>{c}</button>
    {/each}
  </nav>
  <ul class="dirs">
    {#if moveDirs === undefined}
      <li class="skeleton" style="height: 40px; border-radius: 9px"></li>
    {:else}
      {#each moveDirs.filter((d) => d.path !== moving?.path) as d (d.path)}
        <li><button class="dir" onclick={() => browseMove(d.path)}><Icon name="folder" size={18} /><span>{d.name}</span><Icon name="right" size={16} /></button></li>
      {:else}
        <li class="muted">No folders in here.</li>
      {/each}
    {/if}
  </ul>
  {#if error}<p class="error-box">{error}</p>{/if}
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (moving = undefined)}>Cancel</button>
    <button class="btn" disabled={!canMove(moving, moveTo)} onclick={() => moving && move(moving, moveTo)}>Move here</button>
  {/snippet}
</Dialog>

<Dialog bind:open={() => !!renaming, (v) => !v && (renaming = undefined)} title="Rename" width={400}>
  <form id="rn" onsubmit={(e) => { e.preventDefault(); rename(); }}>
    <input class="input" bind:value={newName} aria-label="New name" />
  </form>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (renaming = undefined)}>Cancel</button>
    <button class="btn" type="submit" form="rn" disabled={!newName.trim()}>Rename</button>
  {/snippet}
</Dialog>

<Dialog bind:open={binOpen} title="Bin" width={600}>
  {#if binError}<p class="error-box">{binError}</p>{/if}
  {#if bin === undefined}
    {#if !binError}<div class="skeleton" style="height: 120px; border-radius: 12px"></div>{/if}
  {:else if bin.items.length === 0}
    <p class="muted">The bin is empty. What you delete in {place?.name} waits here for {bin.days} days before it goes for good.</p>
  {:else}
    <ul class="binlist">
      {#each bin.items as i (i.id)}
        <li class="binrow">
          <span class="ico"><Icon name={i.dir ? "folder" : "file"} size={20} /></span>
          <span class="bininfo">
            <span class="name" title={i.name}>{i.name}</span>
            <small class="muted" title={i.path}>
              {bytes(i.size)} · from {parentOf(i.path) || place?.name} · {when(i.deletedAt)}{i.by ? ` by ${i.by}` : ""}
            </small>
          </span>
          {#if confirming === i.id}
            <span class="sure">
              <button class="btn ghost small" onclick={() => (confirming = undefined)}>Keep</button>
              <button class="btn danger small" onclick={() => purgeItem(i)}>Delete for good</button>
            </span>
          {:else}
            <span class="sure">
              <small class="muted left" title="Then it is removed for good">{plural(daysLeft(i, bin.days), "day")} left</small>
              <button class="btn ghost small" onclick={() => restoreItem(i)}><Icon name="undo" size={15} /> Restore</button>
              <button class="icon-btn" aria-label="Delete {i.name} for good" title="Delete for good" onclick={() => (confirming = i.id)}><Icon name="trash" size={17} /></button>
            </span>
          {/if}
        </li>
      {/each}
    </ul>
    <p class="muted binnote">
      Things stay in the bin for {bin.days} days, then they are removed for good.
      {`They still take up room${bin.quota === "yours" ? " in your quota" : bin.quota ? ` in ${bin.quota}'s quota` : ""}: emptying the bin frees ${bytes(bin.bytes)}.`}
    </p>
  {/if}
  {#snippet actions()}
    {#if confirming === "all"}
      <span class="muted grow">Everything in the bin goes for good.</span>
      <button class="btn ghost" onclick={() => (confirming = undefined)}>Keep it</button>
      <button class="btn danger" onclick={emptyBin}>Empty the bin</button>
    {:else}
      <button class="btn ghost" onclick={() => (binOpen = false)}>Close</button>
      <button class="btn danger" disabled={!bin?.items.length} onclick={() => (confirming = "all")}>Empty the bin</button>
    {/if}
  {/snippet}
</Dialog>

<style>
  .page {
    display: grid;
    grid-template-columns: 220px minmax(0, 1fr);
    gap: 26px;
    padding: 28px clamp(16px, 3vw, 36px) 80px;
    min-height: 100%;
    position: relative;
  }
  .places {
    display: grid;
    align-content: start;
    gap: 2px;
    padding-top: 6px;
  }
  .placebtn {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border: 0;
    border-radius: 10px;
    background: transparent;
    color: var(--ink-2);
    text-align: left;
    cursor: pointer;
    font: inherit;
    font-size: 14px;
    min-width: 0;
  }
  .placebtn span {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .placebtn small {
    color: var(--muted);
    font-size: 11px;
  }
  .placebtn:hover {
    background: var(--hover);
  }
  .placebtn.on {
    background: var(--surface);
    color: var(--ink);
    font-weight: 600;
    box-shadow: 0 1px 0 var(--line);
  }
  .places-select {
    display: none;
    margin-bottom: 10px;
    max-width: 100%;
  }
  .main {
    min-width: 0;
  }
  .head {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: 16px;
    flex-wrap: wrap;
    margin-bottom: 18px;
  }
  .titles {
    min-width: 0;
    flex: 1 1 280px;
  }
  .crumbs {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
    color: var(--muted);
    min-width: 0;
  }
  .crumb {
    border: 0;
    background: none;
    padding: 2px 4px;
    border-radius: 6px;
    font: 500 26px var(--display);
    color: var(--ink);
    cursor: pointer;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .crumbs .crumb:not(:last-child) {
    color: var(--muted);
    font-size: 20px;
  }
  .crumb:hover {
    background: var(--hover);
  }
  .controls {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
  }
  .controls label {
    cursor: pointer;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
  }
  .row {
    display: flex;
    align-items: center;
    border-bottom: 1px solid var(--line);
    min-width: 0;
  }
  .row .open {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 6px;
    border: 0;
    background: none;
    text-align: left;
    cursor: pointer;
    color: var(--ink);
    font: inherit;
    min-width: 0;
    border-radius: 8px;
  }
  .row .open:hover {
    background: var(--hover);
  }
  .ico {
    width: 36px;
    height: 36px;
    border-radius: 7px;
    display: grid;
    place-items: center;
    background: var(--surface-2);
    color: var(--muted);
    overflow: hidden;
    flex: none;
  }
  .ico img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .meta {
    color: var(--muted);
    width: 80px;
    text-align: right;
    flex: none;
  }
  .when {
    width: 110px;
  }
  .acts {
    display: flex;
    gap: 2px;
    opacity: 0;
    transition: opacity 0.15s;
  }
  .row:hover .acts,
  .row:focus-within .acts {
    opacity: 1;
  }
  .row.over .open,
  .tile.over .pic,
  .crumb.over {
    background: var(--accent-soft);
    box-shadow: inset 0 0 0 2px var(--accent);
  }
  .where {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .mcrumbs {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 2px;
    color: var(--muted);
  }
  .dirs {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
    max-height: 300px;
    overflow: auto;
  }
  .dirs .muted {
    color: var(--muted);
    padding: 8px 10px;
  }
  .dir {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 9px 10px;
    border: 0;
    border-radius: 9px;
    background: none;
    color: var(--ink);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .dir:hover {
    background: var(--hover);
  }
  .dir span {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .spacer {
    visibility: hidden;
  }
  @media (hover: none) {
    .acts {
      opacity: 1;
    }
  }
  .grid {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
    gap: 14px;
  }
  .tile .open {
    width: 100%;
    display: grid;
    gap: 6px;
    border: 0;
    background: none;
    padding: 0;
    cursor: pointer;
    color: var(--ink);
    font: inherit;
    text-align: left;
    min-width: 0;
  }
  .pic {
    aspect-ratio: 1;
    border-radius: 12px;
    background: var(--surface);
    border: 1px solid var(--line);
    display: grid;
    place-items: center;
    color: var(--muted);
    overflow: hidden;
  }
  .pic img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .tile .name {
    font-size: 13px;
  }
  .tile .open:hover .pic {
    border-color: var(--accent);
  }
  .dropping {
    position: absolute;
    inset: 12px;
    border: 2px dashed var(--accent);
    border-radius: 20px;
    background: color-mix(in srgb, var(--accent-soft) 70%, transparent);
    display: grid;
    place-content: center;
    justify-items: center;
    gap: 8px;
    color: var(--accent);
    pointer-events: none;
    font-size: 18px;
  }
  .toast {
    position: fixed;
    left: 50%;
    bottom: 20px;
    transform: translateX(-50%);
    width: max-content;
    max-width: calc(100vw - 32px);
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 6px 6px 16px;
    z-index: 21;
    animation: rise 0.25s var(--ease);
  }
  .toast span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  @keyframes rise {
    from {
      opacity: 0;
      transform: translate(-50%, 10px);
    }
  }
  .muted {
    color: var(--muted);
    margin: 0;
  }
  .grow {
    flex: 1;
    align-self: center;
  }
  .binlist {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
  }
  .binrow {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 0;
    border-bottom: 1px solid var(--line);
    min-width: 0;
  }
  .bininfo {
    flex: 1;
    min-width: 0;
    display: grid;
  }
  .bininfo small {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sure {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .sure .left {
    margin-right: 4px;
  }
  .binnote {
    font-size: 13px;
  }
  .sending {
    position: fixed;
    right: 20px;
    bottom: 20px;
    width: min(340px, calc(100vw - 40px));
    padding: 12px 14px;
    display: grid;
    gap: 8px;
    z-index: 20;
  }
  @media (max-width: 820px) {
    /* Above the app's tab bar. */
    .sending {
      bottom: calc(76px + env(safe-area-inset-bottom));
    }
    .toast {
      bottom: calc(76px + env(safe-area-inset-bottom));
    }
  }
  .shead {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .shead strong {
    flex: 1;
  }
  .bad {
    color: var(--bad);
  }
  .preview {
    position: fixed;
    inset: 0;
    z-index: 100;
    background: #0e0c0b;
    display: grid;
    grid-template-rows: auto 1fr;
    color: #f4efe6;
  }
  .preview header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 16px;
  }
  .preview header strong {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .preview .icon-btn {
    color: inherit;
  }
  .preview img,
  .preview video {
    max-width: 100%;
    max-height: 100%;
    margin: auto;
    object-fit: contain;
    min-height: 0;
  }
  @media (max-width: 800px) {
    .page {
      grid-template-columns: minmax(0, 1fr);
    }
    .meta {
      width: auto;
    }
    .acts {
      opacity: 1;
    }
    .places {
      display: none;
    }
    .places-select {
      display: block;
    }
    .when {
      display: none;
    }
    .sure .left {
      display: none;
    }
    .bininfo small {
      white-space: normal;
    }
  }
</style>
