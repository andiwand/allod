<script lang="ts">
// Full-screen viewer: one photo or video at a time, arrows and swipes to move, an info panel
// that shows what Allod knows about the file and where it came from.
import { Dialog, del, formatDateTime, get, Icon, post } from "@allod/web-ui";
import { onMount, untrack } from "svelte";
import {
  deleteEncrypted,
  encryptedAlbumName,
  encryptedPairOf,
  encryptedPhoto,
  isEncryptedPath,
} from "./encrypted.svelte.ts";
import {
  fileUrl,
  type GalleryItem,
  type PhotoRecord,
  TAG_NAMES,
  tagName,
  thumbUrl,
  viewUrl,
} from "./types.ts";

let {
  library,
  items,
  more = false,
  index = $bindable(),
  canWrite = false,
  onClose,
  onStacked = () => {},
  onTagged = () => {},
  onRotated = () => {},
  onDeleted,
  onNeedMore,
}: {
  library: number;
  items: GalleryItem[];
  /** More items can be loaded after the last. */
  more?: boolean;
  index: number;
  canWrite?: boolean;
  onClose: () => void;
  /** A stack changed (another version on top, one taken out): the gallery shows other files. */
  onStacked?: () => void;
  /** A tag was given or taken away: counts change. */
  onTagged?: () => void;
  /** A photo was turned: album covers change. */
  onRotated?: () => void;
  onDeleted: (paths: string[]) => void;
  onNeedMore: () => void;
} = $props();

let info = $state(
  typeof localStorage !== "undefined" && localStorage.getItem("allod.info") === "1",
);
interface Detail {
  record: PhotoRecord;
  pair: GalleryItem[];
  stack: GalleryItem[];
  /** Allod may delete the file; if not, deleting only hides it. */
  writable: boolean;
}
let detail: Detail | undefined = $state();
/** The version of a stack looked at, if not the one the gallery shows. */
let version: string | undefined = $state();
let showEdited = $state(false);
let playingLive = $state(false);
let confirmDelete = $state(false);
let deleting = $state(false);
let error = $state("");
let detailError = $state("");
let closeButton: HTMLButtonElement | undefined = $state();

const item = $derived(items[index] as GalleryItem);
const live = $derived(detail?.pair.find((p) => p.role === "live-video"));
const edited = $derived(detail?.pair.find((p) => p.role === "edited"));
const versions = $derived(detail?.stack ?? []);
const shown = $derived(
  versions.find((v) => v.path === version) ?? (showEdited && edited ? edited : item),
);
/** What a delete takes: the version of a stack looked at, else the item (with its pair). */
const target = $derived(versions.find((v) => v.path === version)?.path ?? item.path);
/** In a folder read in place, a file Allod may not change is only hidden, not deleted. */
const hiding = $derived(detail?.writable === false);

let tagError = $state("");

/** Tags are the user's to change on a plain photo (an encrypted one keeps its own). */
const tagsEditable = $derived(canWrite && !isEncryptedPath(item.path));

/** Turning is for plain photos; the file stays as it is, the turn is kept in its details. */
const rotatable = $derived(canWrite && shown.kind === "photo" && !isEncryptedPath(shown.path));
let rotating = $state(false);
async function rotate(by: 90 | -90) {
  if (rotating) return;
  const target = shown;
  rotating = true;
  try {
    const r = await post<{ rotation: Record<string, number> }>(`/api/photos/${library}/rotate`, {
      paths: [target.path],
      by,
    });
    // Its pair turns with it; the gallery's and the stack's copies of each learn it.
    for (const it of [...items, ...versions, ...(detail?.pair ?? [])]) {
      const turned = r.rotation[it.path];
      if (turned === undefined) continue;
      if (turned) it.rotation = turned;
      else delete it.rotation;
    }
    if (detail) {
      const mine = r.rotation[target.path];
      if (mine) detail.record.rotation = mine;
      else delete detail.record.rotation;
    }
    onRotated();
  } catch (e) {
    error = (e as Error).message;
  } finally {
    rotating = false;
  }
}

