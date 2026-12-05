<script lang="ts">
// A share link, opened by anyone who has it (no account): a file, a folder to walk through, or
// an album's photos, to look at and download; if the link allows it, to add to, change and write
// documents in. Asks for the password first if it has one. See spec/sharing.md.
import { DocumentView, isDocumentName } from "@allod/documents-web";
import {
  ApiError,
  api,
  bytes,
  Dialog,
  del,
  download,
  formatWhen,
  get,
  Icon,
  post,
  qs,
} from "@allod/web-ui";

const token = location.pathname.split("/")[2] ?? "";
const base = `/api/public/${encodeURIComponent(token)}`;

interface Entry {
  name: string;
  dir: boolean;
  size: number;
  modified: string;
}
interface Photo {
  path: string;
  kind: "photo" | "video";
  width: number | null;
  height: number | null;
}
interface Page {
  title: string;
  by: string;
  password?: true;
  kind?: "file" | "folder" | "album";
  writable?: boolean;
  expiresAt?: string | null;
  path?: string;
  file?: { name: string; size: number; modified: string };
  entries?: Entry[];
  items?: Photo[];
}

let page: Page | undefined = $state();
let error = $state("");
let path = $state(new URLSearchParams(location.search).get("path") ?? "");
let password = $state("");
let wrong = $state("");
let viewing: Photo | undefined = $state();

async function load() {
  try {
    page = await get<Page>(`${base}${qs({ path: path || undefined })}`);
    error = "";
    document.title = `${page.title} · shared with Allod`;
  } catch (e) {
    error =
      e instanceof ApiError && e.status === 404
        ? "This link doesn't open anything: it ended, or was taken back."
        : (e as Error).message;
  }
}

$effect(() => {
  void path;
  load();
});

async function unlock(e: SubmitEvent) {
  e.preventDefault();
  wrong = "";
  try {
    await post(`${base}/unlock`, { password });
    password = "";
    await load();
  } catch (err) {
    wrong =
      err instanceof ApiError && err.status === 403
        ? "That isn't the password."
        : (err as Error).message;
  }
}

/** The document shown, by its name in the folder: in the address too (`?open=`), so a copied
 *  link shows it, and Back closes it. */
let shown = $state(new URLSearchParams(location.search).get("open") ?? "");

function go(to: string, open = "") {
  path = to;
  shown = open;
  history.pushState(
    null,
    "",
    `${location.pathname}${qs({ path: to || undefined, open: open || undefined })}`,
  );
}
addEventListener("popstate", () => {
  const params = new URLSearchParams(location.search);
  const was = shown;
  path = params.get("path") ?? "";
  shown = params.get("open") ?? "";
  // A document closed by Back may have changed what is listed.
  if (was && !shown) load();
});

const fileUrl = (p: string, dl = false) =>
  `${base}/file${qs({ path: p || undefined, download: dl ? 1 : undefined })}`;
const thumbUrl = (p: string, size: "s" | "l" = "s") => `${base}/thumb${qs({ path: p, size })}`;
const isImage = (name: string) =>
  /\.(jpe?g|png|gif|webp|heic|heif|avif|tiff?|dng|cr2|nef|arw)$/i.test(name);
const isVideo = (name: string) => /\.(mp4|mov|m4v|webm)$/i.test(name);

/** A document open as pages: its path in what is shared ("" for a shared file). */
const reading: { path: string; name: string } | undefined = $derived(
  !shown || !page
    ? undefined
    : page.kind === "file"
      ? page.file && { path: "", name: page.file.name }
      : { path: path ? `${path}/${shown}` : shown, name: shown },
);
const docPage = (p: string) => (_key?: string, edit?: boolean) =>
  `${base}/doc${qs({ path: p || undefined, edit: edit ? 1 : undefined })}`;
/** A pdf's marks, written into it (through a link to change). */
const saveMarks = (p: string) => async (change: { annotations?: string }) => {
  await post(`${base}/doc/save`, { path: p, annotations: change.annotations });
};

let busy = $state("");
let problem = $state("");
/** A folder being made, or an entry being renamed (its name). */
let naming: { old?: string } | undefined = $state();
let newName = $state("");

async function change(doing: string, work: () => Promise<unknown>) {
  busy = doing;
  problem = "";
  try {
    await work();
  } catch (e) {
    problem = (e as Error).message;
  } finally {
    busy = "";
    await load();
  }
}
const add = (files: File[]) =>
  change("Adding…", async () => {
    for (const f of files) {
      busy = `Adding ${f.name}…`;
      await api("PUT", `${base}/file${qs({ path: inFolder(f.name) })}`, undefined, {
        body: f,
        headers: { "content-type": "application/octet-stream" },
      });
    }
  });
async function saveName() {
  const n = naming;
  naming = undefined;
  await change("Saving…", () =>
    n?.old
      ? post(`${base}/rename`, { path: inFolder(n.old), name: newName.trim() })
      : post(`${base}/folder`, { path, name: newName.trim() }),
  );
}
const remove = (name: string) =>
  change("Deleting…", () => del(`${base}/item${qs({ path: inFolder(name) })}`));

