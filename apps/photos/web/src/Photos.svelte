<script lang="ts">
import { decryptBytes } from "@allod/seal";
import {
  count,
  Dialog,
  decryptsOnServer,
  del,
  downloadZip,
  Empty,
  get,
  Icon,
  type IconName,
  type Library,
  plural,
  post,
  put,
  requireUnlock,
  ShareLink,
  Sharing,
  saveBlob,
  seal,
  sealIdentity,
  uniqueZipNames,
  type ZipFile,
  zipBlob,
} from "@allod/web-ui";
import { untrack } from "svelte";
import { addEncrypted } from "./add-encrypted.ts";
import {
  deleteEncrypted,
  encrypted,
  encryptedAlbumName,
  encryptedHashes,
  encryptedPhoto,
  forgetEncrypted,
  isEncryptedPath,
  loadEncrypted,
  moveIntoAlbum,
  sealAlbumName,
  unlooked,
} from "./encrypted.svelte.ts";
import Gallery from "./Gallery.svelte";
import type { Look } from "./layout.ts";
import Review from "./Review.svelte";
import { fileUrl, type Summary, TAG_NAMES, tagName, thumbUrl } from "./types.ts";

type View = "timeline" | "albums" | "undated" | "received" | "album" | "tag" | "review" | "search";

let {
  libraries,
  library,
  view = "timeline",
  album,
  tag,
  q = "",
  navigate,
}: {
  libraries: Library[];
  library: Library;
  view?: View;
  album?: string;
  tag?: string;
  /** The search phrase, for the search view. */
  q?: string;
  navigate: (path: string) => void;
} = $props();

let summary: Summary | undefined = $state();
let error = $state("");

async function refresh() {
  const id = library.id;
  try {
    const next = await get<Summary>(`/api/photos/${id}/summary`);
    // A quick switch to another library: the older answer must not win.
    if (id !== library.id) return;
    summary = next;
    error = "";
  } catch (e) {
    if (id === library.id) error = (e as Error).message;
  }
}

$effect(() => {
  void library.id;
  summary = undefined;
  untrack(refresh);
});

const base = $derived(`/photos/${library.id}`);
const total = $derived(
  summary
    ? (summary.areas.library ?? 0) + (summary.areas.undated ?? 0) + (summary.areas.received ?? 0)
    : 0,
);
const canWrite = $derived(library.role !== "read");

// Fixing dates: undated photos chosen, then given the date the user knows.
let choosing = $state(false);
let chosen: string[] = $state([]);
let shown: string[] = $state([]);
let dating = $state(false);
let day = $state("");
let at = $state("");
let dateError = $state("");
let galleryKey = $state(0);
$effect(() => {
  void view;
  void library.id;
  choosing = false;
  chosen = [];
});
async function setDate() {
  dateError = "";
  try {
    await post(`/api/photos/${library.id}/date`, {
      // Encrypted photos keep their dates in their encrypted details: not changed here.
      paths: datable,
      local: at ? `${day}T${at}` : day,
    });
    dating = false;
    choosing = false;
    chosen = [];
    galleryKey++;
    await refresh();
  } catch (e) {
    dateError = (e as Error).message;
  }
}
// Tags for chosen photos: given, or taken away for good (a wrong automatic one).
let tagging = $state(false);
let tagChoice = $state("");
let tagError = $state("");
let tagBusy = $state(false);
/** Encrypted photos keep their tags in their encrypted details: not changed here. */
const plainChosen = $derived(chosen.filter((p) => !isEncryptedPath(p)));
/** Encrypted photos keep their dates in their encrypted details: not changed here. */
const datable = $derived(chosen.filter((p) => !isEncryptedPath(p)));
/** Plain photos turn (videos don't). */
const turnable = $derived(plainChosen);
let turning = $state(false);
async function rotateChosen() {
  turning = true;
  try {
    await post(`/api/photos/${library.id}/rotate`, { paths: turnable, by: 90 });
    galleryKey++;
    await refresh();
  } catch (e) {
    error = (e as Error).message;
  } finally {
    turning = false;
  }
}
/** A chat's pictures stay the chat's: they aren't encrypted here, and deleting only hides them. */
const isChats = (p: string) => p.startsWith("linked/");
const encryptable = $derived(plainChosen.filter((p) => !isChats(p)));
// ---------- albums, newest first, plain and encrypted together ----------

const MONTH = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });
const SHORT_MONTH = new Intl.DateTimeFormat(undefined, { month: "short" });
/** When an album's photos were taken: "October 2018", "May – Aug 2018", "2015 – 2026". */
function span(oldest: number | undefined, newest: number): string {
  if (!oldest) return "";
  const [a, b] = [new Date(oldest), new Date(newest)];
  if (a.getFullYear() !== b.getFullYear()) return `${a.getFullYear()} – ${b.getFullYear()}`;
  if (a.getMonth() === b.getMonth()) return MONTH.format(b);
  return `${SHORT_MONTH.format(a)} – ${SHORT_MONTH.format(b)} ${b.getFullYear()}`;
}
interface AlbumCard {
  path: string;
  title: string;
  fullTitle: string;
  cover?: string;
  coverRotation?: number;
  count: number;
  newest: number;
  when: string;
  sealed: boolean;
}
const albumList: AlbumCard[] = $derived(
  [
    ...(summary?.albums ?? []).map((a) => ({
      path: a.name,
      title: a.title ?? a.name.split("/").at(-1) ?? a.name,
      fullTitle: a.title ?? a.name,
      ...(a.cover ? { cover: a.cover } : {}),
      ...(a.coverRotation ? { coverRotation: a.coverRotation } : {}),
      count: a.count,
      newest: a.newest,
      when: span(a.oldest, a.newest),
      sealed: false,
    })),
    ...encrypted.albums.map((a) => ({
      path: `#${a.id}`,
      title: a.name,
      fullTitle: a.name,
      ...(a.cover ? { cover: a.cover } : {}),
      count: a.count,
      newest: a.newest,
      when: span(a.oldest, a.newest),
      sealed: true,
    })),
  ].sort((x, y) => y.newest - x.newest || x.title.localeCompare(y.title)),
);

