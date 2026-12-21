<script lang="ts">
// Notes: cards of notes and checklists, pinned ones first; notebooks and labels to narrow them;
// an editor that saves as you type (checked against what it read: a change made elsewhere is
// never overwritten). The files are Markdown, readable by any editor. See spec/notes.md.
import {
  ApiError,
  Dialog,
  del,
  Empty,
  get,
  Icon,
  type Library,
  plural,
  post,
  qs,
} from "@allod/web-ui";
import { untrack } from "svelte";

let {
  library,
  libraries,
  navigate,
  params,
}: {
  library: Library;
  libraries: Library[];
  navigate: (to: string) => void;
  params: URLSearchParams;
} = $props();

interface Summary {
  id: string;
  path: string;
  title: string;
  folder: string;
  snippet: string;
  created: string;
  updated: string;
  pinned?: boolean;
  archived?: boolean;
  color?: string;
  labels?: string[];
  checklist?: { done: number; total: number };
  attachments: string[];
  etag: string;
}
interface Note extends Summary {
  body: string;
}

const COLORS = [
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
  "blue",
  "purple",
  "pink",
  "brown",
  "gray",
];

let notes: Summary[] | undefined = $state();
let folders: string[] = $state([]);
let labels: { name: string; count: number }[] = $state([]);
let writable = $state(false);
let error = $state("");
let filter = $state("");
const folder = $derived(params.get("folder") ?? "");
const label = $derived(params.get("label") ?? "");
const archive = $derived(params.get("archive") === "1");

/** The note open in the editor, and what is typed. */
let open: Note | undefined = $state();
let title = $state("");
let body = $state("");
let saving = $state(false);
let saveError = $state("");
let conflict = $state(false);
/** Others who have the open note open now. */
let editors: string[] = $state([]);
/** Both changed the same lines; both versions were kept. */
let mergedBoth = $state(false);
let timer: ReturnType<typeof setTimeout> | undefined;
let undo: { items: string[]; title: string } | undefined = $state();
let makingFolder = $state(false);
let folderName = $state("");
let labelDraft = $state("");

async function load() {
  const id = library.id;
  try {
    const r = await get<{
      notes: Summary[];
      folders: string[];
      labels: { name: string; count: number }[];
      writable: boolean;
    }>(`/api/notes/${id}`);
    if (id !== library.id) return;
    notes = r.notes;
    folders = r.folders;
    labels = r.labels;
    writable = r.writable;
    error = "";
  } catch (e) {
    error = (e as Error).message;
    notes = [];
  }
}

$effect(() => {
  void library.id;
  notes = undefined;
  untrack(load);
});

// A link to one note (from search): opened once the notes are there.
let opened = "";
$effect(() => {
  const want = params.get("open") ?? "";
  if (!want || !notes || opened === want) return;
  opened = want;
  const n = notes.find((x) => x.path === want);
  if (n) untrack(() => openNote(n));
});

const base = $derived(`/notes/${library.id}`);
const go = (p: Record<string, string | undefined>) =>
  navigate(
    `${base}${qs({ folder: folder || undefined, label: label || undefined, archive: archive ? "1" : undefined, ...p })}`,
  );

const shown = $derived(
  (notes ?? []).filter((n) => {
    if (!!n.archived !== archive) return false;
    if (folder && n.folder !== folder && !n.folder.startsWith(`${folder}/`)) return false;
    if (label && !(n.labels ?? []).includes(label)) return false;
    if (filter.trim()) {
      const hay = `${n.title}\n${n.snippet}\n${(n.labels ?? []).join(" ")}`.toLowerCase();
      if (
        !filter
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean)
          .every((w) => hay.includes(w))
      )
        return false;
    }
    return true;
  }),
);
const pinned = $derived(shown.filter((n) => n.pinned));
const others = $derived(shown.filter((n) => !n.pinned));

// ---------- editing ----------

async function openNote(n: Summary) {
  try {
    const r = await get<{ note: Note }>(`/api/notes/${library.id}/note${qs({ path: n.path })}`);
    open = r.note;
    title = r.note.title === "Untitled" ? "" : r.note.title;
    body = r.note.body;
    saveError = "";
    conflict = false;
  } catch (e) {
    error = (e as Error).message;
  }
}