/** Gives the photo a tag or takes it away; one taken away isn't given again. */
async function setTag(tag: string, fits: boolean) {
  if (!detail || !tag) return;
  const record = detail.record;
  const current = item.path;
  tagError = "";
  try {
    await post(`/api/photos/${library}/tags`, { paths: [current], tag, fits });
    if (item.path !== current) return;
    const others = (record.tags ?? []).filter((t) => t !== tag);
    record.tags = fits ? [...others, tag] : others;
    onTagged();
  } catch (e) {
    tagError = (e as Error).message;
  }
}

// The details of the item shown; only when the item changes, not when more items load.
const path = $derived(item.path);
$effect(() => {
  const current = path;
  detail = undefined;
  detailError = "";
  tagError = "";
  showEdited = false;
  version = undefined;
  playingLive = false;
  if (isEncryptedPath(current)) {
    // Encrypted: what Allod knows about it was opened on this device.
    const p = encryptedPhoto(current);
    if (p)
      detail = {
        record: p.record as PhotoRecord,
        pair: encryptedPairOf(current),
        stack: [],
        writable: true,
      };
    else detailError = "Unlock to see this photo.";
    return;
  }
  get<Detail>(`/api/photos/${library}/item?path=${encodeURIComponent(current)}`)
    .then((d) => {
      if (untrack(() => path) === current) detail = d;
    })
    .catch((e) => {
      if (untrack(() => path) === current) detailError = (e as Error).message;
    });
});

$effect(() => {
  if (index > items.length - 10 && more) untrack(onNeedMore);
  // Warm the neighbours.
  for (const n of [index - 1, index + 1]) {
    const next = items[n];
    if (next && next.kind === "photo") new Image().src = viewUrl(library, next.path, next.rotation);
  }
});

onMount(() => {
  // Focus moves into the viewer and back to where it was when it closes.
  const before = document.activeElement as HTMLElement | null;
  closeButton?.focus();
  const overflow = document.body.style.overflow;
  document.body.style.overflow = "hidden";
  return () => {
    document.body.style.overflow = overflow;
    before?.focus?.();
  };
});

$effect(() => {
  try {
    localStorage.setItem("allod.info", info ? "1" : "0");
  } catch {}
});

const go = (step: number) => {
  const next = index + step;
  if (next >= 0 && next < items.length) index = next;
};

function key(e: KeyboardEvent) {
  if (confirmDelete || e.metaKey || e.ctrlKey || e.altKey) return;
  // Typing or choosing in a field (the tag menu) isn't a shortcut.
  if ((e.target as Element | null)?.closest?.("input, select, textarea")) return;
  if (e.key === "ArrowRight") go(1);
  else if (e.key === "ArrowLeft") go(-1);
  else if (e.key === "Escape") onClose();
  else if (e.key === "i") info = !info;
  else if (e.key.toLowerCase() === "r" && rotatable) rotate(e.shiftKey ? -90 : 90);
  else if ((e.key === "Delete" || e.key === "Backspace") && canWrite) {
    e.preventDefault();
    openDelete();
  }
}

function openDelete() {
  // Hide or delete is known once the details are there.
  if (!detail) return;
  error = "";
  confirmDelete = true;
}

// Swipes move to the neighbours; a drag on a video's controls doesn't.
let startX: number | null = null;
function pointerDown(e: PointerEvent) {
  startX = (e.target as Element).closest("video") ? null : e.clientX;
}
function pointerUp(e: PointerEvent) {
  if (startX === null) return;
  const dx = e.clientX - startX;
  startX = null;
  if (Math.abs(dx) > 60) go(dx < 0 ? 1 : -1);
}

async function remove() {
  deleting = true;
  const path = target;
  try {
    const res = isEncryptedPath(path)
      ? { deleted: await deleteEncrypted(library, path) }
      : await del<{ deleted: string[] }>(
          `/api/photos/${library}/item?path=${encodeURIComponent(path)}`,
        );
    confirmDelete = false;
    if (path === item.path) onDeleted(res.deleted);
    else if (detail) {
      // One version of a stack: the viewer stays on the picture, the gallery counts again.
      detail = { ...detail, stack: detail.stack.filter((v) => !res.deleted.includes(v.path)) };
      version = undefined;
      onStacked();
    }
  } catch (e) {
    error = (e as Error).message;
  } finally {
    deleting = false;
  }
}