/** A tag's photos into the timeline, or out of it (chats' pictures start out of it). */
async function toggleHidden(name: string) {
  if (!summary) return;
  const now = summary.hiddenTags;
  try {
    await put(`/api/photos/${library.id}/timeline`, {
      hideTags: now.includes(name) ? now.filter((t) => t !== name) : [...now, name],
    });
    await refresh();
  } catch (e) {
    error = (e as Error).message;
  }
}

/** Choosing: asked for, or a photo chosen from its circle. */
const selectingNow = $derived(choosing || chosen.length > 0);

let confirmDeleteChosen = $state(false);
let deleteError = $state("");
let deletingChosen = $state(false);
/** Deletes the chosen photos for good (each with its pair: Live Photo video, RAW, edit). */
async function deleteChosen() {
  deleteError = "";
  deletingChosen = true;
  const gone: string[] = [];
  try {
    for (const path of chosen) {
      if (gone.includes(path)) continue;
      if (isEncryptedPath(path)) gone.push(...(await deleteEncrypted(library.id, path)));
      else
        gone.push(
          ...(
            await del<{ deleted: string[] }>(
              `/api/photos/${library.id}/item?path=${encodeURIComponent(path)}`,
            )
          ).deleted,
        );
    }
    confirmDeleteChosen = false;
    choosing = false;
    chosen = [];
  } catch (e) {
    deleteError = (e as Error).message;
    // Those gone already aren't chosen any more: trying again goes on with the rest.
    chosen = chosen.filter((p) => !gone.includes(p));
  } finally {
    deletingChosen = false;
    if (gone.length) {
      galleryKey++;
      await refresh();
    }
  }
}

$effect(() => {
  if (!selectingNow) return;
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && !tagging && !dating && !confirmDeleteChosen) {
      choosing = false;
      chosen = [];
    }
  };
  window.addEventListener("keydown", onKey);
  return () => window.removeEventListener("keydown", onKey);
});

async function tagChosen(name: string, fits: boolean) {
  if (!name || !plainChosen.length) return;
  tagError = "";
  tagBusy = true;
  try {
    await post(`/api/photos/${library.id}/tags`, { paths: plainChosen, tag: name, fits });
    tagging = false;
    choosing = false;
    chosen = [];
    galleryKey++;
    await refresh();
  } catch (e) {
    tagError = (e as Error).message;
    error = tagError;
  } finally {
    tagBusy = false;
  }
}
let draftQ = $state("");
let coverage: { vectors: number; photos: number } | undefined = $state();
$effect(() => {
  // The box shows what is searched for, and empties when leaving the search.
  draftQ = view === "search" ? q : "";
});
const inPlace = $derived(summary?.inPlace);
const albumTitle = (name: string) =>
  encryptedAlbumName(name) ??
  summary?.albums.find((a) => a.name === name)?.title ??
  name.split("/").at(-1) ??
  name;

// ---------- encryption (see spec/encryption.md) ----------

// Encrypted photos are opened on this device while it is unlocked, and merged in.
$effect(() => {
  void library.id;
  const locked = seal.locked;
  untrack(() => {
    if (locked) forgetEncrypted();
    loadEncrypted(library.id);
  });
});

// While the server holds the key, it looks at encrypted photos not looked at yet (tags, search
// by text), once per library and page.
let askedToLook = 0;
$effect(() => {
  void encrypted.version;
  const id = library.id;
  if (!canWrite || askedToLook === id || !decryptsOnServer()) return;
  if (untrack(() => unlooked()) === 0) return;
  askedToLook = id;
  post(`/api/photos/${id}/encrypted-look`).catch(() => {});
});

interface Encryption {
  everything: boolean;
  recipients: string[];
  count: number;
  writable: boolean;
}
let encryptionOpen = $state(false);
let encryption: Encryption | undefined = $state();
let encrypting = $state("");
let encryptError = $state("");
let confirmAll = $state(false);
let sharing = $state(false);

async function openEncryption() {
  encryptionOpen = true;
  encryptError = "";
  confirmAll = false;
  try {
    encryption = await get<Encryption>(`/api/photos/${library.id}/encryption`);
  } catch (e) {
    encryptError = (e as Error).message;
  }
}

async function setEverything(on: boolean) {
  encryptError = "";
  try {
    await post(`/api/photos/${library.id}/encryption`, { everything: on });
    encryption = await get<Encryption>(`/api/photos/${library.id}/encryption`);
  } catch (e) {
    encryptError = (e as Error).message;
  }
}