async function newNote(checklist = false) {
  try {
    const r = await post<{ note: Note }>(`/api/notes/${library.id}/note`, {
      title: "",
      body: checklist ? "- [ ] " : "",
      folder,
      ...(label ? { labels: [label] } : {}),
    });
    open = r.note;
    title = "";
    body = r.note.body;
    saveError = "";
    conflict = false;
    await load();
  } catch (e) {
    error = (e as Error).message;
  }
}

/** Saves what is in the editor (and any other change asked for). */
async function save(extra: Record<string, unknown> = {}) {
  const n = open;
  if (!n || conflict) return;
  clearTimeout(timer);
  saving = true;
  const sentTitle = title;
  const sentBody = body;
  try {
    const r = await post<{ note: Note & { merged?: { clean: boolean } } }>(
      `/api/notes/${library.id}/note`,
      {
        path: n.path,
        etag: n.etag,
        // What it was when read: a change made meanwhile (by someone else) is merged with it.
        base: { title: n.title, body: n.body },
        title: title.trim() || firstLine(body),
        body,
        ...extra,
      },
    );
    if (open?.id === r.note.id) {
      open = r.note;
      // Merged with a change made meanwhile: the editor shows the result, unless more was typed
      // since (that is merged at the next save).
      if (r.note.merged && body === sentBody && title === sentTitle) {
        body = r.note.body;
        title = r.note.title === "Untitled" ? "" : r.note.title;
      }
      if (r.note.merged && !r.note.merged.clean) mergedBoth = true;
    }
    saveError = "";
    await load();
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) conflict = true;
    else saveError = (e as Error).message;
  } finally {
    saving = false;
  }
}

const firstLine = (text: string) =>
  text
    .replace(/^[-*+] \[[ xX]\] /gm, "")
    .trim()
    .split("\n")[0]
    ?.slice(0, 60) || "Untitled";

function typed() {
  clearTimeout(timer);
  timer = setTimeout(() => save(), 800);
}

// While a note is open: a change made elsewhere shows (if nothing is being typed), and who else
// has it open.
$effect(() => {
  const id = open?.id;
  if (!id) {
    editors = [];
    mergedBoth = false;
    return;
  }
  const look = async () => {
    const n = open;
    if (!n || n.id !== id) return;
    try {
      const r = await get<{ etag: string; editors: string[] }>(
        `/api/notes/${library.id}/watch${qs({ path: n.path })}`,
      );
      editors = r.editors;
      const typing = title !== (n.title === "Untitled" ? "" : n.title) || body !== n.body || saving;
      if (r.etag !== n.etag && !typing && open?.id === id) await openNote(n);
    } catch {}
  };
  untrack(look);
  const t = setInterval(look, 3000);
  return () => clearInterval(t);
});

async function close() {
  if (open && (title !== (open.title === "Untitled" ? "" : open.title) || body !== open.body))
    await save();
  open = undefined;
}

async function reopen() {
  const n = open;
  if (!n) return;
  conflict = false;
  await openNote(n);
}

async function remove(n: Summary) {
  try {
    const r = await del<{ items: string[] }>(
      `/api/notes/${library.id}/note${qs({ path: n.path })}`,
    );
    undo = { items: r.items, title: n.title };
    setTimeout(() => (undo = undefined), 10_000);
    if (open?.path === n.path) open = undefined;
    await load();
  } catch (e) {
    error = (e as Error).message;
  }
}

async function takeBack() {
  const u = undo;
  undo = undefined;
  if (!u) return;
  await post(`/api/notes/${library.id}/restore`, { items: u.items }).catch(
    (e: Error) => (error = e.message),
  );
  await load();
}

/** Ticks or unticks a checklist item on a card, straight away. */
async function tick(n: Summary, index: number) {
  try {
    const r = await get<{ note: Note }>(`/api/notes/${library.id}/note${qs({ path: n.path })}`);
    let i = -1;
    const next = r.note.body.replace(/^(\s*[-*+] \[)( |x|X)(\] )/gm, (all, a, mark, b) => {
      i++;
      return i === index ? `${a}${mark === " " ? "x" : " "}${b}` : all;
    });
    await post(`/api/notes/${library.id}/note`, {
      path: n.path,
      etag: r.note.etag,
      title: r.note.title,
      body: next,
    });
    await load();
  } catch (e) {
    error = (e as Error).message;
  }
}