const SOURCES: Record<string, string> = {
  exif: "From the camera",
  quicktime: "From the video",
  filename: "From the file name",
  takeout: "From Google's records",
  source: "From the source",
  user: "Set by you",
  upload: "Upload time",
  mtime: "File time",
};
const SOURCE_NAMES: Record<string, string> = {
  "google-takeout": "Google Takeout",
  "google-drive-takeout": "Google Takeout via Drive",
  "google-photos-web": "Google Photos",
  "icloud-web": "iCloud",
  "apple-photos": "Photos on a Mac",
  push: "Phone backup",
};
const ORIGINS: Record<string, string> = {
  camera: "Taken with a camera",
  messenger: "Received in a chat",
  screenshot: "Screenshot",
  download: "Downloaded",
  unknown: "Unknown",
};

async function stackAction(action: "cover" | "unstack") {
  if (!shown) return;
  try {
    await post(`/api/photos/${library}/stack`, { action, path: shown.path });
    onStacked();
    onClose();
  } catch (e) {
    error = (e as Error).message;
  }
}
</script>

<svelte:window onkeydown={key} />

<div class="viewer" role="dialog" aria-modal="true" aria-label="Photo viewer">
  <header>
    <button class="icon-btn" bind:this={closeButton} onclick={onClose} aria-label="Close (Esc)"><Icon name="close" /></button>
    <div class="when">
      {#if item.taken}
        <strong>{formatDateTime(item.taken)}</strong>
      {:else}
        <strong>No date</strong>
      {/if}
      <span>{index + 1} of {items.length}{more ? "+" : ""}</span>
    </div>
    <div class="actions">
      {#if live}
        <button class="pill" class:on={playingLive} aria-pressed={playingLive} aria-label="Play the Live Photo" onclick={() => (playingLive = !playingLive)}>
          <Icon name="live" size={16} /> <span class="label">Live</span>
        </button>
      {/if}
      {#if edited}
        <button class="pill" class:on={showEdited} aria-pressed={showEdited} aria-label="Show the edited version" onclick={() => (showEdited = !showEdited)}>
          <Icon name="edit" size={16} /> <span class="label">{showEdited ? "Edited" : "Original"}</span>
        </button>
      {/if}
      <a class="icon-btn" href={fileUrl(library, shown.path, true)} aria-label="Download the original" title="Download the original">
        <Icon name="download" />
      </a>
      {#if rotatable}
        <button class="icon-btn" onclick={() => rotate(90)} disabled={rotating} aria-label="Turn right (R)" title="Turn right (R; Shift+R turns left)">
          <Icon name="rotate" />
        </button>
      {/if}
      <button class="icon-btn" class:on={info} aria-pressed={info} onclick={() => (info = !info)} aria-label="Info (i)" title="Info (i)">
        <Icon name="info" />
      </button>
      {#if canWrite}
        <button class="icon-btn" onclick={openDelete} disabled={!detail} aria-label={hiding ? "Hide" : "Delete"} title={hiding ? "Hide" : "Delete"}>
          <Icon name={hiding ? "close" : "trash"} />
        </button>
      {/if}
    </div>
  </header>

  <div class="stage" onpointerdown={pointerDown} onpointerup={pointerUp} role="presentation">
    {#key shown.path + (playingLive ? ":live" : "")}
      {#if playingLive && live}
        <!-- svelte-ignore a11y_media_has_caption -->
        <video src={fileUrl(library, live.path)} autoplay playsinline onended={() => (playingLive = false)}></video>
      {:else if shown.kind === "video"}
        <!-- svelte-ignore a11y_media_has_caption -->
        <video src={fileUrl(library, shown.path)} poster={thumbUrl(library, shown.path, "l", shown.rotation)} controls autoplay playsinline></video>
      {:else}
        <img
          src={viewUrl(library, shown.path, shown.rotation)}
          alt=""
          style:background-image="url({thumbUrl(library, shown.path, "s", shown.rotation)})"
        />
      {/if}
    {/key}
    {#if versions.length > 1}
      <div class="versions" role="group" aria-label="Versions" onpointerdown={(e) => e.stopPropagation()}>
        {#each versions as v, n (v.path)}
          <button class:on={v.path === shown.path} onclick={() => (version = v.path === item.path ? undefined : v.path)} aria-label="Version {n + 1}" title={n === 0 ? "Shown in the gallery" : `Version ${n + 1}`}>
            <img src={thumbUrl(library, v.path, "s", v.rotation)} alt="" />
          </button>
        {/each}
        {#if canWrite}
          {#if shown.path !== versions[0]?.path}
            <button class="pill" onclick={() => stackAction("cover")}><Icon name="check" size={15} /> Show this one</button>
          {/if}
          <button class="pill" onclick={() => stackAction("unstack")}><Icon name="close" size={15} /> Take out</button>
        {/if}
      </div>
    {/if}
    {#if index > 0}
      <button class="nav prev" onclick={() => go(-1)} aria-label="Previous"><Icon name="left" size={28} /></button>
    {/if}
    {#if index < items.length - 1}
      <button class="nav next" onclick={() => go(1)} aria-label="Next"><Icon name="right" size={28} /></button>
    {/if}
  </div>

  {#if info}
    <aside>
      <h3>Details</h3>
      {#if detail}
        {@const r = detail.record}
        <dl>
          <div>
            <dt><Icon name="calendar" size={16} /> Taken</dt>
            <dd>
              {#if r.taken}{formatDateTime(r.taken)}{:else}Unknown{/if}
              <span
                class="chip"
                class:good={r.dateConfidence === "high" || r.dateConfidence === "user"}
                class:warn={r.dateConfidence === "low" || r.dateConfidence === "none"}
              >
                {shown.path.startsWith("linked/") && r.dateSource === "source" ? "When it was sent" : SOURCES[r.dateSource ?? ""] ?? (r.dateConfidence === "none" ? "No trustworthy date" : r.dateConfidence)}
              </span>
              {#if r.dateGuess}<small>Only known: {SOURCES[r.dateGuessSource ?? ""] ?? "a guess"}, {formatDateTime(r.dateGuess)}</small>{/if}
            </dd>
          </div>
          {#if r.title || r.description}
            <div><dt><Icon name="edit" size={16} /> Description</dt><dd>{r.title ?? ""} {r.description ?? ""}</dd></div>
          {/if}
          <div>
            <dt><Icon name="camera" size={16} /> Camera</dt>
            <dd>{r.device ?? "Unknown"}{#if r.width}<small>{r.width} × {r.height}</small>{/if}</dd>
          </div>
          {#if r.gps}
            <div>
              <dt><Icon name="pin" size={16} /> Place</dt>
              <dd>
                <a
                  href="https://www.openstreetmap.org/?mlat={r.gps.latitude}&mlon={r.gps.longitude}#map=15/{r.gps.latitude}/{r.gps.longitude}"
                  target="_blank"
                  rel="noreferrer noopener">{r.gps.latitude.toFixed(5)}, {r.gps.longitude.toFixed(5)}</a
                >
              </dd>
            </div>
          {/if}
          {#if r.subjects.length}
            <div><dt><Icon name="users" size={16} /> People</dt><dd>{r.subjects.join(", ")}</dd></div>
          {/if}
          {#if r.tags?.length || tagsEditable}
            <div>
              <dt><Icon name="tag" size={16} /> Tags</dt>
              <dd class="tagrow">
                {#each r.tags ?? [] as t (t)}
                  <span class="chip">
                    {tagName(t)}
                    {#if tagsEditable}<button class="untag" onclick={() => setTag(t, false)} aria-label="Not {tagName(t)}" title="Doesn't fit: take it away"><Icon name="close" size={12} /></button>{/if}
                  </span>
                {/each}
                {#if tagsEditable}
                  <select
                    class="addtag"
                    aria-label="Add a tag"
                    value=""
                    onchange={(e) => {
                      const el = e.currentTarget as HTMLSelectElement;
                      setTag(el.value, true);
                      el.value = "";
                    }}
                  >
                    <option value="" disabled>+ Tag</option>
                    {#each Object.keys(TAG_NAMES).filter((t) => !(r.tags ?? []).includes(t)) as t (t)}<option value={t}>{tagName(t)}</option>{/each}
                  </select>
                {/if}
                {#if tagError}<small>{tagError}</small>{/if}
              </dd>
            </div>
          {/if}
          {#if r.albums.length}
            <div><dt><Icon name="album" size={16} /> Albums</dt><dd>{r.albums.map((a) => encryptedAlbumName(a) ?? a).join(", ")}</dd></div>
          {/if}
          {#if item.encrypted}
            <div><dt><Icon name="lock" size={16} /> Encrypted</dt><dd>Only your key opens it; shown here, on this device.</dd></div>
          {/if}
          <div><dt><Icon name="inbox" size={16} /> Origin</dt><dd>{ORIGINS[r.origin] ?? r.origin}</dd></div>
          <div>
            <dt><Icon name="file" size={16} /> File</dt>
            <dd><code>{shown.path}</code><small>Originally {r.originalName}</small></dd>
          </div>
          <div>
            <dt><Icon name="import" size={16} /> Came from</dt>
            <dd>
              {#each r.provenance as p, i (i)}
                <span class="prov">{SOURCE_NAMES[p.source] ?? (p.source.startsWith("messages-") ? "A chat, in Messages" : p.source)} <small>{formatDateTime(p.at)}</small></span>
              {/each}
            </dd>
          </div>
        </dl>
      {:else if detailError}
        <p class="detail-error">{detailError}</p>
      {:else}
        <div class="skeleton" style="height: 200px; border-radius: 10px"></div>
      {/if}
    </aside>
  {/if}
</div>

<Dialog bind:open={confirmDelete} title={hiding ? "Hide this photo?" : "Delete for good?"} width={440}>
  {#if hiding}
    <p>
      It stays in your folder, untouched; Allod no longer shows it{#if (live || edited) && target === item.path}, nor its
        {live ? "Live Photo video" : "edited version"}{/if}, and leaves it out when it reads the folder again.
    </p>
  {:else}
    <p>
      The file, its details and its album links are removed from the library{#if (live || edited) && target === item.path}, together with its
        {live ? "Live Photo video" : "edited version"}{/if}. Allod keeps only a fingerprint, so no later import brings it back.
    </p>
  {/if}
  {#if error}<p class="error-box">{error}</p>{/if}
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (confirmDelete = false)}>Keep it</button>
    <button class="btn danger" onclick={remove} disabled={deleting}>{deleting ? (hiding ? "Hiding…" : "Deleting…") : hiding ? "Hide" : "Delete"}</button>
  {/snippet}
</Dialog>

<style>
  .versions {
    position: absolute;
    left: 50%;
    bottom: 16px;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px;
    border-radius: 16px;
    background: rgb(0 0 0 / 0.55);
    backdrop-filter: blur(10px);
    z-index: 3;
    max-width: calc(100% - 32px);
    overflow-x: auto;
  }
  .versions > button:not(.pill) {
    width: 44px;
    height: 44px;
    padding: 0;
    border: 2px solid transparent;
    border-radius: 9px;
    overflow: hidden;
    background: #222;
    cursor: pointer;
    flex: none;
  }
  .versions > button.on {
    border-color: #fff;
  }
  .versions img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .viewer {
    position: fixed;
    inset: 0;
    z-index: 100;
    background: var(--viewer);
    color: #f3ede4;
    display: grid;
    /* minmax: a big photo must not widen the column past the screen. */
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-rows: auto minmax(0, 1fr);
    animation: fade 0.2s var(--ease);
  }
  @keyframes fade {
    from {
      opacity: 0;
    }
  }
  header {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 14px;
    background: linear-gradient(rgb(0 0 0 / 0.5), transparent);
    position: relative;
    z-index: 2;
  }
  header .icon-btn {
    color: #e9e1d4;
  }
  header .icon-btn:hover,
  header .icon-btn.on {
    background: rgb(255 255 255 / 0.12);
    color: #fff;
  }
  .when {
    display: grid;
    line-height: 1.25;
    min-width: 0;
  }
  .when strong {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .when span {
    font-size: 12.5px;
    color: rgb(243 237 228 / 0.6);
  }
  .actions {
    margin-left: auto;
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 12px;
    border-radius: 999px;
    border: 1px solid rgb(255 255 255 / 0.2);
    background: transparent;
    color: #f3ede4;
    font-weight: 600;
    font-size: 12.5px;
    cursor: pointer;
    margin-right: 4px;
    flex: none;
    white-space: nowrap;
  }
  .pill.on {
    background: #f3ede4;
    color: #15120e;
  }
  .stage {
    position: relative;
    grid-row: 2;
    display: grid;
    place-items: center;
    min-height: 0;
    padding: 0 12px 16px;
    touch-action: pan-y;
  }
  .stage img,
  .stage video {
    max-width: 100%;
    max-height: calc(100dvh - 80px);
    object-fit: contain;
    border-radius: 4px;
    background-size: contain;
    background-position: center;
    background-repeat: no-repeat;
    animation: fade 0.25s var(--ease);
    user-select: none;
  }
  .nav {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    width: 48px;
    height: 48px;
    border-radius: 50%;
    border: 0;
    background: rgb(255 255 255 / 0.08);
    color: #fff;
    display: grid;
    place-items: center;
    cursor: pointer;
    opacity: 0;
    transition: opacity 0.2s, background 0.2s;
  }
  .stage:hover .nav {
    opacity: 1;
  }
  .nav:hover {
    background: rgb(255 255 255 / 0.18);
  }
  .prev {
    left: 16px;
  }
  .next {
    right: 16px;
  }
  @media (hover: none) {
    .nav {
      display: none;
    }
  }
  aside {
    grid-row: 2;
    width: 340px;
    overflow: auto;
    padding: 6px 22px 24px;
    border-left: 1px solid rgb(255 255 255 / 0.08);
    background: #17130f;
    animation: slide 0.25s var(--ease);
  }
  @keyframes slide {
    from {
      transform: translateX(20px);
      opacity: 0;
    }
  }
  @media (max-width: 520px) {
    header {
      gap: 6px;
      padding: 8px;
    }
    /* The pills keep their icon; what they say is in their state. */
    .pill .label {
      display: none;
    }
  }
  @media (max-width: 800px) {
    .viewer {
      grid-template-columns: minmax(0, 1fr);
    }
    aside {
      position: absolute;
      inset: auto 0 0 0;
      width: auto;
      max-height: 55dvh;
      border-left: 0;
      border-top: 1px solid rgb(255 255 255 / 0.1);
      border-radius: 18px 18px 0 0;
      z-index: 3;
    }
  }
  aside h3 {
    font: 500 20px var(--display);
    margin: 8px 0 14px;
  }
  dl {
    margin: 0;
    display: grid;
    gap: 16px;
  }
  dt {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: rgb(243 237 228 / 0.55);
    margin-bottom: 4px;
  }
  dd {
    margin: 0;
    display: grid;
    gap: 4px;
    justify-items: start;
    font-size: 14px;
    overflow-wrap: anywhere;
  }
  dd small,
  .prov small {
    color: rgb(243 237 228 / 0.55);
    font-size: 12.5px;
  }
  dd code {
    font-size: 12px;
    word-break: break-all;
    color: rgb(243 237 228 / 0.85);
  }
  dd a {
    color: #f0a07e;
  }
  .tagrow {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .tagrow .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .untag {
    display: inline-grid;
    place-items: center;
    width: 18px;
    height: 18px;
    margin-right: -4px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: inherit;
    opacity: 0.7;
    cursor: pointer;
  }
  .untag:hover {
    opacity: 1;
    background: rgb(255 255 255 / 0.15);
  }
  .addtag {
    font: inherit;
    font-size: 12.5px;
    padding: 3px 8px;
    border-radius: 999px;
    border: 1px dashed rgb(243 237 228 / 0.35);
    background: transparent;
    color: #e9e1d4;
    cursor: pointer;
  }
  .addtag option {
    color: initial;
  }
  .prov {
    display: block;
  }
  .chip {
    background: rgb(255 255 255 / 0.1);
    color: #e9e1d4;
  }
  .chip.good {
    background: rgb(140 191 110 / 0.18);
    color: #b5dc9b;
  }
  .chip.warn {
    background: rgb(224 166 64 / 0.18);
    color: #f0c27a;
  }
  .skeleton {
    opacity: 0.2;
  }
  .detail-error {
    margin: 0;
    color: #f0a07e;
  }
</style>