/** Encrypts photos that are here plain, as a job on the server; waits for it. */
async function encryptOnServer(body: Record<string, unknown>, what: string): Promise<boolean> {
  encryptError = "";
  encrypting = what;
  try {
    const { job } = await post<{ job: { id: number } }>(`/api/photos/${library.id}/encrypt`, body);
    for (;;) {
      await new Promise((r) => setTimeout(r, 1200));
      const jobs = (
        await get<{ jobs: { id: number; status: string; error: string | null }[] }>("/api/jobs")
      ).jobs;
      const mine = jobs.find((j) => j.id === job.id);
      if (!mine || mine.status === "done") break;
      if (mine.status === "failed") throw new Error(mine.error ?? "it didn't work");
    }
    galleryKey++;
    await Promise.all([refresh(), loadEncrypted(library.id)]);
    return true;
  } catch (e) {
    encryptError = (e as Error).message;
    error = encryptError;
    return false;
  } finally {
    encrypting = "";
  }
}

/** Photos added encrypted on this device: nothing of them reaches the server plain. */
let added = $state("");
async function addHere(files: File[]) {
  if (!files.length || !(await requireUnlock())) return;
  encryptError = "";
  added = "";
  await loadEncrypted(library.id);
  encrypting = `Encrypting ${plural(files.length, "photo")} here…`;
  try {
    const r = await addEncrypted(library.id, files, encryptedHashes(), (done, name) => {
      encrypting = name ? `Encrypting ${done + 1} of ${files.length}: ${name}` : "";
    });
    added = `${plural(r.added, "photo")} added, encrypted${r.copies ? `; ${plural(r.copies, "copy", "copies")} of photos here left out` : ""}.`;
    if (r.failed.length) encryptError = r.failed.slice(0, 3).join("; ");
    await loadEncrypted(library.id);
    await refresh();
  } catch (e) {
    encryptError = (e as Error).message;
  } finally {
    encrypting = "";
  }
}

async function encryptChosen() {
  const paths = encryptable;
  if (!paths.length) return;
  if (await encryptOnServer({ paths }, `Encrypting ${plural(paths.length, "photo")}…`)) {
    choosing = false;
    chosen = [];
  }
}

async function encryptAll() {
  if (await encryptOnServer({ all: true }, "Encrypting every photo…")) encryptionOpen = false;
}