/** The checklist items of a card (from its snippet: the first ones). */
function items(n: Summary): { text: string; done: boolean }[] {
  return [...n.snippet.matchAll(/^\s*[-*+] \[( |x|X)\] (.*)$/gm)].map((m) => ({
    done: m[1] !== " ",
    text: m[2] ?? "",
  }));
}
const plainText = (n: Summary) => n.snippet.replace(/^\s*[-*+] \[( |x|X)\] .*$/gm, "").trim();

async function attach(files: FileList | null) {
  const n = open;
  if (!n || !files) return;
  for (const f of files) {
    try {
      const res = await fetch(
        `/api/notes/${library.id}/attach${qs({ path: n.path, name: f.name })}`,
        { method: "POST", body: f, headers: { "x-allod": "1" }, credentials: "same-origin" },
      );
      if (!res.ok)
        throw new Error((await res.json().catch(() => ({}))).error ?? "it didn't upload");
      const r = (await res.json()) as { note: Note };
      if (open?.id === r.note.id) open = { ...r.note, body };
    } catch (e) {
      saveError = (e as Error).message;
    }
  }
  await load();
}

async function moveTo(to: string) {
  const n = open;
  if (!n) return;
  await save();
  try {
    const r = await post<{ note: Note }>(`/api/notes/${library.id}/move`, {
      path: open?.path,
      folder: to,
    });
    open = r.note;
    await load();
  } catch (e) {
    saveError = (e as Error).message;
  }
}

async function makeFolder() {
  try {
    await post(`/api/notes/${library.id}/folder`, { path: folderName.trim() });
    makingFolder = false;
    go({ folder: folderName.trim() });
    folderName = "";
    await load();
  } catch (e) {
    error = (e as Error).message;
  }
}

const isImage = (name: string) => /\.(jpe?g|png|gif|webp|avif)$/i.test(name);
const attachmentUrl = (n: Summary, name: string, download = false) =>
  `/api/notes/${library.id}/attachment${qs({ path: n.path, name, download: download ? "1" : undefined })}`;
const when = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
</script>