const crumbs = $derived(path ? path.split("/") : []);
const inFolder = (name: string) => (path ? `${path}/${name}` : name);
</script>

<div class="share">
  <header>
    <a class="brand" href="/" aria-label="Allod"><img src="/brand/allod.svg" alt="" width="28" height="28" /> allod</a>
  </header>
  <main>
    {#if error}
      <div class="center"><Icon name="link" size={36} /><p>{error}</p></div>
    {:else if !page}
      <div class="center muted">Opening…</div>
    {:else if page.password}
      <form class="ask" onsubmit={unlock}>
        <h1>{page.title}</h1>
        <p class="muted">{page.by} shared this with a password.</p>
        <!-- svelte-ignore a11y_autofocus -->
        <input class="input" type="password" bind:value={password} placeholder="Password" aria-label="Password" autofocus required />
        {#if wrong}<p class="error-box">{wrong}</p>{/if}
        <button class="btn">Open</button>
      </form>
    {:else}
      <div class="top">
        <div>
          <h1>{page.title}</h1>
          <p class="muted">
            Shared by {page.by}{page.expiresAt ? ` · until ${formatWhen(page.expiresAt)}` : ""}
          </p>
        </div>
        {#if page.kind === "file" && page.file}
          <button class="btn" onclick={() => download(fileUrl("", true), page?.file?.name)}><Icon name="download" size={18} /> Download</button>
        {:else}
          <button class="btn" onclick={() => download(`${base}/zip`)}><Icon name="download" size={18} /> Download all</button>
        {/if}
      </div>

      {#if page.kind === "file" && page.file}
        {@const f = page.file}
        <div class="one">
          {#if isImage(f.name)}<img src={thumbUrl("", "l")} alt={f.name} />
          {:else if isVideo(f.name)}<!-- svelte-ignore a11y_media_has_caption --><video src={fileUrl("")} controls preload="metadata"></video>
          {:else}<Icon name="file" size={48} />{/if}
          {#if isDocumentName(f.name)}<button class="btn" onclick={() => go(path, f.name)}>{page.writable ? "Open and edit" : "Open"}</button>{/if}
          <p><strong>{f.name}</strong><br /><span class="muted">{bytes(f.size)} · {formatWhen(f.modified)}</span></p>
        </div>
      {:else if page.kind === "folder" && page.entries}
        {#if crumbs.length}
          <nav class="crumbs">
            <button class="link" onclick={() => go("")}>{page.title}</button>
            {#each crumbs as c, i (i)}
              <span>/</span>
              <button class="link" onclick={() => go(crumbs.slice(0, i + 1).join("/"))}>{c}</button>
            {/each}
          </nav>
        {/if}
        {#if page.writable}
          <div class="tools">
            <label class="btn small">
              <input class="sr-only" type="file" multiple disabled={!!busy} onchange={(e) => { const i = e.currentTarget; add([...(i.files ?? [])]); i.value = ""; }} />
              <Icon name="upload" size={16} /> Add files
            </label>
            <button class="btn ghost small" disabled={!!busy} onclick={() => { newName = ""; naming = {}; }}><Icon name="plus" size={16} /> Folder</button>
            {#if busy}<span class="muted" role="status">{busy}</span>{/if}
          </div>
        {/if}
        {#if problem}<p class="error-box">{problem}</p>{/if}
        {#if page.entries.length === 0}<p class="muted">Nothing here.</p>{/if}
        <ul class="list">
          {#each page.entries as e (e.name)}
            <li>
              {#if e.dir}
                <button class="row" onclick={() => go(inFolder(e.name))}><Icon name="folder" size={20} /><span>{e.name}</span></button>
              {:else if isDocumentName(e.name)}
                <button class="row" onclick={() => go(path, e.name)}><Icon name="file" size={20} /><span>{e.name}</span><small class="muted">{bytes(e.size)}</small></button>
                <a class="icon-btn" href={fileUrl(inFolder(e.name), true)} download aria-label="Download {e.name}"><Icon name="download" size={18} /></a>
              {:else}
                <a class="row" href={fileUrl(inFolder(e.name))} target="_blank" rel="noopener">
                  {#if isImage(e.name)}<img class="mini" src={thumbUrl(inFolder(e.name))} alt="" loading="lazy" />{:else}<Icon name="file" size={20} />{/if}
                  <span>{e.name}</span>
                  <small class="muted">{bytes(e.size)}</small>
                </a>
                <a class="icon-btn" href={fileUrl(inFolder(e.name), true)} download aria-label="Download {e.name}"><Icon name="download" size={18} /></a>
              {/if}
              {#if page.writable}
                <button class="icon-btn" disabled={!!busy} aria-label="Rename {e.name}" title="Rename" onclick={() => { newName = e.name; naming = { old: e.name }; }}><Icon name="edit" size={17} /></button>
                <button class="icon-btn" disabled={!!busy} aria-label="Delete {e.name}" title="Delete (its owner can restore it)" onclick={() => remove(e.name)}><Icon name="trash" size={17} /></button>
              {/if}
            </li>
          {/each}
        </ul>
      {:else if page.kind === "album" && page.items}
        <div class="grid">
          {#each page.items as p (p.path)}
            <button class="tile" onclick={() => (viewing = p)} aria-label="Show">
              <img src={thumbUrl(p.path)} alt="" loading="lazy" />
              {#if p.kind === "video"}<span class="play"><Icon name="play" size={16} /></span>{/if}
            </button>
          {/each}
        </div>
      {/if}
    {/if}
  </main>
</div>

{#if reading}
  {@const doc = reading}
  <DocumentView name={doc.name} page={docPage(doc.path)} download={fileUrl(doc.path, true)} edit={page?.writable === true} {...page?.writable && /\.pdf$/i.test(doc.name) ? { save: saveMarks(doc.path) } : {}} onClose={() => { go(path); load(); }} />
{/if}

<Dialog bind:open={() => !!naming, (v) => !v && (naming = undefined)} title={naming?.old ? "Rename" : "New folder"} width={400}>
  <form id="name" onsubmit={(e) => { e.preventDefault(); saveName(); }}>
    <input class="input" bind:value={newName} aria-label="Name" />
  </form>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (naming = undefined)}>Cancel</button>
    <button class="btn" type="submit" form="name" disabled={!newName.trim()}>Save</button>
  {/snippet}
</Dialog>

{#if viewing}
  {@const v = viewing}
  <div class="viewer" role="dialog" aria-modal="true" tabindex="-1" onkeydown={(e) => e.key === "Escape" && (viewing = undefined)}>
    <button class="icon-btn close" onclick={() => (viewing = undefined)} aria-label="Close"><Icon name="close" /></button>
    {#if v.kind === "video"}<!-- svelte-ignore a11y_media_has_caption --><video src={fileUrl(v.path)} controls autoplay></video>
    {:else}<img src={thumbUrl(v.path, "l")} alt="" />{/if}
    <a class="btn" href={fileUrl(v.path, true)} download><Icon name="download" size={16} /> Download</a>
  </div>
{/if}

<style>
  .share {
    min-height: 100dvh;
    background: var(--paper);
    color: var(--ink);
  }
  header {
    padding: 16px clamp(16px, 4vw, 40px);
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font: 600 20px var(--display);
    color: var(--ink);
    text-decoration: none;
  }
  main {
    max-width: 1100px;
    margin: 0 auto;
    padding: 8px clamp(16px, 4vw, 40px) 60px;
  }
  h1 {
    font: 500 30px var(--display);
    margin: 0;
  }
  .muted {
    color: var(--muted);
  }
  .center {
    display: grid;
    place-items: center;
    gap: 12px;
    padding: 80px 0;
    text-align: center;
    color: var(--muted);
  }
  .ask {
    display: grid;
    gap: 12px;
    max-width: 360px;
    margin: 60px auto;
  }
  .top {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: 16px;
    flex-wrap: wrap;
    margin-bottom: 18px;
  }
  .top p {
    margin: 4px 0 0;
  }
  .one {
    display: grid;
    justify-items: center;
    gap: 12px;
    text-align: center;
  }
  .one img,
  .one video {
    max-width: 100%;
    max-height: 70vh;
    border-radius: 12px;
  }
  .crumbs {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    margin-bottom: 10px;
    color: var(--muted);
  }
  .link {
    border: 0;
    background: none;
    color: var(--accent);
    padding: 0;
    cursor: pointer;
    font: inherit;
  }
  .tools {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--line);
  }
  .list li {
    display: flex;
    align-items: center;
    border-bottom: 1px solid var(--line);
  }
  .row {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 6px;
    border: 0;
    background: none;
    color: var(--ink);
    text-decoration: none;
    font: inherit;
    text-align: left;
    cursor: pointer;
    min-width: 0;
  }
  .row span {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mini {
    width: 32px;
    height: 32px;
    object-fit: cover;
    border-radius: 6px;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 4px;
  }
  .tile {
    position: relative;
    aspect-ratio: 1;
    padding: 0;
    border: 0;
    background: var(--hover);
    cursor: pointer;
    overflow: hidden;
    border-radius: 4px;
  }
  .tile img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .play {
    position: absolute;
    right: 6px;
    bottom: 6px;
    color: #fff;
    filter: drop-shadow(0 1px 2px #0008);
  }
  .viewer {
    position: fixed;
    inset: 0;
    background: #000e;
    display: grid;
    place-items: center;
    gap: 12px;
    padding: 40px 16px;
    z-index: 10;
  }
  .viewer img,
  .viewer video {
    max-width: 100%;
    max-height: 80vh;
  }
  .viewer .close {
    position: absolute;
    top: 12px;
    right: 12px;
    color: #fff;
  }
</style>