async function encryptAlbum() {
  if (!album || !(await requireUnlock())) return;
  try {
    const line = await sealAlbumName(library.id, albumTitle(album));
    const plain = (summary?.albums.find((a) => a.name === album)?.count ?? 0) > 0;
    if (
      plain &&
      !(await encryptOnServer({ album, albumLine: line }, `Encrypting ${albumTitle(album)}…`))
    )
      return;
    if (!plain) await post(`/api/photos/${library.id}/encrypted-albums`, { line });
    // Photos of it that were encrypted before join it here (only this device can change them).
    await moveIntoAlbum(library.id, album, `#${line.id}`);
    await loadEncrypted(library.id);
    navigate(`${base}/album/${encodeURIComponent(`#${line.id}`)}`);
  } catch (e) {
    error = (e as Error).message;
  }
}
let confirmAlbum = $state(false);

// ---------- downloading chosen photos as a zip ----------

let zipping = $state(false);
async function downloadChosen() {
  if (!chosen.length) return;
  zipping = true;
  error = "";
  const name =
    view === "album" && album ? albumTitle(album) : view === "tag" && tag ? tagName(tag) : "Photos";
  try {
    // The server makes it, unless encrypted photos are decrypted on this device.
    if (!chosen.some(isEncryptedPath) || decryptsOnServer()) {
      await downloadZip(`/api/photos/${library.id}/zip`, { paths: chosen, name });
      return;
    }
    const identity = await sealIdentity();
    if (!identity) throw new Error("Unlock to download encrypted photos.");
    const unique = uniqueZipNames();
    const out: ZipFile[] = [];
    for (const path of chosen) {
      if (isEncryptedPath(path)) {
        const p = encryptedPhoto(path);
        const res = await fetch(`/api/photos/${library.id}/encrypted/${path.slice(10)}/file`);
        if (!res.ok) throw new Error("An encrypted photo can't be read.");
        out.push({
          name: unique(p?.name ?? path.slice(10)),
          data: await decryptBytes(identity, new Uint8Array(await res.arrayBuffer())),
          ...(p?.record.taken ? { modified: new Date(p.record.taken) } : {}),
        });
      } else {
        const res = await fetch(fileUrl(library.id, path));
        out.push({
          name: unique(path.split("/").at(-1) ?? "photo"),
          data: new Uint8Array(await res.arrayBuffer()),
        });
      }
    }
    saveBlob(zipBlob(out), `${name}.zip`);
  } catch (e) {
    error = (e as Error).message;
  } finally {
    zipping = false;
  }
}

let scanning = $state(false);
async function scan() {
  scanning = true;
  error = "";
  try {
    await post(`/api/photos/${library.id}/scan`);
    // The scan runs on the server; look again for a while.
    for (let i = 0; i < 40 && scanning; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const jobs = (
        await get<{ jobs: { kind: string; status: string; libraryId: number }[] }>("/api/jobs")
      ).jobs;
      const mine = jobs.find((j) => j.kind === "scan-folder" && j.libraryId === library.id);
      if (!mine || mine.status === "done" || mine.status === "failed") break;
    }
    await refresh();
  } catch (e) {
    error = (e as Error).message;
  } finally {
    scanning = false;
  }
}

let renaming = $state(false);
let draftName = $state("");
// Another album: its own name, not the one being typed.
$effect(() => {
  void album;
  renaming = false;
});
async function rename() {
  if (!album) return;
  try {
    await put(`/api/photos/${library.id}/album-name`, { path: album, name: draftName });
    renaming = false;
    await refresh();
  } catch (e) {
    error = (e as Error).message;
  }
}

/** A link to the album shown, being made. */
let linkingAlbum = $state(false);

/**
 * How photos are laid out: rows that keep their shapes, squares by day, or squares in two sizes
 * without days (as on a phone). Remembered on this device; a phone starts with squares.
 */
const LOOKS: { id: Look; icon: IconName; label: string }[] = [
  { id: "rows", icon: "rows", label: "Photos in their shapes" },
  { id: "squares", icon: "grid", label: "Squares, by day" },
  { id: "mosaic", icon: "mosaic", label: "Squares in two sizes, without dates" },
];
const LOOK_KEY = "allod.photos.look";
function lookBefore(): Look {
  const kept = LOOKS.find((l) => l.id === localStorage.getItem(LOOK_KEY));
  if (kept) return kept.id;
  // Kept as squares or not before there were three.
  const squares = localStorage.getItem("allod.photos.squares");
  if (squares !== null) return squares === "1" ? "squares" : "rows";
  return matchMedia("(max-width: 600px)").matches ? "squares" : "rows";
}
let look: Look = $state(lookBefore());
function setLook(to: Look) {
  look = to;
  localStorage.setItem(LOOK_KEY, to);
}
</script>

<div class="page">
  <header class="head">
    <div class="titles">
      {#if view === "album" && album}
        <button class="btn quiet small back" onclick={() => navigate(`${base}/albums`)}>
          <Icon name="back" size={16} /> Albums
        </button>
        {#if renaming}
          <form class="rename" onsubmit={(e) => { e.preventDefault(); rename(); }}>
            <!-- svelte-ignore a11y_autofocus -->
            <input class="input" bind:value={draftName} aria-label="Album name" autofocus onkeydown={(e) => e.key === "Escape" && (renaming = false)} />
            <button class="btn small">Save</button>
            <button type="button" class="btn quiet small" onclick={() => (renaming = false)}>Cancel</button>
          </form>
          <p class="subtitle">Only the name in Allod changes; the folder keeps its own.</p>
        {:else}
          <h1 class="title">
            {albumTitle(album)}
            {#if album.startsWith("#")}<span class="locked" title="An encrypted album: its name and photos open only with your key"><Icon name="lock" size={18} /></span>
            {:else if canWrite}
              <button class="icon-btn" aria-label="Rename the album" title="Rename" onclick={() => { draftName = albumTitle(album); renaming = true; }}><Icon name="edit" size={18} /></button>
              <button class="icon-btn" aria-label="Share the album by link" title="Share by link (its photos that aren't encrypted)" onclick={() => (linkingAlbum = true)}><Icon name="link" size={18} /></button>
              {#if seal.setUp && !inPlace}<button class="icon-btn" aria-label="Encrypt the album" title="Encrypt the album" onclick={() => (confirmAlbum = true)}><Icon name="lock" size={18} /></button>{/if}
            {/if}
          </h1>
          {#if !album.startsWith("#") && (album.includes("/") || albumTitle(album) !== album.split("/").at(-1))}<p class="subtitle">{inPlace ? "Folder" : "In"} {album}</p>{/if}
        {/if}
      {:else if view === "search"}
        <button class="btn quiet small back" onclick={() => navigate(base)}>
          <Icon name="back" size={16} /> Timeline
        </button>
        <h1 class="title">“{q}”</h1>
        <p class="subtitle">
          {#if coverage && coverage.vectors < coverage.photos}
            Looked through {count(coverage.vectors)} of {plural(coverage.photos, "photo")}; the rest are still to be looked at.
          {:else}&nbsp;{/if}
        </p>
      {:else if view === "tag" && tag}
        <button class="btn quiet small back" onclick={() => navigate(base)}>
          <Icon name="back" size={16} /> Timeline
        </button>
        <h1 class="title">{tagName(tag)}</h1>
        <p class="subtitle">
          {plural(summary?.tags.find((t) => t.name === tag)?.count ?? 0, "photo")}{#if summary?.hiddenTags.includes(tag)}, not in the timeline{/if}
          {#if canWrite && summary}
            <button class="btn quiet small" onclick={() => toggleHidden(tag)}>{summary.hiddenTags.includes(tag) ? "Show in the timeline" : "Keep out of the timeline"}</button>
          {/if}
        </p>
      {:else}
        <h1 class="title">Photos</h1>
        <p class="subtitle">
          {#if summary}{plural(total, "photo and video", "photos and videos")}{:else}&nbsp;{/if}
          {#if encrypted.count}
            · <span class="locked"><Icon name="lock" size={13} /> {count(encrypted.count)} encrypted</span>
            {#if seal.locked}<button class="btn quiet small" onclick={() => requireUnlock()}>Unlock to see them</button>{/if}
          {/if}
          {#if inPlace}
            <span class="inplace" title="Nothing in it is renamed or moved; imports go to {inPlace.imports}/">
              · read in place from <code>{inPlace.folder}</code>
            </span>
            {#if canWrite}
              <button class="btn quiet small" disabled={scanning} onclick={scan}><Icon name="refresh" size={14} /> {scanning ? "Looking…" : "Look for new files"}</button>
            {/if}
          {/if}
        </p>
      {/if}
    </div>
    <div class="controls">
      <form class="search" role="search" onsubmit={(e) => { e.preventDefault(); if (draftQ.trim()) navigate(`${base}/search?q=${encodeURIComponent(draftQ.trim())}`); }}>
        <Icon name="search" size={16} />
        <input class="input" type="search" bind:value={draftQ} placeholder="Search photos" title="What is in them: a dog on the beach, a red car, a birthday cake" aria-label="Search photos" />
      </form>
      {#if view !== "albums" && view !== "review"}
        <div class="tabs looks" role="tablist" aria-label="Layout">
          {#each LOOKS as l (l.id)}
            <button role="tab" aria-selected={look === l.id} aria-label={l.label} title={l.label} onclick={() => setLook(l.id)}><Icon name={l.icon} size={16} /></button>
          {/each}
        </div>
      {/if}
      {#if !selectingNow && view !== "albums" && view !== "review" && view !== "undated"}
        <button class="icon-btn" onclick={() => (choosing = true)} aria-label="Choose photos" title="Choose photos (to download, tag, encrypt…)"><Icon name="check" size={18} /></button>
      {/if}
      {#if canWrite}
        <button class="icon-btn" onclick={openEncryption} aria-label="Encryption" title="Encryption"><Icon name={encrypted.count ? "lock" : "unlock"} size={18} /></button>
      {/if}
      {#if libraries.length > 1}
        <select class="select lib" value={library.id} onchange={(e) => navigate(`/photos/${(e.currentTarget as HTMLSelectElement).value}`)} aria-label="Library">
          {#each libraries as lib (lib.id)}<option value={lib.id}>{lib.name}{lib.ownerId === null ? " (shared)" : ""}</option>{/each}
        </select>
      {/if}
      {#if view !== "album" && view !== "tag" && view !== "search"}
        <div class="tabs" role="tablist">
          <button role="tab" aria-selected={view === "timeline"} onclick={() => navigate(base)}>Timeline</button>
          <button role="tab" aria-selected={view === "albums"} onclick={() => navigate(`${base}/albums`)}>
            Albums {#if summary?.albums.length}<span class="count">{count(summary.albums.length)}</span>{/if}
          </button>
          {#if summary?.areas.undated}
            <button role="tab" aria-selected={view === "undated"} onclick={() => navigate(`${base}/undated`)}>
              Undated <span class="count">{count(summary.areas.undated)}</span>
            </button>
          {/if}
          {#if summary?.questions || summary?.tagChecks}
            <button role="tab" aria-selected={view === "review"} onclick={() => navigate(`${base}/review`)}>
              Needs you
              {#if summary.questions}<span class="count attention">{count(summary.questions)}</span>{/if}
            </button>
          {/if}
          {#if summary?.areas.received}
            <button role="tab" aria-selected={view === "received"} onclick={() => navigate(`${base}/received`)}>
              Received <span class="count">{count(summary.areas.received)}</span>
            </button>
          {/if}
        </div>
      {/if}
    </div>
  </header>

  {#if error}<p class="error-box">{error}</p>{/if}

  {#if view === "timeline" && summary && summary.tags.length > 0}
    <nav class="tagbar" aria-label="Tags">
      {#each summary.tags as t (t.name)}
        {@const hidden = summary.hiddenTags.includes(t.name)}
        <button class="chip tagchip" class:hidden onclick={() => navigate(`${base}/tag/${encodeURIComponent(t.name)}`)} title={hidden ? "Not in the timeline" : undefined}>
          {tagName(t.name)} <span>{count(t.count)}</span>
        </button>
      {/each}
    </nav>
  {/if}

  {#if summary && total === 0 && inPlace}
    <Empty mark="/brand/apps/photos.svg" title="Reading your folder">
      Allod reads <code>{inPlace.folder}</code> as it is: nothing in it is renamed or moved. A big folder takes a
      while the first time; photos show up here once it is done.
      {#snippet actions()}
        {#if canWrite}<button class="btn" disabled={scanning} onclick={scan}><Icon name="refresh" size={18} /> {scanning ? "Looking…" : "Look again"}</button>{/if}
      {/snippet}
    </Empty>
  {:else if summary && total === 0 && encrypted.count === 0}
    <Empty mark="/brand/apps/photos.svg" title="Your photos will live here">
      Bring them in from a Google Photos Takeout, or upload a folder of exports. Every photo keeps its
      details, and nothing is changed but its name.
      {#snippet actions()}
        {#if canWrite}<button class="btn" onclick={() => navigate(`/import?app=photos&library=${library.id}`)}><Icon name="import" size={18} /> Import photos</button>{/if}
      {/snippet}
    </Empty>
  {:else if view === "review"}
    <Review library={library.id} {canWrite} undated={summary?.areas.undated ?? 0} onChange={refresh} {navigate} />
  {:else if view === "albums"}
    {#if summary && summary.albums.length === 0 && encrypted.albums.length === 0}
      <Empty title="No albums yet">
        {#if inPlace}Your folders become albums, except ones every camera makes (like DCIM or 2024-05).{:else}Albums from your imports show up here, as folders of links in <code>albums/</code>.{/if}
      </Empty>
    {/if}
    <div class="albums">
      {#each albumList as a (a.path)}
        <button class="album" onclick={() => navigate(`${base}/album/${encodeURIComponent(a.path)}`)}>
          <span class="cover">
            {#if a.cover}<img src={thumbUrl(library.id, a.cover, "s", a.coverRotation)} alt="" loading="lazy" />{/if}
          </span>
          <strong title={a.fullTitle}>{#if a.sealed}<span class="locked"><Icon name="lock" size={13} /></span> {/if}{a.title}</strong>
          <small>{plural(a.count, "item")}{#if a.when} · {a.when}{/if}</small>
        </button>
      {/each}
    </div>
  {:else if summary}
    {#if view === "undated"}
      <div class="note warn">
        <Icon name="undated" />
        <p>
          <strong>These have no trustworthy date.</strong> Their files carried none, and the only time known is when
          they were uploaded or copied. They wait here instead of piling up on one day in your timeline. If you know
          when they were taken, choose them and give them the date.
        </p>
      </div>

    {:else if view === "received"}
      <div class="note">
        <Icon name="inbox" />
        <p>
          <strong>Received, not taken.</strong> Images from chats, downloads and the like, kept out of your timeline.
          Your rules for this are in <code>allod.toml</code>.
        </p>
      </div>
    {/if}
    {#if canWrite && view === "undated" && !selectingNow}
      <div class="choose">
        <button class="btn small" onclick={() => (choosing = true)}><Icon name="check" size={16} /> Choose photos to date</button>
      </div>
    {/if}
    {#if selectingNow}
      <div class="choosebar" role="toolbar" aria-label="Chosen photos">
        <button class="icon-btn" onclick={() => { choosing = false; chosen = []; }} aria-label="Cancel" title="Cancel (Esc)"><Icon name="close" size={18} /></button>
        <strong>{chosen.length ? `${count(chosen.length)} chosen` : "Choose photos"}</strong>
        <button class="btn quiet small" onclick={() => (chosen = chosen.length === shown.length ? [] : [...shown])}>{chosen.length === shown.length && shown.length ? "None" : "All"}</button>
        <span class="grow"></span>
        {#if canWrite}
          <button class={view === "undated" ? "btn small" : "btn ghost small"} disabled={!datable.length} onclick={() => { dateError = ""; dating = true; }}><Icon name="undated" size={16} /> Set the date…</button>
          <button class="btn ghost small" disabled={!turnable.length || turning} onclick={rotateChosen} title="Turn right"><Icon name="rotate" size={16} /> Turn</button>
          {#if view === "tag" && tag}
            <button class="btn ghost small" disabled={!plainChosen.length || tagBusy} onclick={() => tagChosen(tag, false)} title="These aren't {tagName(tag)}: the tag goes, and isn't given again"><Icon name="close" size={16} /> Not {tagName(tag)}</button>
          {/if}
          <button class="btn ghost small" disabled={!plainChosen.length} onclick={() => { tagError = ""; tagChoice = ""; tagging = true; }}><Icon name="tag" size={16} /> Tag…</button>
        {/if}
        <button class="btn ghost small" disabled={chosen.length === 0 || zipping} onclick={downloadChosen}><Icon name="download" size={16} /> {zipping ? "Making the zip…" : "Download"}</button>
        {#if canWrite && seal.setUp && !inPlace}
          <button class="btn ghost small" disabled={!encryptable.length || !!encrypting} onclick={encryptChosen}><Icon name="lock" size={16} /> {encrypting || "Encrypt"}</button>
        {/if}
        {#if canWrite}
          <button class="btn ghost small" disabled={chosen.length === 0} onclick={() => { deleteError = ""; confirmDeleteChosen = true; }}><Icon name="trash" size={16} /> Delete</button>
        {/if}
      </div>
    {/if}
    {#key galleryKey}
    <Gallery
      library={library.id}
      selecting={choosing}
      choosable
      bind:selected={chosen}
      bind:loaded={shown}
      area={view === "album" || view === "tag" || view === "search" ? undefined : view === "timeline" ? "library" : view}
      album={view === "album" ? album : undefined}
      tag={view === "tag" ? tag : undefined}
      search={view === "search" ? q : undefined}
      onCoverage={(c) => (coverage = c)}
      months={view === "timeline" ? summary.months : []}
      {look}
      {canWrite}
      onChange={refresh}
    />
    {/key}
  {/if}
</div>

<Dialog bind:open={encryptionOpen} title="Encryption" width={520}>
  {#if !seal.setUp}
    <p>Encryption isn't set up for your account yet. Set it up under your name → <strong>Encryption</strong>: you get a passphrase and recovery words, made on your device. Then photos here can be kept so that only you can open them, not even the server's admin.</p>
  {:else if encryption}
    <p>
      {#if encryption.count}<strong>{plural(encryption.count, "photo")}</strong> {encryption.count === 1 ? "is" : "are"} encrypted here: only your key opens {encryption.count === 1 ? "it" : "them"}, on your device.{:else}Nothing is encrypted here yet.{/if}
      Encrypted photos show with a small lock, only while this device is unlocked.
    </p>
    <p class="muted">Automatic tags and search by text look at encrypted photos only while you decrypt on the server (choose it when unlocking): the server looks at each one once, in its memory, and keeps what it saw encrypted with the photo.</p>
    {#if library.ownerId === null || encryption.recipients.length > 1}
      <button class="btn quiet small" onclick={() => { encryptionOpen = false; sharing = true; }}><Icon name="users" size={15} /> Who can open them</button>
    {/if}
    <label class="check">
      <input type="checkbox" checked={encryption.everything} onchange={(e) => setEverything((e.currentTarget as HTMLInputElement).checked)} />
      <span><strong>Encrypt what comes in.</strong> Imports and phone backups into this library are encrypted as they arrive: the server sees each photo while it takes it in, and keeps only the encrypted copy and its encrypted thumbnails.</span>
    </label>
    <div class="here">
      <label class="btn ghost small">
        <input class="sr-only" type="file" multiple accept="image/*,video/*" disabled={!!encrypting} onchange={(e) => { const i = e.currentTarget as HTMLInputElement; const f = [...(i.files ?? [])]; i.value = ""; addHere(f); }} />
        <Icon name="upload" size={15} /> Add photos encrypted on this device…
      </label>
      <small class="muted">They never reach the server plain: their date, size and thumbnails are made here. A date is read from JPEGs; others wait in Undated until you give theirs.</small>
      {#if encrypting}<small>{encrypting}</small>{/if}
      {#if added}<small class="ok">{added}</small>{/if}
    </div>
    {#if total > 0}
      {#if confirmAll}
        <div class="confirm">
          <p>All {plural(total, "photo and video", "photos and videos")} here get encrypted, on the server (it has them plain already). The plain copies, their thumbnails and what search knew of them go. A disk can still hold their old blocks for a while, as can backups made before.</p>
          <p class="muted">Search by text and automatic tags don't look at encrypted photos.</p>
          <div class="row-actions">
            <button class="btn ghost small" onclick={() => (confirmAll = false)}>Not now</button>
            <button class="btn small" disabled={!!encrypting} onclick={encryptAll}><Icon name="lock" size={15} /> {encrypting || "Encrypt them all"}</button>
          </div>
        </div>
      {:else}
        <button class="btn ghost small" onclick={() => (confirmAll = true)}><Icon name="lock" size={15} /> Encrypt the {plural(total, "photo")} already here…</button>
      {/if}
    {/if}
  {:else if !encryptError}
    <div class="skeleton" style="height: 120px; border-radius: 12px"></div>
  {/if}
  {#if encryptError}<p class="error-box">{encryptError}</p>{/if}
  {#snippet actions()}
    <button class="btn" onclick={() => (encryptionOpen = false)}>Done</button>
  {/snippet}
</Dialog>

<Sharing library={library.id} bind:open={sharing} />

<Dialog bind:open={confirmAlbum} title="Encrypt this album?" width={460}>
  <p>{album ? albumTitle(album) : ""} and its photos get encrypted: its name too. Only your key opens them, on your device. A photo that is in other albums too leaves those.</p>
  <p class="muted">The plain copies go. A disk can still hold their old blocks for a while, as can backups made before.</p>
  {#if encryptError}<p class="error-box">{encryptError}</p>{/if}
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (confirmAlbum = false)}>Cancel</button>
    <button class="btn" disabled={!!encrypting} onclick={async () => { await encryptAlbum(); confirmAlbum = false; }}><Icon name="lock" size={16} /> {encrypting || "Encrypt"}</button>
  {/snippet}
</Dialog>

<Dialog bind:open={dating} title="When were they taken?" width={420}>
  <form id="date-form" class="dateform" onsubmit={(e) => { e.preventDefault(); setDate(); }}>
    <p class="muted">{datable.length === 1 ? "It gets" : `${plural(datable.length, "photo")} get`} this date{view === "undated" ? " and join your timeline" : ""}. The date is written into the photo's details, marked as yours.</p>
    <label class="field"><span>Day</span><input class="input" type="date" bind:value={day} required max={new Date().toISOString().slice(0, 10)} /></label>
    <label class="field"><span>Time (if you know it)</span><input class="input" type="time" bind:value={at} /></label>
    {#if dateError}<p class="error-box">{dateError}</p>{/if}
  </form>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (dating = false)}>Cancel</button>
    <button class="btn" type="submit" form="date-form" disabled={!day}>Set the date</button>
  {/snippet}
</Dialog>

<Dialog bind:open={confirmDeleteChosen} title="Delete {plural(chosen.length, 'photo')}?" width={440}>
  <p>{chosen.length === 1 ? "It goes" : "They go"} for good, with {chosen.length === 1 ? "its" : "their"} Live Photo videos, RAWs and edits, from every album. {inPlace && !inPlace.write ? "Files in your folder that Allod may not change are only hidden." : "An import doesn't bring them back."}{#if chosen.some(isChats)} Pictures from chats are only hidden here; the chat keeps them.{/if}</p>
  {#if deleteError}<p class="error-box">{deleteError}</p>{/if}
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (confirmDeleteChosen = false)}>Cancel</button>
    <button class="btn danger" disabled={deletingChosen} onclick={deleteChosen}><Icon name="trash" size={16} /> {deletingChosen ? "Deleting…" : "Delete"}</button>
  {/snippet}
</Dialog>

<Dialog bind:open={tagging} title="Tag {plural(plainChosen.length, 'photo')}" width={420}>
  <div class="dateform">
    <label class="field"><span>Tag</span>
      <select class="input" bind:value={tagChoice}>
        <option value="" disabled>Choose a tag</option>
        {#each Object.keys(TAG_NAMES) as t (t)}<option value={t}>{tagName(t)}</option>{/each}
      </select>
    </label>
    <p class="muted">A tag taken away stays away: automatic tagging doesn't give it to these photos again.</p>
    {#if tagError}<p class="error-box">{tagError}</p>{/if}
  </div>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (tagging = false)}>Cancel</button>
    <button class="btn ghost" disabled={!tagChoice || tagBusy} onclick={() => tagChosen(tagChoice, false)}>Take it away</button>
    <button class="btn" disabled={!tagChoice || tagBusy} onclick={() => tagChosen(tagChoice, true)}>Give it</button>
  {/snippet}
</Dialog>

{#if view === "album" && album && !album.startsWith("#")}
  <ShareLink library={library.id} album={album} title={albumTitle(album)} bind:open={linkingAlbum} />
{/if}

<style>
  .choose {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin: -4px 0 14px;
  }
  .choosebar {
    position: fixed;
    left: 50%;
    bottom: 20px;
    transform: translateX(-50%);
    z-index: 20;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    width: max-content;
    max-width: calc(100vw - 32px);
    padding: 8px 10px 8px 6px;
    border-radius: 18px;
    background: var(--surface);
    border: 1px solid var(--line);
    box-shadow: var(--shadow-lg);
  }
  .choosebar strong {
    white-space: nowrap;
  }
  .choosebar .grow {
    flex: 1;
    min-width: 8px;
  }
  .dateform {
    display: grid;
    gap: 12px;
  }
  .search {
    position: relative;
    display: flex;
    align-items: center;
    flex: 1 1 220px;
    max-width: 320px;
    min-width: 0;
  }
  .search :global(svg) {
    position: absolute;
    left: 12px;
    color: var(--muted);
    pointer-events: none;
  }
  .search .input {
    width: 100%;
    /* As tall as the tabs beside it. */
    height: 38px;
    padding-left: 36px;
  }
  .inplace code {
    font-size: 12px;
  }
  .subtitle .btn {
    margin-left: 6px;
    vertical-align: middle;
  }
  .rename {
    display: flex;
    gap: 8px;
    align-items: center;
    margin: 4px 0;
  }
  .rename .input {
    font: 500 22px var(--display);
    max-width: 360px;
    min-width: 0;
  }
  .tagbar {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    padding: 0 0 6px;
    scrollbar-width: none;
  }
  .tagchip {
    border: 0;
    cursor: pointer;
    height: 30px;
    padding: 0 12px;
    font-size: 13px;
  }
  .tagchip.hidden {
    background: transparent;
    border: 1px dashed var(--line-strong);
    color: var(--muted);
  }
  .tagchip:hover {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .tagchip span {
    color: var(--muted);
    font-weight: 500;
  }
  .count.attention {
    color: var(--accent);
    font-weight: 700;
  }
  .page {
    padding: 0 clamp(16px, 3vw, 36px) 40px;
  }
  /* The search, buttons and tabs sit on the title's line; what the subtitle says runs below. */
  .head {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas: "back back" "title controls" "sub sub";
    align-items: center;
    column-gap: 16px;
    padding: 28px 0 14px;
  }
  .titles {
    display: contents;
  }
  .back {
    grid-area: back;
    justify-self: start;
    margin: 0 0 8px -10px;
  }
  .head .title,
  .rename {
    grid-area: title;
  }
  .head .subtitle {
    grid-area: sub;
  }
  .controls {
    grid-area: controls;
  }
  @media (max-width: 1280px) {
    .head {
      grid-template-columns: minmax(0, 1fr);
      grid-template-areas: "back" "title" "sub" "controls";
    }
    .controls {
      margin-top: 12px;
    }
  }
  .controls {
    display: flex;
    min-width: 0;
    max-width: 100%;
    gap: 10px;
    align-items: center;
    flex-wrap: wrap;
  }
  .lib {
    width: auto;
    height: 38px;
  }
  .note {
    display: flex;
    gap: 14px;
    align-items: flex-start;
    padding: 14px 18px;
    margin: 6px 0 8px;
    border-radius: var(--radius);
    background: var(--surface);
    border: 1px solid var(--line);
    color: var(--ink-2);
  }
  .note.warn {
    background: color-mix(in srgb, var(--warn) 9%, var(--surface));
    border-color: color-mix(in srgb, var(--warn) 25%, transparent);
  }
  .note :global(svg) {
    flex: none;
    margin-top: 2px;
    color: var(--muted);
  }
  .note p {
    margin: 0;
  }
  .albums {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(190px, 100%), 1fr));
    gap: 22px 18px;
    padding-top: 10px;
  }
  .album {
    display: grid;
    /* A long name must not widen the card past its column (it would overlap the next). */
    grid-template-columns: minmax(0, 1fr);
    align-content: start;
    min-width: 0;
    gap: 4px;
    text-align: left;
    padding: 0;
    border: 0;
    background: none;
    cursor: pointer;
  }
  .cover {
    display: block;
    aspect-ratio: 1;
    border-radius: 14px;
    overflow: hidden;
    background: var(--surface-2);
    margin-bottom: 8px;
    box-shadow: var(--shadow);
    transition: transform 0.35s var(--ease), box-shadow 0.35s;
  }
  .cover img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .album:hover .cover {
    transform: translateY(-3px) rotate(-0.6deg);
    box-shadow: var(--shadow-lg);
  }
  .album strong {
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .album small {
    color: var(--muted);
  }
  .locked {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--accent);
    vertical-align: middle;
  }
  .check {
    display: flex;
    gap: 10px;
    align-items: flex-start;
    margin: 16px 0;
  }
  .check input {
    margin-top: 4px;
  }
  .confirm {
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 12px 14px;
    background: var(--surface);
  }
  .confirm p {
    margin: 0 0 8px;
  }
  .row-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
  .here {
    display: grid;
    gap: 6px;
    justify-items: start;
    margin: 0 0 16px;
  }
</style>