<div class="page">
  <header class="head">
    <div>
      <h1 class="title">Notes</h1>
      <p class="subtitle">{#if notes}{plural(shown.length, "note")}{#if folder} in {folder}{/if}{#if label} · {label}{/if}{#if archive} · archived{/if}{:else}&nbsp;{/if}</p>
    </div>
    <div class="controls">
      <label class="search"><Icon name="search" size={16} /><input class="input" type="search" bind:value={filter} placeholder="Find in notes" aria-label="Find in notes" /></label>
      {#if libraries.length > 1}
        <select class="select" value={library.id} onchange={(e) => navigate(`/notes/${(e.currentTarget as HTMLSelectElement).value}`)} aria-label="Notes library">
          {#each libraries as l (l.id)}<option value={l.id}>{l.name}</option>{/each}
        </select>
      {/if}
      {#if writable}
        <button class="btn ghost small" onclick={() => newNote(true)}><Icon name="check" size={16} /> List</button>
        <button class="btn small" onclick={() => newNote()}><Icon name="plus" size={16} /> Note</button>
      {/if}
    </div>
  </header>

  <nav class="chips" aria-label="Notebooks and labels">
    <button class="chip" class:on={!folder && !label && !archive} onclick={() => navigate(base)}>All</button>
    {#each folders as f (f)}
      <button class="chip" class:on={folder === f} onclick={() => go({ folder: folder === f ? undefined : f })}><Icon name="folder" size={14} /> {f}</button>
    {/each}
    {#each labels as l (l.name)}
      <button class="chip" class:on={label === l.name} onclick={() => go({ label: label === l.name ? undefined : l.name })}><Icon name="tag" size={14} /> {l.name} <span>{l.count}</span></button>
    {/each}
    <button class="chip" class:on={archive} onclick={() => go({ archive: archive ? undefined : "1" })}><Icon name="inbox" size={14} /> Archive</button>
    {#if writable}<button class="chip quiet" onclick={() => { folderName = ""; makingFolder = true; }}><Icon name="plus" size={14} /> Notebook</button>{/if}
  </nav>

  {#if error}<p class="error-box">{error}</p>{/if}

  {#if notes === undefined}
    <div class="skeleton" style="height: 180px; border-radius: 16px"></div>
  {:else if notes.length === 0}
    <Empty mark="/brand/apps/notes.svg" title="Your notes will live here">
      Write a note or a checklist, or bring your notes from Google Keep (Import). Each note is a
      Markdown file in your folder, readable by any editor.
      {#snippet actions()}
        {#if writable}<button class="btn" onclick={() => newNote()}><Icon name="plus" size={18} /> New note</button>{/if}
      {/snippet}
    </Empty>
  {:else if shown.length === 0}
    <p class="muted">No notes here.</p>
  {:else}
    {#each [{ title: "Pinned", list: pinned }, { title: pinned.length ? "Others" : "", list: others }] as group (group.title)}
      {#if group.list.length}
        {#if group.title}<h2 class="group">{group.title}</h2>{/if}
        <div class="cards">
          {#each group.list as n (n.path)}
            <article class="card note" data-color={n.color ?? ""}>
              <button class="open" onclick={() => openNote(n)} aria-label="Open {n.title}">
                {#if n.title && n.title !== "Untitled"}<strong>{n.title}</strong>{/if}
                {#if plainText(n)}<p>{plainText(n)}</p>{/if}
              </button>
              {#if items(n).length}
                <ul class="items">
                  {#each items(n).slice(0, 8) as it, i (i)}
                    <li class:done={it.done}>
                      <input type="checkbox" checked={it.done} disabled={!writable} onchange={() => tick(n, i)} aria-label={it.text} />
                      <span>{it.text}</span>
                    </li>
                  {/each}
                </ul>
              {/if}
              <footer>
                {#if n.checklist}<small>{n.checklist.done}/{n.checklist.total}</small>{/if}
                {#if n.attachments.length}<small><Icon name="clip" size={13} /> {n.attachments.length}</small>{/if}
                {#each n.labels ?? [] as l (l)}<small class="lab">{l}</small>{/each}
                {#if n.pinned}<span class="pin" title="Pinned"><Icon name="pin" size={14} /></span>{/if}
              </footer>
            </article>
          {/each}
        </div>
      {/if}
    {/each}
  {/if}

  {#if undo}
    <div class="card toast" role="status">
      <span><strong>{undo.title}</strong> is in the bin.</span>
      <button class="btn quiet small" onclick={takeBack}><Icon name="undo" size={16} /> Undo</button>
    </div>
  {/if}
</div>

{#if open}
  {@const n = open}
  <Dialog bind:open={() => true, (v) => !v && close()} title={n.folder ? n.folder : "Note"} width={640}>
    <div class="editor" data-color={n.color ?? ""}>
      <input class="titlebox" bind:value={title} oninput={typed} placeholder="Title" aria-label="Title" disabled={!writable} />
      <textarea bind:value={body} oninput={typed} placeholder="Note (Markdown; “- [ ] ” for a checklist item)" aria-label="Note" rows="12" disabled={!writable}></textarea>
      {#if n.attachments.length}
        <div class="atts">
          {#each n.attachments as a (a)}
            {#if isImage(a)}
              <a href={attachmentUrl(n, a)} target="_blank" rel="noopener"><img src={attachmentUrl(n, a)} alt={a} loading="lazy" /></a>
            {:else}
              <a class="file" href={attachmentUrl(n, a, true)} download><Icon name="clip" size={14} /> {a}</a>
            {/if}
          {/each}
        </div>
      {/if}
      {#if editors.length}
        <p class="also"><span class="live"></span>{editors.join(", ")} {editors.length === 1 ? "has" : "have"} this note open too: changes are merged as you both type.</p>
      {/if}
      {#if mergedBoth}
        <p class="also warn">You and someone else changed the same lines at once: both versions are kept, one after the other. <button class="link" onclick={() => (mergedBoth = false)}>OK</button></p>
      {/if}
      {#if conflict}
        <p class="error-box">This note was changed elsewhere meanwhile; what you typed isn't saved. <button class="btn quiet small" onclick={reopen}>Open it again</button></p>
      {:else if saveError}
        <p class="error-box">{saveError}</p>
      {/if}
      {#if writable}
        <div class="tools">
          <button class="icon-btn" class:on={n.pinned} aria-pressed={!!n.pinned} title={n.pinned ? "Unpin" : "Pin"} aria-label="Pin" onclick={() => save({ pinned: !n.pinned })}><Icon name="pin" size={18} /></button>
          <div class="colors" role="group" aria-label="Colour">
            <button class="swatch" class:on={!n.color} aria-label="No colour" onclick={() => save({ color: null })}></button>
            {#each COLORS as c (c)}<button class="swatch" data-color={c} class:on={n.color === c} aria-label={c} title={c} onclick={() => save({ color: c })}></button>{/each}
          </div>
          <label class="icon-btn" title="Attach a file" aria-label="Attach a file"><input class="sr-only" type="file" multiple onchange={(e) => { attach((e.currentTarget as HTMLInputElement).files); (e.currentTarget as HTMLInputElement).value = ""; }} /><Icon name="clip" size={18} /></label>
          <button class="icon-btn" title={n.archived ? "Out of the archive" : "Archive"} aria-label="Archive" onclick={() => save({ archived: !n.archived })}><Icon name="inbox" size={18} /></button>
          <select class="select small" value={n.folder} onchange={(e) => moveTo((e.currentTarget as HTMLSelectElement).value)} aria-label="Notebook">
            <option value="">No notebook</option>
            {#each folders as f (f)}<option value={f}>{f}</option>{/each}
          </select>
          <span class="grow"></span>
          <button class="icon-btn" title="Delete (to the bin)" aria-label="Delete" onclick={() => remove(n)}><Icon name="trash" size={18} /></button>
        </div>
        <div class="labels">
          {#each n.labels ?? [] as l (l)}
            <button class="chip small" onclick={() => save({ labels: (n.labels ?? []).filter((x) => x !== l) })} title="Take off">{l} <Icon name="close" size={12} /></button>
          {/each}
          <form onsubmit={(e) => { e.preventDefault(); if (labelDraft.trim()) { save({ labels: [...(n.labels ?? []), labelDraft.trim()] }); labelDraft = ""; } }}>
            <input class="input small" bind:value={labelDraft} placeholder="Add a label" aria-label="Add a label" list="note-labels" />
            <datalist id="note-labels">{#each labels as l (l.name)}<option value={l.name}></option>{/each}</datalist>
          </form>
        </div>
      {/if}
      <small class="muted">Changed {when(n.updated)}{saving ? " · saving…" : ""}</small>
    </div>
    {#snippet actions()}
      <button class="btn" onclick={close}>Done</button>
    {/snippet}
  </Dialog>
{/if}

<Dialog bind:open={makingFolder} title="New notebook" width={400}>
  <form id="nb" onsubmit={(e) => { e.preventDefault(); makeFolder(); }}>
    <input class="input" bind:value={folderName} placeholder="Name" aria-label="Notebook name" />
  </form>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (makingFolder = false)}>Cancel</button>
    <button class="btn" type="submit" form="nb" disabled={!folderName.trim()}>Make it</button>
  {/snippet}
</Dialog>

<style>
  .page {
    padding: 28px clamp(16px, 3vw, 36px) 80px;
  }
  .head {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: 16px;
    flex-wrap: wrap;
    margin-bottom: 14px;
  }
  .controls {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
  }
  /* Its library's name wide, not the whole line (which put the title below the controls). */
  .controls .select {
    width: auto;
  }
  .search {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 10px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--surface);
    color: var(--muted);
  }
  .search .input {
    border: 0;
    background: none;
    box-shadow: none;
    padding: 8px 0;
    width: 180px;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 18px;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 11px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface);
    color: var(--ink);
    font: 500 13px inherit;
    cursor: pointer;
  }
  .chip:hover {
    background: var(--hover);
  }
  .chip.quiet {
    border-style: dashed;
    color: var(--muted);
  }
  .chip.small {
    padding: 2px 8px;
    font-size: 12px;
  }
  .chip.on {
    background: var(--ink);
    border-color: var(--ink);
    color: var(--surface);
  }
  .chip span {
    opacity: 0.6;
  }
  .group {
    font: 600 12px var(--sans, inherit);
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--muted);
    margin: 10px 0 8px;
  }
  .cards {
    columns: 240px;
    column-gap: 12px;
    margin-bottom: 18px;
  }
  .note {
    break-inside: avoid;
    margin: 0 0 12px;
    padding: 0;
    border-radius: 14px;
    border: 1px solid var(--line);
    background: var(--surface);
    overflow: hidden;
  }
  .note .open {
    display: block;
    width: 100%;
    text-align: left;
    padding: 12px 14px 6px;
    border: 0;
    background: none;
    color: var(--ink);
    font: inherit;
    cursor: pointer;
  }
  .note strong {
    display: block;
    margin-bottom: 4px;
  }
  .note p {
    margin: 0;
    white-space: pre-line;
    overflow-wrap: anywhere;
    color: var(--ink-2, var(--ink));
    font-size: 14px;
    max-height: 14em;
    overflow: hidden;
  }
  .items {
    list-style: none;
    margin: 0;
    padding: 0 14px 4px;
    font-size: 14px;
  }
  .items li {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    padding: 2px 0;
  }
  .items li.done span {
    text-decoration: line-through;
    color: var(--muted);
  }
  .items input {
    margin-top: 3px;
    accent-color: var(--accent);
  }
  .note footer {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
    padding: 4px 14px 10px;
    color: var(--muted);
  }
  .note footer small {
    display: inline-flex;
    gap: 3px;
    align-items: center;
  }
  .lab {
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--hover);
  }
  .pin {
    margin-left: auto;
    color: var(--accent);
  }
  [data-color="red"] { background: color-mix(in srgb, #e57373 22%, var(--surface)); }
  [data-color="orange"] { background: color-mix(in srgb, #f6a04d 24%, var(--surface)); }
  [data-color="yellow"] { background: color-mix(in srgb, #f5d64e 28%, var(--surface)); }
  [data-color="green"] { background: color-mix(in srgb, #9ccc65 26%, var(--surface)); }
  [data-color="teal"] { background: color-mix(in srgb, #4db6ac 24%, var(--surface)); }
  [data-color="blue"] { background: color-mix(in srgb, #64b5f6 24%, var(--surface)); }
  [data-color="purple"] { background: color-mix(in srgb, #9575cd 24%, var(--surface)); }
  [data-color="pink"] { background: color-mix(in srgb, #f06292 22%, var(--surface)); }
  [data-color="brown"] { background: color-mix(in srgb, #a1887f 26%, var(--surface)); }
  [data-color="gray"] { background: color-mix(in srgb, #9e9e9e 24%, var(--surface)); }
  .editor {
    display: grid;
    gap: 10px;
    margin: -6px -8px 0;
    padding: 10px 12px;
    border-radius: 12px;
  }
  .titlebox {
    border: 0;
    background: none;
    font: 500 22px var(--display);
    color: var(--ink);
    padding: 4px 2px;
    outline: none;
  }
  textarea {
    border: 0;
    background: none;
    resize: vertical;
    font: 15px/1.55 inherit;
    color: var(--ink);
    min-height: 220px;
    outline: none;
    padding: 2px;
  }
  .atts {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .atts img {
    height: 88px;
    border-radius: 8px;
    display: block;
  }
  .atts .file {
    display: inline-flex;
    gap: 4px;
    align-items: center;
    padding: 4px 10px;
    border-radius: 999px;
    background: var(--hover);
    color: var(--ink);
    font-size: 13px;
  }
  .tools {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .tools .on {
    color: var(--accent);
  }
  .grow {
    flex: 1;
  }
  .colors {
    display: flex;
    gap: 4px;
  }
  .swatch {
    width: 20px;
    height: 20px;
    border-radius: 999px;
    border: 1px solid var(--line);
    cursor: pointer;
    padding: 0;
  }
  .swatch:not([data-color]) {
    background: var(--surface);
  }
  .swatch.on {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  .labels {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }
  .select.small {
    width: auto;
    padding: 4px 28px 4px 8px;
    font-size: 13px;
  }
  .input.small {
    padding: 4px 8px;
    font-size: 13px;
    width: 140px;
  }
  .toast {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    display: flex;
    gap: 12px;
    align-items: center;
    padding: 10px 14px;
    z-index: 20;
  }
  @media (max-width: 820px) {
    .toast {
      bottom: calc(76px + env(safe-area-inset-bottom));
    }
    .search .input {
      width: 120px;
    }
  }
  .also {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    font-size: 13px;
    color: var(--muted);
  }
  .also.warn {
    color: var(--warn);
  }
  .live {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--good);
    flex: none;
  }
  .link {
    border: 0;
    background: none;
    color: var(--accent);
    cursor: pointer;
    padding: 0;
    font: inherit;
  }
</style>
