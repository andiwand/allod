<script lang="ts">
// Files: folders on the server as they are. Your own, folders an admin gave you, and the folders
// of your Photos libraries. Drop files or whole folders anywhere on the page to add them here.
// Three views of a place: all its files whatever their folder (the first shown), its folders, and
// the files in no folder ("Unsorted").

import { DocumentView, isDocumentName, isEditableName } from "@allod/documents-web";
import { type NameDetails, type NameLine, newId } from "@allod/seal";
import {
  bytes,
  count,
  createUpload,
  Dialog,
  decryptsOnServer,
  del,
  downloadZip,
  droppedFiles,
  Empty,
  get,
  Icon,
  MediaStage,
  type Picked,
  pickedFiles,
  plural,
  post,
  qs,
  requireUnlock,
  ShareLink,
  Sharing,
  saveBlob,
  seal,
  type UploadInfo,
  type UploadSource,
  uniqueZipNames,
  upload,
  type ZipFile,
  zipBlob,
} from "@allod/web-ui";
import { untrack } from "svelte";
import AllBar from "./AllBar.svelte";
import {
  compare,
  countLabels,
  distinct,
  type Facts,
  type Filter,
  hasLabel,
  type Kind,
  type LabelCount,
  matches,
  merge,
  narrowed,
  SORTS,
  type Sort,
  sealedAbove,
} from "./all.ts";
import { listFolder, PlaceCrypt, typeOf } from "./crypt.ts";
import LabelDialog from "./LabelDialog.svelte";
import { isLoose, isShelf, LOOSE_FOLDER, ownFolders, shelfLength } from "./loose.ts";
import MoveDialog from "./MoveDialog.svelte";

interface Place {
  id: number;
  name: string;
  kind: "files" | "photos" | "shared";
  writable: boolean;
  shared: boolean;
  /** Who shares it (kind "shared"). */
  by?: string;
}
interface Entry {
  name: string;
  path: string;
  dir: boolean;
  size: number;
  modified: string;
  /** Encrypted (see spec/encryption.md): its names line; the name above is its id. */
  encrypted?: NameLine;
  /** Its own labels (an encrypted item's are in its names line). */
  labels?: string[];
  /** A folder kept out of "All files". */
  hidden?: true;
  /** In "All files": when it came to the place, and the labels of the folders it is in. */
  added?: string;
  inherited?: string[];
  /** A loose one's path before it was released from its folder. */
  from?: string;
  id?: string;
  /** This folder only shows it too: `path` is where it really is. */
  extra?: boolean;
  /** The other folders that show it. */
  also?: string[];
}
interface Encryption {
  /** The folder whose rule encrypts what comes in here, or null. */
  rule: string | null;
  recipients: string[];
  /** Encryption can be used in this place. */
  available: boolean;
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
  /** Encrypted in the browser as it goes (the folder encrypts what comes in). */
  encrypt: boolean;
  /** Labels it gets: those "All files" is narrowed to. */
  labels: string[];
  /** Into no folder. */
  loose: boolean;
}

let {
  placeId,
  path = "",
  params,
  navigate,
}: {
  placeId?: string;
  path?: string;
  /** The address's: `open`, `view` and `label` (several). */
  params: URLSearchParams;
  navigate: (path: string, replace?: boolean) => void;
} = $props();

/** The file shown (a document, a picture or a video), by its name in the folder (in "All files" by
 *  its path): it is in the address, so a copied link shows it too, and Back closes it. */
const shownName = $derived(params.get("open") ?? undefined);

let places: Place[] | undefined = $state();
let entries: Entry[] | undefined = $state();
let writable = $state(false);
/** What is in the files may be changed (also where only one file is shared). */
let editable = $state(false);
let encryption: Encryption | undefined = $state();
/** The names lines of the encrypted folders in the path (null for plain ones). */
let crumbLines: (NameLine | null)[] = $state([]);
/** Opened names of encrypted items, by their sealed line (null: it doesn't open). */
let opened: Record<string, NameDetails | null> = $state({});
/** Encrypting or decrypting a tree: what it is at. */
let working: string | undefined = $state();
/** Choosing several things (to download as a zip, or delete): their paths. */
let choosing = $state(false);
let chosen: string[] = $state([]);
let zipping = $state(false);
$effect(() => {
  void place?.id;
  void path;
  void view;
  void wantedKey;
  choosing = false;
  chosen = [];
});
const toggle = (e: Entry) =>
  (chosen = chosen.includes(e.path) ? chosen.filter((p) => p !== e.path) : [...chosen, e.path]);

/**
 * Downloads things as one zip: made by the server, or here when encrypted things are decrypted
 * on this device (the server can't read them then).
 */
async function downloadMany(list: Entry[], name?: string) {
  if (!place || !list.length || !crypt) return;
  const id = place.id;
  error = "";
  zipping = true;
  try {
    const title =
      name ??
      (list.length === 1
        ? label(list[0] as Entry)
        : crumbs.length
          ? crumbLabel(crumbs.at(-1) as string, crumbs.length - 1)
          : view === "loose"
            ? "Unsorted"
            : place.name);
    if (!list.some((e) => e.encrypted) || decryptsOnServer()) {
      await downloadZip(`/api/files/${id}/zip`, { paths: list.map((e) => e.path), name: title });
      return;
    }
    if (seal.locked && !(await requireUnlock())) return;
    const c = crypt;
    const unique = uniqueZipNames();
    const out: ZipFile[] = [];
    const add = async (e: Entry, prefix: string): Promise<void> => {
      if (e.encrypted) await reveal([e.encrypted]);
      const d = details(e);
      const at = prefix ? `${prefix}/${d?.name ?? e.name}` : (d?.name ?? e.name);
      if (e.dir) {
        // What it only shows is in another folder.
        for (const child of await listFolder(id, e.path)) if (!child.extra) await add(child, at);
        return;
      }
      const data = e.encrypted
        ? await c.bytes(e.path)
        : new Uint8Array(await (await fetch(fileUrl(e))).arrayBuffer());
      out.push({ name: unique(at), data, modified: new Date(d?.modified || e.modified) });
    };
    for (const e of list) await add(e, "");
    saveBlob(zipBlob(out), `${title}.zip`);
  } catch (err) {
    error = (err as Error).message;
  } finally {
    zipping = false;
  }
}

async function removeChosen() {
  const list = shown.filter((e) => chosen.includes(e.path));
  await takeOut(list.filter((e) => e.extra));
  for (const e of list) if (!e.extra) await remove(e);
  choosing = false;
  chosen = [];
}

/** The dialog of who can open encrypted things here. */
let sharing = $state(false);

/** On a phone: the row whose other actions are shown. */
let acting: Entry | undefined = $state();
/** The entry a link is being made for. */
let linking: Entry | undefined = $state();
/** What of it isn't shared: things the folder only shows. */
let linkNote = $state("");
$effect(() => {
  const e = linking;
  const id = place?.id;
  linkNote = "";
  if (!e?.dir || !wholePlace || id === undefined) return;
  get<{ count: number }>(`/api/files/${id}/places${qs({ path: e.path })}`)
    .then(({ count: n }) => {
      if (linking !== e || !n) return;
      linkNote = `${plural(n, "thing")} shown in this folder ${n === 1 ? "is" : "are"} really in another one, and ${n === 1 ? "isn't" : "aren't"} shared with it. Share ${n === 1 ? "it" : "them"} too if they should see ${n === 1 ? "it" : "them"}.`;
    })
    .catch(() => {});
});
/** The encryption dialog, and its asking before everything here is encrypted. */
let encryptionOpen = $state(false);
let confirmAll = $state(false);
let error = $state("");
let grid = $state(load("allod.files.grid") === "1");
let dragging = $state(0);
let sending: Sending[] = $state([]);
let preview: Entry | undefined = $state();
let renaming: Entry | undefined = $state();
let newName = $state("");
let making = $state(false);
let newFolder = $state("");
/** What a place is being chosen for. */
let moving: Entry[] | undefined = $state();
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

type View = "all" | "folders" | "loose";
/** Someone's photos, and what is shared with them, show as folders only. */
const wholePlace = $derived(place?.kind === "files");
const view: View = $derived.by(() => {
  if (!wholePlace || path) return "folders";
  const v = params.get("view");
  return v === "folders" || v === "loose" ? v : "all";
});
/** The labels "All files" is narrowed to (as one text, so it only changes when they do). */
const wantedKey = $derived(
  view === "all" ? JSON.stringify(distinct(params.getAll("label"))) : "[]",
);
const wanted: string[] = $derived(JSON.parse(wantedKey));

/** A folder's address; the place's own is its list of folders. */
const at = (p: string) =>
  p
    ? `${base}/${p.split("/").map(encodeURIComponent).join("/")}`
    : `${base}${wholePlace ? "?view=folders" : ""}`;
const allUrl = (labels: string[] = [], open?: string) => {
  const q = new URLSearchParams(labels.map((l) => ["label", l]));
  if (open !== undefined) q.set("open", open);
  return `${base}${q.size ? `?${q}` : ""}`;
};
const looseUrl = $derived(`${base}?view=loose`);
/** The address of what is shown now, with a file open or not. */
function here(e?: Entry): string {
  if (view === "all") return allUrl(wanted, e?.path);
  const url = view === "loose" ? looseUrl : at(path);
  return e ? `${url}${url.includes("?") ? "&" : "?"}open=${encodeURIComponent(refOf(e))}` : url;
}
/** What `open` in the address says of a file. */
const refOf = (e: Entry) => (view === "folders" && !e.extra ? e.name : e.path);

// Where loose files are kept is no folder to show: an address of one shows them all.
$effect(() => {
  if (!wholePlace || !isShelf(path)) return;
  const open = params.get("open");
  const to = `${looseUrl}${open === null ? "" : `&open=${encodeURIComponent(`${path}/${open}`)}`}`;
  untrack(() => navigate(to, true));
});
const fileUrl = (e: Entry, download = false) =>
  `/api/files/${place?.id}/file${qs({ path: e.path, download: download ? "1" : undefined })}`;
const thumbUrl = (e: Entry, size: "s" | "l" = "s") =>
  `/api/files/${place?.id}/thumb${qs({ path: e.path, size })}`;

/** One place's keys and encrypting, for as long as it is shown. */
const crypt = $derived(place ? new PlaceCrypt(place.id) : undefined);

/** What an encrypted item says about itself, once opened. */
const details = (e: { encrypted?: NameLine }) =>
  e.encrypted ? (opened[e.encrypted.n] ?? undefined) : undefined;
/** The name to show: an encrypted item's own name, or what it is while locked. */
const label = (e: { name: string; dir: boolean; encrypted?: NameLine }) =>
  e.encrypted ? (details(e)?.name ?? (e.dir ? "Encrypted folder" : "Encrypted file")) : e.name;
const sizeOf = (e: Entry) => details(e)?.size ?? e.size;
const changedOf = (e: Entry) => details(e)?.modified || e.modified;
const labelsOf = (e: { encrypted?: NameLine; labels?: string[] }) =>
  e.encrypted ? (details(e)?.labels ?? []) : (e.labels ?? []);

// ---------- all files ----------

let words = $state("");
/** The words asked for: what is typed, once typing pauses. */
let q = $state("");
let kind: Kind | "" = $state("");
let sort: Sort = $state(SORTS.find((s) => s.id === load("allod.files.sort"))?.id ?? "modified");
$effect(() => save("allod.files.sort", sort));
$effect(() => {
  const now = words.trim();
  const t = setTimeout(() => (q = now), now ? 250 : 0);
  return () => clearTimeout(t);
});
const filter: Filter = $derived({ labels: wanted, kind, words: q });

/** How many plain files there are; `entries` holds the first pages of them. */
let plainTotal = $state(0);
let plainLabels: LabelCount[] = $state([]);
/** The encrypted files, all of them, and the encrypted folders by path. */
let sealedFiles: Entry[] = $state([]);
let sealedFolders: Record<string, NameLine> = $state({});
/** The server is still reading the folders. */
let stillReading = $state(false);
let loadingMore = $state(false);
const PAGE = 200;
const more = $derived(view === "all" && (entries?.length ?? 0) < plainTotal);

/** The labels of the folders something is in (each once, also if several have it). */
const inheritedOf = (e: Entry) =>
  distinct([
    ...(e.inherited ?? []),
    ...sealedAbove(e.path, sealedFolders).flatMap((line) => labelsOf({ encrypted: line })),
  ]);
const factsOf = (e: Entry): Facts => ({
  name: label(e),
  size: sizeOf(e),
  modified: changedOf(e),
  added: e.added ?? e.modified,
  labels: [...labelsOf(e), ...inheritedOf(e)],
});
/** Encrypted files that fit; one whose name isn't open fits only when everything shows. */
const sealedShown = $derived(
  view !== "all"
    ? []
    : sealedFiles.filter((e) => !narrowed(filter) || (details(e) && matches(factsOf(e), filter))),
);
const allLabels = $derived(
  countLabels(
    plainLabels,
    sealedFiles.map((e) => distinct([...labelsOf(e), ...inheritedOf(e)])),
  ),
);
/** The folder a file is in, by the names shown; "" for a loose one. */
const folderName = (e: Entry) =>
  e.path
    .split("/")
    .slice(0, -1)
    .map((name, i, parts) => {
      const line = sealedFolders[parts.slice(0, i + 1).join("/")];
      return line ? label({ name, dir: true, encrypted: line }) : name;
    })
    .slice(shelfLength(e.path))
    .join("/");
function toggleLabel(l: string) {
  const without = wanted.filter((w) => w.toLowerCase() !== l.toLowerCase());
  navigate(allUrl(without.length < wanted.length ? without : [...wanted, l]));
}

/** How many loose files and folders there are, and how many of them lie at the place's top. */
let looseCount = $state({ all: 0, top: 0 });
/** They are an entry of their own in the list of folders. */
const loose = $derived(wholePlace && view === "folders" && !path ? looseCount.all : 0);
/** Folders first, then by the name shown (numbers in order); all files as they are sorted. */
const shown = $derived.by(() => {
  const list = entries ?? [];
  if (view === "all") {
    const by = compare(sort);
    return merge(list, sealedShown, (a, b) => by(factsOf(a), factsOf(b)), more);
  }
  // Loose ones as they come in, newest first; a folder kept together above them.
  if (view === "loose")
    return list.toSorted(
      (a, b) =>
        Number(b.dir) - Number(a.dir) || Date.parse(changedOf(b)) - Date.parse(changedOf(a)),
    );
  const some = wholePlace && !path ? list.filter((e) => e.dir) : list;
  return some.toSorted(
    (a, b) =>
      Number(b.dir) - Number(a.dir) ||
      label(a).localeCompare(label(b), undefined, { numeric: true }),
  );
});
const crumbLabel = (c: string, i: number) => {
  const line = crumbLines[i];
  return line ? label({ name: c, dir: true, encrypted: line }) : c;
};

/** Opens the names of encrypted items (when this device is unlocked). */
async function reveal(lines: (NameLine | null | undefined)[]) {
  const todo = lines.filter((l): l is NameLine => !!l && !(l.n in opened));
  if (!todo.length || !crypt || seal.locked) return;
  const got = await crypt.open(todo).catch(() => undefined);
  if (got) opened = { ...opened, ...Object.fromEntries(got) };
}

$effect(() => {
  if (seal.locked) {
    opened = {};
    untrack(() => crypt?.forget());
  } else
    untrack(() =>
      reveal([
        ...(entries ?? []).map((e) => e.encrypted),
        ...sealedFiles.map((e) => e.encrypted),
        ...Object.values(sealedFolders),
        ...crumbLines,
        ...(bin?.items ?? []).map((i) => i.encrypted),
      ]),
    );
});

const IMAGE = /\.(jpe?g|png|gif|webp|avif|heic|heif|tiff?|bmp|dng|cr2|cr3|nef|arw|orf|rw2|raf)$/i;
const VIDEO = /\.(mp4|mov|m4v|webm|mkv|avi|3gp)$/i;
const isImage = (e: Entry) => !e.dir && IMAGE.test(label(e));
const isVideo = (e: Entry) => !e.dir && VIDEO.test(label(e));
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

/** The last asked for: an answer to an earlier question is dropped. */
let turn = 0;
let again: ReturnType<typeof setTimeout> | undefined;
$effect(() => () => clearTimeout(again));

interface AllPage {
  entries: Entry[];
  total: number;
  reading: boolean;
  sealed?: { files: Entry[]; folders: Record<string, NameLine> };
  labels?: LabelCount[];
  writable?: boolean;
  encryption?: Encryption;
}
function askAll(id: number, offset: number, limit: number) {
  const p = new URLSearchParams(wanted.map((l) => ["label", l]));
  p.set("sort", sort === "modified-reverse" ? "modified" : sort);
  if (sort === "modified-reverse") p.set("reverse", "1");
  if (kind) p.set("kind", kind);
  if (q) p.set("q", q);
  p.set("offset", String(offset));
  p.set("limit", String(limit));
  return get<AllPage>(`/api/files/${id}/all?${p}`);
}

async function refreshAll(id: number) {
  const mine = ++turn;
  clearTimeout(again);
  try {
    // As many as were loaded, so the page stays where it is.
    const res = await askAll(id, 0, Math.min(2000, Math.max(PAGE, entries?.length ?? 0)));
    if (mine !== turn) return;
    const sealed = res.sealed ?? { files: [], folders: {} };
    await reveal([...sealed.files.map((e) => e.encrypted), ...Object.values(sealed.folders)]);
    if (mine !== turn) return;
    entries = res.entries;
    plainTotal = res.total;
    sealedFiles = sealed.files;
    sealedFolders = sealed.folders;
    plainLabels = res.labels ?? [];
    writable = editable = res.writable ?? false;
    encryption = res.encryption;
    crumbLines = [];
    stillReading = res.reading;
    error = "";
    if (res.reading) again = setTimeout(() => view === "all" && refresh(), 3000);
  } catch (e) {
    if (mine !== turn) return;
    entries = [];
    plainTotal = 0;
    sealedFiles = [];
    stillReading = false;
    error = (e as Error).message;
  }
}

async function loadMore() {
  if (!place || !more || loadingMore) return;
  loadingMore = true;
  const mine = turn;
  try {
    const res = await askAll(place.id, entries?.length ?? 0, PAGE);
    if (mine !== turn) return;
    // What came in meanwhile moves the pages: nothing twice.
    const there = new Set(entries?.map((e) => e.path));
    const fresh = res.entries.filter((e) => !there.has(e.path));
    entries = [...(entries ?? []), ...fresh];
    plainTotal = fresh.length ? res.total : entries.length;
  } catch (e) {
    if (mine === turn) error = (e as Error).message;
  } finally {
    loadingMore = false;
  }
}
/** Loads the next page when the end of the list comes near. */
function nearEnd(node: HTMLElement) {
  const o = new IntersectionObserver((seen) => seen.some((s) => s.isIntersecting) && loadMore(), {
    rootMargin: "600px",
  });
  o.observe(node);
  return { destroy: () => o.disconnect() };
}

async function refreshLoose(id: number) {
  const mine = ++turn;
  try {
    const res = await get<{
      entries: Entry[];
      top: number;
      writable: boolean;
      encryption: Encryption;
    }>(`/api/files/${id}/loose`);
    if (mine !== turn) return;
    await reveal(res.entries.map((e) => e.encrypted));
    if (mine !== turn) return;
    entries = res.entries;
    looseCount = { all: res.entries.length, top: res.top };
    writable = editable = res.writable;
    encryption = res.encryption;
    crumbLines = [];
    error = "";
  } catch (e) {
    if (mine !== turn) return;
    entries = [];
    error = (e as Error).message;
  }
}

async function refresh() {
  const id = place?.id;
  const at = path;
  if (id === undefined || (wholePlace && isShelf(path))) return;
  if (view === "all") return refreshAll(id);
  if (view === "loose") return refreshLoose(id);
  const mine = ++turn;
  try {
    const res = await get<{
      entries: Entry[];
      writable: boolean;
      editable: boolean;
      encryption: Encryption;
      crumbs: (NameLine | null)[];
      loose?: { all: number; top: number };
    }>(`/api/files/${id}/list${qs({ path: at })}`);
    if (mine !== turn) return;
    await reveal([...res.entries.map((e) => e.encrypted), ...res.crumbs]);
    if (mine !== turn) return;
    // Where loose files are kept shows as an entry of its own.
    entries = res.entries.filter((e) => !(wholePlace && e.path === LOOSE_FOLDER));
    looseCount = res.loose ?? { all: 0, top: 0 };
    writable = res.writable;
    editable = res.editable;
    encryption = res.encryption;
    crumbLines = res.crumbs;
    error = "";
  } catch (e) {
    if (mine !== turn) return;
    entries = [];
    error = (e as Error).message;
  }
}

$effect(() => {
  void place?.id;
  void path;
  void view;
  entries = undefined;
  sealedFiles = [];
  sealedFolders = {};
  untrack(refresh);
});
// Narrowed or sorted otherwise: what is there stays until the answer comes.
let asked = "";
$effect(() => {
  const now = [wantedKey, kind, sort, q].join("\0");
  untrack(() => {
    if (view === "all" && asked && asked !== now && entries) {
      entries = entries.slice(0, PAGE);
      refresh();
    }
    asked = now;
  });
});

/** The plain address of the encrypted file shown in the preview. */
let previewSrc: string | undefined = $state();

/** Whether a file is shown here (not downloaded, not opened in a tab). */
const shownHere = (e: Entry) =>
  e.encrypted !== undefined || isImage(e) || isVideo(e) || isDocumentName(e.name);

/**
 * The files of the folder that show here (pictures, videos, documents), in its order: what the
 * preview steps through with its arrows, the arrow keys and a swipe.
 */
const steppable = $derived(
  shown.filter(
    (e) =>
      !e.dir &&
      (isImage(e) ||
        isVideo(e) ||
        // An encrypted document only shows when the server opens it; else it downloads.
        (isDocumentName(label(e)) && (!e.encrypted || decryptsOnServer()))),
  ),
);
/** The file next to the one shown (`by` 1) or before it (-1), if there is one. */
function beside(by: 1 | -1): Entry | undefined {
  const current = reading ?? preview;
  const i = current ? steppable.findIndex((e) => e.path === current.path) : -1;
  return i < 0 ? undefined : steppable[i + by];
}
/** Shows the file beside: the address changes in place (Back still leaves the preview). */
function step(by: 1 | -1) {
  const to = beside(by);
  if (to) navigate(here(to), true);
}
/** Pictures a browser shows itself: zoomed in, the file instead of the large thumbnail. */
const SHARP = /\.(jpe?g|png|gif|webp|avif)$/i;

/** Opens a folder, or shows a file: by the address, which `opened` then follows. */
function open(e: Entry) {
  if (e.dir) return navigate(at(e.path));
  if (shownHere(e)) return navigate(here(e));
  window.open(fileUrl(e), "_blank", "noopener");
}

/** Closes what is shown: the address goes back to the folder. */
function shut() {
  navigate(here());
}

/** A file "All files" hasn't loaded (yet), by its path. */
async function locate(id: number, path: string): Promise<Entry | undefined> {
  const list = await listFolder(id, parentOf(path)).catch(() => []);
  return list.find((e) => e.path === path && !e.dir);
}

/** The name being opened (an encrypted file may wait for its key): not opened twice. */
let showing = "";

// What the address names is shown, once the folder is listed; nothing named, nothing shown.
$effect(() => {
  const name = shownName;
  const list = entries;
  untrack(() => {
    if (!name) {
      if (reading) {
        reading = undefined;
        refresh();
      }
      if (preview) closePreview();
      return;
    }
    const current = reading ?? preview;
    if (!list || !place || showing === name || (current && refOf(current) === name)) return;
    const e = [...list, ...sealedFiles].find((x) => refOf(x) === name && !x.dir);
    if (!e && view === "folders") return;
    const id = place.id;
    reading = undefined;
    if (preview) closePreview();
    // A file that only downloads (encrypted, of no kind shown here) leaves the address as it was.
    showing = name;
    (async () => {
      const found = e ?? (await locate(id, name));
      if (found && shownName === name) await show(found);
    })().finally(() => {
      showing = "";
      if (!reading && !preview && shownName === name) navigate(here(), true);
    });
  });
});

async function show(e: Entry) {
  if (e.encrypted) return openEncrypted(e);
  if (isImage(e) || isVideo(e)) {
    previewFrom = document.activeElement as HTMLElement | null;
    previewSrc = undefined;
    preview = e;
  } else if (isDocumentName(e.name)) reading = e;
  else window.open(fileUrl(e), "_blank", "noopener");
}

/** Asks to unlock if needed, then the item's opened details. */
async function unlocked(e: Entry): Promise<NameDetails | undefined> {
  if (seal.locked && !(await requireUnlock())) return undefined;
  if (e.encrypted) await reveal([e.encrypted]);
  const d = details(e);
  if (!d) error = "This encrypted item doesn't open with your key.";
  return d;
}

async function openEncrypted(e: Entry) {
  const d = await unlocked(e);
  if (!d || !crypt) return;
  try {
    if (isImage(e) || isVideo(e)) {
      previewFrom = document.activeElement as HTMLElement | null;
      // On the server, a picture is shown as a large thumbnail (HEIC and RAW too), as plain ones.
      previewSrc =
        decryptsOnServer() && isImage(e)
          ? `${thumbUrl(e, "l")}&decrypt=1`
          : await crypt.url(e.path, d);
      preview = e;
    } else if (isDocumentName(d.name) && decryptsOnServer()) reading = e;
    else await downloadEncrypted(e);
  } catch (err) {
    error = (err as Error).message;
  }
}

/** Saves an encrypted file decrypted, under its own name. */
async function downloadEncrypted(e: Entry) {
  const d = await unlocked(e);
  if (!d || !crypt) return;
  try {
    const href = await crypt.url(e.path, d, true);
    const a = document.createElement("a");
    a.href = href;
    a.download = d.name;
    document.body.append(a);
    a.click();
    a.remove();
    if (href.startsWith("blob:")) setTimeout(() => URL.revokeObjectURL(href), 60_000);
  } catch (err) {
    error = (err as Error).message;
  }
}

/** A document open as pages (see DocumentView). */
let reading: Entry | undefined = $state();
const docPage = (e: Entry) => (key?: string, edit?: boolean) =>
  `/api/files/${place?.id}/doc${qs({ path: e.path, key, edit: edit ? "1" : undefined })}`;
/** Saves what isn't saved as it goes: an encrypted document's edits, or a pdf's marks. */
const saveDoc = (e: Entry) => async (change: { operations?: string; annotations?: string }) => {
  await post(`/api/files/${place?.id}/doc/save`, { path: e.path, ...change });
  await refresh();
};
const unlockDoc = (e: Entry) => async (password: string) =>
  (await post<{ key: string }>(`/api/files/${place?.id}/doc/unlock`, { path: e.path, password }))
    .key;

function closePreview() {
  preview = undefined;
  if (previewSrc?.startsWith("blob:")) URL.revokeObjectURL(previewSrc);
  previewSrc = undefined;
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

async function add(files: Picked[]) {
  if (!place || !writable) return;
  error = "";
  const id = place.id;
  // Without a folder, files go to the loose ones; a folder dropped there is loose as a whole.
  const none = wholePlace && !path;
  let into = path;
  const labels = wanted;
  // The folder encrypts what comes in: encrypted here, before it leaves the device.
  const encrypt = encryption?.rule !== null && encryption?.rule !== undefined;
  if (view === "loose" && files.some((p) => p.folder))
    try {
      into = (await post<{ path: string }>(`/api/files/${id}/loose`)).path;
    } catch (e) {
      error = (e as Error).message;
      return;
    }
  sending = [
    ...sending.filter((s) => !s.done),
    ...files.map((p) => ({
      key: `${Math.random()}`,
      file: p.file,
      folder: p.folder,
      into: p.folder ? into : path,
      place: id,
      received: 0,
      done: false,
      encrypt,
      labels,
      loose: none && !p.folder,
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
    if (item.encrypt && crypt?.place === item.place) {
      const c = crypt;
      const folder = await encryptedFolders(c, item.into, item.folder);
      const sealed = await c.encryptFile(item.file, item.labels);
      const source: UploadSource = sealed.source;
      info = await createUpload(source, folder);
      info = await upload(
        source,
        info,
        (received) => update({ received: Math.min(received, item.file.size) }),
        controller.signal,
      );
      await post(`/api/files/${item.place}/upload`, {
        path: item.into,
        uploads: [info.id],
        encrypted: { [info.id]: sealed.line },
        loose: item.loose,
      });
    } else {
      info = await createUpload(item.file, item.folder);
      info = await upload(item.file, info, (received) => update({ received }), controller.signal);
      await post(`/api/files/${item.place}/upload`, {
        path: item.into,
        uploads: [info.id],
        labels: item.labels,
        loose: item.loose,
      });
    }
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

/**
 * The encrypted folders for a dropped folder's path ("Trip/Day 1"), made once per drop (and an
 * encrypted folder of that name that is there already, at the first step); answers their path
 * on disk below `into` ("<id>/<id>").
 */
const madeFolders = new Map<string, Promise<string>>();
function encryptedFolders(c: PlaceCrypt, into: string, folder: string): Promise<string> {
  const parts = folder.split("/").filter(Boolean);
  if (!parts.length) return Promise.resolve("");
  const key = `${c.place}\0${into}\0${parts.join("/")}`;
  let made = madeFolders.get(key);
  if (!made) {
    made = (async () => {
      const parent = await encryptedFolders(c, into, parts.slice(0, -1).join("/"));
      const name = parts.at(-1) as string;
      if (!parent && into === path) {
        // "All files" has no folders to look at.
        const list = view === "all" ? await listFolder(c.place, into) : (entries ?? []);
        await reveal(list.map((e) => e.encrypted));
        const there = list.find(
          (e) => e.dir && e.encrypted && !e.extra && details(e)?.name === name,
        );
        if (there) return there.name;
      }
      const line = await c.seal(
        newId(),
        { name, type: "", size: 0, modified: new Date().toISOString() },
        true,
      );
      const at = [into, parent].filter(Boolean).join("/");
      const res = await post<{ path: string }>(`/api/files/${c.place}/folder`, {
        path: at,
        name: line.id,
        encrypted: line,
      });
      return res.path.split("/").at(-1) === line.id
        ? [parent, line.id].filter(Boolean).join("/")
        : "";
    })();
    madeFolders.set(key, made);
    made.catch(() => madeFolders.delete(key));
  }
  return made;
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
    // The rule may be the place's own folder: "".
    if (encryption?.rule !== null && encryption?.rule !== undefined) {
      if (!crypt) return;
      const line = await crypt.seal(
        newId(),
        { name: newFolder.trim(), type: "", size: 0, modified: new Date().toISOString() },
        true,
      );
      await post(`/api/files/${place.id}/folder`, { path, name: line.id, encrypted: line });
    } else await post(`/api/files/${place.id}/folder`, { path, name: newFolder.trim() });
    making = false;
    newFolder = "";
    await refresh();
  } catch (e) {
    error = (e as Error).message;
  }
}

async function rename() {
  if (!place || !renaming) return;
  try {
    const e = renaming;
    if (e.encrypted) {
      // The new name is sealed here; the name on disk (its id) stays.
      const d = await unlocked(e);
      if (!d || !crypt) return;
      const line = await crypt.seal(e.encrypted.id, { ...d, name: newName.trim() }, e.dir);
      await post(`/api/files/${place.id}/names`, { path: parentOf(e.path), lines: [line] });
    } else await post(`/api/files/${place.id}/move`, { path: renaming.path, name: newName.trim() });
    renaming = undefined;
    await refresh();
  } catch (e) {
    error = (e as Error).message;
  }
}

// ---------- encrypting and decrypting ----------

/** Uploads a File (or an encrypted one) into a folder of the place; answers its path. */
async function putFile(
  placeId: number,
  into: string,
  source: UploadSource,
  extra: Record<string, unknown> = {},
  line?: NameLine,
): Promise<string> {
  let info = await createUpload(source);
  info = await upload(source, info, () => {});
  const res = await post<{ paths: string[] }>(`/api/files/${placeId}/upload`, {
    path: into,
    uploads: [info.id],
    ...(line ? { encrypted: { [info.id]: line } } : {}),
    ...extra,
  });
  return res.paths[0] ?? "";
}

/**
 * Encrypts a plain file or folder (with everything in it) where it is: the encrypted copy is
 * written first, then the plain one is removed for good (the bin would keep it plain).
 */
async function encryptItem(e: Entry) {
  if (!place || !crypt || e.encrypted) return;
  const c = crypt;
  const id = place.id;
  error = "";
  try {
    await c.encryptFor();
    const one = async (item: Entry, into: string): Promise<void> => {
      working = `Encrypting ${item.name}…`;
      if (item.dir) {
        const line = await c.seal(
          // The same thing still: folders that show it go by its id.
          item.id ?? newId(),
          {
            name: item.name,
            type: "",
            size: 0,
            modified: item.modified,
            ...(item.labels?.length ? { labels: item.labels } : {}),
          },
          true,
        );
        const made = await post<{ path: string }>(`/api/files/${id}/folder`, {
          path: into,
          name: line.id,
          encrypted: line,
          instead: item.path,
        });
        if (item.hidden) await post(`/api/files/${id}/hidden`, { path: made.path, hidden: true });
        for (const child of await listFolder(id, item.path))
          await (child.extra ? showIn(id, child, made.path) : one(child, made.path));
      } else if (!item.encrypted) {
        const res = await fetch(`/api/files/${id}/file${qs({ path: item.path })}`);
        if (!res.ok) throw new Error(`${item.name} can't be read`);
        const file = new File([await res.blob()], item.name, {
          type: typeOf(item.name),
          lastModified: Date.parse(item.modified),
        });
        const sealed = await c.encryptFile(file, item.labels, item.id);
        await putFile(id, into, sealed.source, { instead: item.path }, sealed.line);
      } else {
        // Encrypted already (inside a folder being encrypted): moved along as it is.
        await post(`/api/files/${id}/move`, { path: item.path, to: into, name: item.name });
        return;
      }
      await del(`/api/files/${id}/item${qs({ path: item.path, forever: "1" })}`);
    };
    await one(e, parentOf(e.path));
  } catch (err) {
    error = `Not everything was encrypted: ${(err as Error).message}`;
  } finally {
    working = undefined;
    await refresh();
  }
}

/** Decrypts an encrypted file or folder where it is (the encrypted one goes for good). */
async function decryptItem(e: Entry) {
  if (!place || !crypt || !e.encrypted) return;
  if (!(await unlocked(e))) return;
  const c = crypt;
  const id = place.id;
  error = "";
  try {
    const one = async (item: Entry, into: string): Promise<void> => {
      if (item.encrypted) await reveal([item.encrypted]);
      const d = details(item);
      if (item.encrypted && !d) throw new Error("an item doesn't open with your key");
      const name = d?.name ?? item.name;
      working = `Decrypting ${name}…`;
      if (item.dir) {
        const made = await post<{ path: string }>(`/api/files/${id}/folder`, {
          path: into,
          name,
          instead: item.path,
        }).catch(async () =>
          post<{ path: string }>(`/api/files/${id}/folder`, {
            path: into,
            name: `${name} (decrypted)`,
            instead: item.path,
          }),
        );
        if (d?.labels?.length)
          await post(`/api/files/${id}/labels`, { paths: [made.path], add: d.labels });
        if (item.hidden) await post(`/api/files/${id}/hidden`, { path: made.path, hidden: true });
        for (const child of await listFolder(id, item.path))
          await (child.extra ? showIn(id, child, made.path) : one(child, made.path));
      } else if (item.encrypted && d) {
        const plain = await c.bytes(item.path);
        const file = new File([plain], name, {
          type: d.type,
          lastModified: Date.parse(d.modified) || Date.now(),
        });
        await putFile(id, into, file, {
          plain: true,
          labels: d.labels ?? [],
          instead: item.path,
        });
      } else {
        await post(`/api/files/${id}/move`, { path: item.path, to: into, name: item.name });
        return;
      }
      await del(`/api/files/${id}/item${qs({ path: item.path, forever: "1" })}`);
    };
    await one(e, parentOf(e.path));
  } catch (err) {
    error = `Not everything was decrypted: ${(err as Error).message}`;
  } finally {
    working = undefined;
    await refresh();
  }
}

/** Turns this folder's rule on or off. */
async function setRule(on: boolean) {
  if (!place) return;
  error = "";
  try {
    const res = await post<{ encryption: Encryption }>(`/api/files/${place.id}/encryption`, {
      path,
      on,
    });
    encryption = res.encryption;
  } catch (err) {
    error = (err as Error).message;
  }
}

/** Encrypts the plain things in this folder, where they are; for a whole place the loose ones too. */
async function encryptHere() {
  confirmAll = false;
  encryptionOpen = false;
  if (!place) return;
  let list = entries ?? [];
  if (wholePlace && !path)
    try {
      const res = await get<{ entries: Entry[] }>(`/api/files/${place.id}/loose`);
      list = [...list.filter((e) => e.dir), ...res.entries];
    } catch (e) {
      error = (e as Error).message;
      return;
    }
  for (const e of list.filter((x) => !x.encrypted && !x.extra)) await encryptItem(e);
}

/** Of the folder; "All files" is none. */
const inFolder = $derived(view === "all" ? [] : (entries ?? []).filter((e) => !e.extra));
const plainHere = $derived(
  inFolder.filter((e) => !e.encrypted && !(loose && !e.dir)).length + loose,
);
const encryptedHere = $derived(inFolder.filter((e) => e.encrypted).length);
/** The folder (or the one above) encrypts what comes in, or something here is encrypted. */
const anyEncrypted = $derived(
  (encryption?.rule !== null && encryption?.rule !== undefined) || encryptedHere > 0,
);
const folderTitle = $derived(
  crumbs.length ? crumbLabel(crumbs.at(-1) as string, crumbs.length - 1) : (place?.name ?? ""),
);

// ---------- labels ----------

const canLabel = $derived(writable && place?.kind !== "photos");
/** What labels are being chosen for. */
let labelling: Entry[] | undefined = $state();
let knownLabels: string[] = $state([]);

async function startLabels(list: Entry[]) {
  if (!place || !list.length) return;
  for (const e of list) if (e.encrypted && !(await unlocked(e))) return;
  error = "";
  // At once with those in sight; the place's others follow.
  knownLabels =
    view === "all"
      ? allLabels.map((l) => l.name)
      : countLabels([], inFolder.map(labelsOf)).map((l) => l.name);
  labelling = list;
  if (view === "all" || !wholePlace) return;
  const id = place.id;
  const got = await get<{ labels: LabelCount[] }>(`/api/files/${id}/labels`).catch(() => undefined);
  if (got && labelling === list)
    knownLabels = countLabels(got.labels, inFolder.filter((e) => e.encrypted).map(labelsOf)).map(
      (l) => l.name,
    );
}

/** Writes them: beside plain things, sealed with the name of encrypted ones. */
async function saveLabels(list: Entry[], add: string[], remove: string[]): Promise<boolean> {
  if (!place || !crypt) return false;
  const id = place.id;
  try {
    const plain = list.filter((e) => !e.encrypted).map((e) => e.path);
    if (plain.length) await post(`/api/files/${id}/labels`, { paths: plain, add, remove });
    const lines = new Map<string, NameLine[]>();
    for (const e of list) {
      if (!e.encrypted) continue;
      const d = details(e);
      if (!d) throw new Error("an item doesn't open with your key");
      const gone = new Set(remove.map((l) => l.toLowerCase()));
      const labels = countLabels(
        [],
        [(d.labels ?? []).filter((l) => !gone.has(l.toLowerCase())), add],
      );
      const { labels: _, ...rest } = d;
      const line = await crypt.seal(
        e.encrypted.id,
        labels.length ? { ...rest, labels: labels.map((l) => l.name) } : rest,
        e.dir,
      );
      const folder = parentOf(e.path);
      lines.set(folder, [...(lines.get(folder) ?? []), line]);
    }
    for (const [folder, all] of lines)
      for (let i = 0; i < all.length; i += 1000)
        await post(`/api/files/${id}/names`, { path: folder, lines: all.slice(i, i + 1000) });
    choosing = false;
    chosen = [];
    await refresh();
    return true;
  } catch (err) {
    error = (err as Error).message;
    return false;
  }
}

/** Keeps a folder out of "All files", or shows it there again. */
async function setHidden(e: Entry, hidden: boolean) {
  if (!place) return;
  try {
    await post(`/api/files/${place.id}/hidden`, { path: e.path, hidden });
    await refresh();
  } catch (err) {
    error = (err as Error).message;
  }
}

// ---------- moving ----------

const parentOf = (p: string) => p.split("/").slice(0, -1).join("/");
/** Not where it is already, a folder not into itself, and a file not beside the folders. */
const canMove = (e: Entry | undefined, to: string) =>
  !!e &&
  to !== parentOf(e.path) &&
  to !== e.path &&
  !to.startsWith(`${e.path}/`) &&
  !(wholePlace && !to && !e.dir);

async function move(list: Entry[], to: string) {
  if (!place) return;
  const id = place.id;
  moving = undefined;
  try {
    for (const e of list) {
      if (!canMove(e, to)) continue;
      // What this folder only shows stays where it is; another folder shows it instead.
      if (e.extra) {
        await post(`/api/files/${id}/places`, { paths: [e.path], to });
        await post(`/api/files/${id}/unplace`, { folder: path, ids: [e.id] });
      } else await post(`/api/files/${id}/move`, { path: e.path, to, name: e.name });
    }
    choosing = false;
    chosen = [];
  } catch (err) {
    error = (err as Error).message;
  }
  await refresh();
}

/** Shows something in another folder too, as far as it can be. */
const showIn = (id: number, e: Entry, to: string) =>
  post(`/api/files/${id}/places`, { paths: [e.path], to }).catch(() => {});

/** Shows things in the folder `to` too; they stay where they are. */
async function addTo(list: Entry[], to: string, where: string) {
  if (!place) return;
  const id = place.id;
  moving = undefined;
  error = "";
  let problem = "";
  try {
    await post(`/api/files/${id}/places`, { paths: list.map((e) => e.path), to });
    const what = list.length === 1 && list[0] ? label(list[0]) : plural(list.length, "thing");
    note = undefined;
    if (to !== path) tell(what, `${list.length === 1 ? "is" : "are"} in ${where} too.`);
    choosing = false;
    chosen = [];
  } catch (err) {
    problem = (err as Error).message;
  }
  await refresh();
  if (problem) error = problem;
}

/** Takes things out of this folder, which only shows them; they stay where they really are. */
async function takeOut(list: Entry[]) {
  if (!place || !list.length) return;
  const id = place.id;
  const folder = path;
  try {
    await post(`/api/files/${id}/unplace`, { folder, ids: list.map((e) => e.id) });
    const what = list.length === 1 && list[0] ? label(list[0]) : plural(list.length, "thing");
    tell(what, "isn't in this folder any more.", "Undo", async () => {
      for (const e of list) await showIn(id, e, folder);
      if (id === place?.id) await refresh();
    });
  } catch (err) {
    error = (err as Error).message;
  }
  await refresh();
}

function startMove(list: Entry[]) {
  error = "";
  moving = list;
}

interface Moved {
  from: string;
  to: string;
  encrypted?: NameLine;
  labels?: string[];
}
type Release = { apart?: boolean; label?: string };
/** Released things others see only by a folder that is shared: asked about first. */
let asking: { list: Entry[]; options: Release; shared: string[] } | undefined = $state();

/** Takes things out of their folders: they are loose then ("Unsorted"). */
async function release(list: Entry[], options: Release = {}, sure = false) {
  if (!place) return;
  const id = place.id;
  moving = undefined;
  asking = undefined;
  error = "";
  await takeOut(list.filter((e) => e.extra));
  list = list.filter((e) => !e.extra);
  // Together, a loose one stays as it is; taken apart, it isn't one any more.
  const some = options.apart ? list : list.filter((e) => !isLoose(e) || !shelfLength(e.path));
  if (!some.length) return;
  let problem = "";
  try {
    const res = await post<{ moved: Moved[]; shared?: string[] }>(`/api/files/${id}/release`, {
      paths: some.map((e) => e.path),
      ...options,
      sure,
    });
    if (res.shared) {
      asking = { list, options, shared: res.shared };
      return;
    }
    const paths = res.moved.map((m) => m.to);
    const what = some.length === 1 && some[0] ? label(some[0]) : plural(some.length, "thing");
    if (paths.length)
      tell(
        what,
        options.apart ? "is taken apart, in Unsorted." : "is in Unsorted now.",
        "Undo",
        () => putBack(id, { paths }),
      );
    problem = await sealLabels(id, res.moved);
    choosing = false;
    chosen = [];
  } catch (err) {
    problem = (err as Error).message;
  }
  await refresh();
  if (problem) error = problem;
}

/** Encrypted files taken out of labelled folders get their labels here: only the app can. */
async function sealLabels(id: number, moved: Moved[]): Promise<string> {
  const list = moved.filter((m) => m.encrypted && m.labels?.length);
  if (!list.length || !crypt) return "";
  if (seal.locked && !(await requireUnlock())) return "Encrypted files didn't get the labels.";
  await reveal(list.map((m) => m.encrypted));
  for (const m of list) {
    const d = details(m);
    if (!d || !m.encrypted) return "Encrypted files didn't get the labels.";
    const labels = distinct([...(d.labels ?? []), ...(m.labels ?? [])]);
    const line = await crypt.seal(m.encrypted.id, { ...d, labels }, false);
    await post(`/api/files/${id}/names`, { path: parentOf(m.to), lines: [line] });
  }
  return "";
}

/** Puts loose things back where they were released from; offers the others from there too. */
async function putBack(id: number, what: { paths: string[] } | { folder: string }) {
  moving = undefined;
  error = "";
  let problem = "";
  try {
    const { moved } = await post<{ moved: Moved[] }>(`/api/files/${id}/putback`, what);
    choosing = false;
    chosen = [];
    const gone = new Set(moved.map((m) => m.from));
    const from = (view === "loose" ? (entries ?? []) : []).filter((e) => gone.has(e.path));
    const top = from.length === 1 ? from[0]?.from?.split("/").slice(0, -1)[0] : undefined;
    const others = (entries ?? []).filter(
      (e) => top && !gone.has(e.path) && e.from?.startsWith(`${top}/`),
    ).length;
    if (top && others)
      tell(plural(others, "more"), `came from ${whence(top)}.`, "Put back too", () =>
        putBack(id, { folder: top }),
      );
  } catch (err) {
    problem = (err as Error).message;
  }
  if (id === place?.id) await refresh();
  if (problem) error = problem;
}

/** Moves files lying at the top of the place to where loose ones are kept. */
async function tidyUp() {
  if (!place) return;
  try {
    await post(`/api/files/${place.id}/tidy`);
    await refresh();
  } catch (err) {
    error = (err as Error).message;
  }
}

/** Folders to name: the first two, and how many more. */
const foldersText = (list: string[]) =>
  list
    .slice(0, 2)
    .map((f) => whence(f).split("/").at(-1) || place?.name || "")
    .join(", ") + (list.length > 2 ? ` and ${list.length - 2} more` : "");

/** A path to show of where something was; the names of encrypted folders aren't known here. */
const whence = (from: string) =>
  from
    .split("/")
    .slice(shelfLength(from))
    .map((c) => (/^[a-z2-7]{26}$/.test(c) ? "encrypted folder" : c))
    .join("/");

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
    move([e], to);
  },
});
/** What `over` is while something is dragged over Unsorted. */
const UNSORTED = "\0unsorted";
const canRelease = (e: Entry | undefined) => wholePlace && !!e && !shelfLength(e.path);
const dropLoose = {
  ondragover: (ev: DragEvent) => {
    if (!canRelease(dragged)) return;
    ev.preventDefault();
    over = UNSORTED;
  },
  ondragleave: () => {
    if (over === UNSORTED) over = undefined;
  },
  ondrop: (ev: DragEvent) => {
    const e = dragged;
    if (!e || !canRelease(e)) return;
    ev.preventDefault();
    ev.stopPropagation();
    over = undefined;
    release([e]);
  },
};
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
  encrypted?: NameLine;
}
interface Bin {
  items: BinItem[];
  bytes: number;
  days: number;
  /** Whose quota the bin counts towards: "yours", the owner's username, or nobody's. */
  quota: string | null;
}

/** What was just done, and what can be done about it. */
let note: { what: string; text: string; act?: string; run?: () => void } | undefined = $state();
function tell(what: string, text: string, act?: string, run?: () => void) {
  clearTimeout(noteTimer);
  note = { what, text, ...(act && run ? { act, run } : {}) };
  noteTimer = setTimeout(() => (note = undefined), 10_000);
}
let noteTimer: ReturnType<typeof setTimeout> | undefined;
let binOpen = $state(false);
let bin: Bin | undefined = $state();
/** An item's id, or "all", waiting for a yes before it goes for good. */
let confirming: string | undefined = $state();
let binError = $state("");

/** Deleting moves to the place's bin at once; a note offers to take it back. */
async function remove(e: Entry) {
  if (!place) return;
  if (e.extra) return takeOut([e]);
  const id = place.id;
  try {
    const res = await del<{ item: BinItem; also?: string[] }>(
      `/api/files/${id}/item${qs({ path: e.path })}`,
    );
    const also = res.also?.length ? `, and gone from ${foldersText(res.also)} too` : "";
    tell(label(res.item), `is in the bin${also}.`, "Undo", () => takeBack(id, res.item));
    await refresh();
  } catch (err) {
    error = (err as Error).message;
  }
}

async function takeBack(id: number, item: BinItem) {
  try {
    await post(`/api/files/${id}/bin/${encodeURIComponent(item.id)}/restore`);
    if (id === place?.id) await refresh();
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

<!-- ← and → are the preview's stage's (MediaStage). -->
<svelte:window onkeydown={(e) => preview && e.key === "Escape" && shut()} />

<div
  class="page"
  role="region"
  aria-label="Files"
  ondragenter={(e) => { if (outside(e)) { e.preventDefault(); dragging++; } }}
  ondragover={(e) => { if (outside(e)) e.preventDefault(); }}
  ondragleave={(e) => { if (outside(e)) dragging = Math.max(0, dragging - 1); }}
  ondrop={onDrop}
>
  <section class="main">
    <header class="head">
      <div class="titles">
        <nav class="crumbs" aria-label="Folder">
          <button class="crumb" class:over={over === ""} onclick={() => navigate(at(""))} {...dropOn("")}>{place?.name ?? "Files"}</button>
          {#if wholePlace && (view === "loose" || shelfLength(path))}<Icon name="right" size={14} /><button class="crumb" class:over={over === UNSORTED} onclick={() => navigate(looseUrl)} {...dropLoose}>Unsorted</button>{/if}
          {#each crumbs as c, i (i)}
            {#if i >= (wholePlace ? shelfLength(path) : 0)}
            <Icon name="right" size={14} />
            {@const to = crumbs.slice(0, i + 1).join("/")}
            <button class="crumb" class:over={over === to} onclick={() => navigate(at(to))} {...dropOn(to)}>{#if crumbLines[i]}<Icon name={seal.locked ? "lock" : "unlock"} size={13} />{/if}{crumbLabel(c, i)}</button>
            {/if}
          {/each}
        </nav>
        <p class="subtitle">
          {#if !entries}&nbsp;{:else if view === "all"}{plural(plainTotal + sealedShown.length, "file")}{#if stillReading} · still reading the folders…{/if}{:else if view === "loose"}{plural(shown.length, "thing")} in no folder{:else}{plural(shown.length + (loose ? 1 : 0), "item")}{/if}
          {#if view === "all" && seal.locked && sealedFiles.length && narrowed(filter)}· <button class="link" onclick={() => requireUnlock()}>unlock</button> to look through {plural(sealedFiles.length, "encrypted file")} too{/if}
          {#if place?.by}· shared by {place.by}{/if}
        {#if place?.kind === "photos" && writable}· Photos picks up what you change here{/if}
          {#if place && !writable}· {editable ? "you can edit it" : "you can look, not change"}{/if}
          {#if encryption?.rule !== null && encryption?.rule !== undefined}
            · <span class="locked"><Icon name="lock" size={13} /> encrypts what comes in</span>
          {:else if encryptedHere}
            · <span class="locked"><Icon name="lock" size={13} /> {count(encryptedHere)} encrypted</span>
          {/if}
        </p>
      </div>
      <div class="controls">
        {#if (places?.length ?? 0) > 1}
          <select class="select place" value={place?.id} onchange={(e) => navigate(`/files/${(e.currentTarget as HTMLSelectElement).value}`)} aria-label="Folder to show">
            {#each places?.filter((p) => p.kind !== "shared") ?? [] as p (p.id)}<option value={p.id}>{p.name}{p.writable ? "" : " (view only)"}</option>{/each}
            {#if places?.some((p) => p.kind === "shared")}
              <optgroup label="Shared with me">
                {#each places.filter((p) => p.kind === "shared") as p (p.id)}<option value={p.id}>{p.name}{p.by ? ` · ${p.by}` : ""}{p.writable ? "" : " (view only)"}</option>{/each}
              </optgroup>
            {/if}
          </select>
        {/if}
        {#if wholePlace}
          <div class="tabs" role="tablist" aria-label="Show">
            <button role="tab" aria-selected={view === "all"} onclick={() => navigate(allUrl())}>All files</button>
            <button role="tab" aria-selected={view !== "all"} onclick={() => navigate(at(""))}>Folders</button>
          </div>
        {/if}
        <div class="tabs" role="tablist" aria-label="View">
          <button role="tab" aria-selected={!grid} aria-label="List" title="List" onclick={() => { grid = false; save("allod.files.grid", "0"); }}><Icon name="file" size={16} /></button>
          <button role="tab" aria-selected={grid} aria-label="Grid" title="Grid" onclick={() => { grid = true; save("allod.files.grid", "1"); }}><Icon name="image" size={16} /></button>
        </div>
        {#if shown.length && !choosing}
          <button class="icon-btn" onclick={() => (choosing = true)} aria-label="Choose" title="Choose (to label, download or delete several)"><Icon name="check" size={17} /></button>
        {/if}
        {#if entries?.length && view !== "all" && !choosing}
          <button class="icon-btn" disabled={zipping} onclick={() => downloadMany(view === "loose" ? shown : (entries ?? []))} aria-label="Download all as a zip" title={zipping ? "Making the zip…" : "Download all as a zip"}><Icon name="download" size={17} /></button>
        {/if}
        {#if view === "folders" && encryption?.available && (writable || anyEncrypted)}
          <button class="icon-btn" onclick={() => { confirmAll = false; encryptionOpen = true; }} aria-label="Encryption" title="Encryption"><Icon name={anyEncrypted ? "lock" : "unlock"} size={17} /></button>
        {/if}
        {#if writable && place?.kind !== "shared"}
          <button class="icon-btn" onclick={openBin} aria-label="Bin" title="Bin: what was deleted here, for 30 days"><Icon name="trash" size={17} /></button>
        {/if}
        {#if writable}
          {#if view === "folders"}<button class="btn ghost small" onclick={() => { newFolder = ""; making = true; }}><Icon name="plus" size={16} /> New folder</button>{/if}
          <label class="btn small">
            <input class="sr-only" type="file" multiple onchange={(e) => { const i = e.currentTarget as HTMLInputElement; if (i.files) add(pickedFiles(i.files)); i.value = ""; }} />
            <Icon name="upload" size={16} /> Add files
          </label>
          <label class="btn ghost small">
            <input class="sr-only" type="file" webkitdirectory onchange={(e) => { const i = e.currentTarget as HTMLInputElement; if (i.files) add(pickedFiles(i.files)); i.value = ""; }} />
            <Icon name="folder" size={16} /> Add a folder
          </label>
        {/if}
      </div>
    </header>

    {#if choosing}
      <div class="choosebar on">
        {#if choosing}
          <strong>{plural(chosen.length, "thing")} chosen</strong>
          <button class="btn quiet small" onclick={() => (chosen = chosen.length === shown.length ? [] : shown.map((e) => e.path))}>{chosen.length === shown.length ? "None" : "All"}</button>
          <span class="grow"></span>
          <button class="btn ghost small" onclick={() => { choosing = false; chosen = []; }}>Cancel</button>
          {#if writable}<button class="btn ghost small" disabled={!chosen.length} onclick={() => startMove(shown.filter((e) => chosen.includes(e.path)))}><Icon name="move" size={16} /> Move…</button>{/if}
          {#if canLabel}<button class="btn ghost small" disabled={!chosen.length} onclick={() => startLabels(shown.filter((e) => chosen.includes(e.path)))}><Icon name="tag" size={16} /> Labels</button>{/if}
          {#if writable}<button class="btn ghost small" disabled={!chosen.length} onclick={removeChosen}><Icon name="trash" size={16} /> Delete</button>{/if}
          <button class="btn small" disabled={!chosen.length || zipping} onclick={() => downloadMany(shown.filter((e) => chosen.includes(e.path)))}><Icon name="download" size={16} /> {zipping ? "Making the zip…" : "Download"}</button>
        {/if}
      </div>
    {/if}
    {#if error}<p class="error-box">{error}</p>{/if}
    {#if working}<p class="working" role="status"><Icon name="lock" size={15} /> {working}</p>{/if}

    {#if view === "all" && entries}
      <AllBar bind:words bind:kind bind:sort labels={allLabels} {wanted} onLabel={toggleLabel} />
    {/if}

    {#if view === "loose" && writable && looseCount.top}
      <p class="tidy">
        <span>{plural(looseCount.top, "file")} {looseCount.top === 1 ? "lies" : "lie"} at the top of {place?.name} on disk. Tidying up moves {looseCount.top === 1 ? "it" : "them"} into the folder {LOOSE_FOLDER}, by month.</span>
        <button class="btn ghost small" onclick={tidyUp}>Tidy up</button>
      </p>
    {/if}

    {#if places?.length === 0}
      {#if !error}<Empty mark="/brand/apps/files.svg" title="No folders for you yet">Ask an admin to give you one.</Empty>{/if}
    {:else if entries === undefined}
      <div class="skeleton" style="height: 200px; border-radius: 16px"></div>
    {:else if view === "all" && !shown.length && !error && (narrowed(filter) || stillReading)}
      <p class="muted">{stillReading ? "Reading the folders…" : "No files like that."}</p>
    {:else if view === "loose" && !shown.length && !error}
      <Empty mark="/brand/apps/files.svg" title="Nothing here">Files added without a folder show here, and what you take out of its folder.</Empty>
    {:else if !shown.length && !loose && !error}
      <Empty mark="/brand/apps/files.svg" title={crumbs.length ? "This folder is empty" : "Nothing here yet"}>
        {#if writable}Drop files or whole folders anywhere on this page; they keep their names and folders.{:else}There is nothing in this folder.{/if}
      </Empty>
    {:else if grid}
      <ul class="grid">
        {#if loose && !choosing}
          <li class="tile" class:over={over === UNSORTED} {...dropLoose}>
            <button class="open" onclick={() => navigate(looseUrl)} title="Files in no folder">
              <span class="pic"><Icon name="inbox" size={34} /></span>
              <span class="name">Unsorted <small class="muted">{count(loose)}</small></span>
            </button>
          </li>
        {/if}
        {#each shown as e (e.path)}
          <li class="tile" class:over={over === e.path} class:picked={choosing && chosen.includes(e.path)} draggable={writable && !choosing} ondragstart={(ev) => dragStart(ev, e)} ondragend={dragEnd} {...e.dir ? dropOn(e.path) : {}}>
            <button class="open" onclick={() => (choosing ? toggle(e) : open(e))} title={label(e)}>
              <span class="pic">
                {#if e.encrypted && !e.dir && decryptsOnServer() && details(e)?.type.startsWith("image/")}
                  <img src="{thumbUrl(e)}&decrypt=1" alt="" loading="lazy" onerror={(ev) => ((ev.currentTarget as HTMLImageElement).style.visibility = "hidden")} />
                  <span class="badge"><Icon name="unlock" size={14} /></span>
                {:else if e.encrypted}
                  <Icon name={e.dir ? "folder" : "file"} size={34} />
                  <span class="badge"><Icon name={details(e) ? "unlock" : "lock"} size={14} /></span>
                {:else if isImage(e) || isVideo(e)}
                  <img src={thumbUrl(e)} alt="" loading="lazy" onerror={(ev) => ((ev.currentTarget as HTMLImageElement).style.visibility = "hidden")} />
                {:else}
                  <Icon name={e.dir ? "folder" : "file"} size={34} />
                {/if}
              </span>
              <span class="name">{label(e)}</span>
            </button>
          </li>
        {/each}
      </ul>
    {:else}
      <ul class="list">
        {#if loose && !choosing}
          <li class="row" class:over={over === UNSORTED} {...dropLoose}>
            <button class="open" onclick={() => navigate(looseUrl)} title="Files in no folder">
              <span class="ico"><Icon name="inbox" size={20} /></span>
              <span class="name">Unsorted</span>
              <small class="muted">{plural(loose, "thing")} in no folder</small>
            </button>
          </li>
        {/if}
        {#each shown as e (e.path)}
          <li class="row" class:over={over === e.path} class:picked={choosing && chosen.includes(e.path)} draggable={writable && !choosing} ondragstart={(ev) => dragStart(ev, e)} ondragend={dragEnd} {...e.dir ? dropOn(e.path) : {}}>
            {#if choosing}<input class="pick" type="checkbox" checked={chosen.includes(e.path)} onchange={() => toggle(e)} aria-label="Choose {label(e)}" />{/if}
            <button class="open" onclick={() => (choosing ? toggle(e) : open(e))}>
              <span class="ico">
                {#if e.encrypted && !e.dir && decryptsOnServer() && details(e)?.type.startsWith("image/")}
                  <img src="{thumbUrl(e)}&decrypt=1" alt="" loading="lazy" onerror={(ev) => ((ev.currentTarget as HTMLImageElement).style.visibility = "hidden")} />
                {:else if !e.encrypted && (isImage(e) || isVideo(e))}
                  <img src={thumbUrl(e)} alt="" loading="lazy" onerror={(ev) => ((ev.currentTarget as HTMLImageElement).style.visibility = "hidden")} />
                {:else}
                  <Icon name={e.dir ? "folder" : "file"} size={20} />
                {/if}
              </span>
              <span class="name" class:sealed={e.encrypted && !details(e)} title={label(e)}>
                {#if e.encrypted}<span class="lock" title={details(e) ? "Encrypted; unlocked on this device" : "Encrypted"}><Icon name={details(e) ? "unlock" : "lock"} size={13} /></span>{/if}
                {label(e)}{#if e.extra}<span class="shown" title="It is in {whence(parentOf(e.path)) || place?.name}; this folder shows it too"><Icon name="shown" size={14} /></span>{/if}
              </span>
            </button>
            {@render about(e)}
            <small class="meta">{e.dir ? "" : bytes(sizeOf(e))}</small>
            <small class="meta when">{when(view === "all" && sort === "added" ? (e.added ?? e.modified) : changedOf(e))}</small>
            <span class="acts">
              {#if e.dir}
                <button class="icon-btn" aria-label="Download {label(e)} as a zip" title="Download as a zip" disabled={zipping} onclick={() => downloadMany([e])}><Icon name="download" size={17} /></button>
              {:else if e.encrypted}
                <button class="icon-btn" aria-label="Download {label(e)}" title="Download (decrypted on this device)" onclick={() => downloadEncrypted(e)}><Icon name="download" size={17} /></button>
              {:else}
                <a class="icon-btn" href={fileUrl(e, true)} download aria-label="Download {e.name}" title="Download"><Icon name="download" size={17} /></a>
              {/if}
              {#if writable}
                {#if canLabel}
                  <button class="icon-btn wide" aria-label="Labels of {label(e)}" title="Labels" onclick={() => startLabels([e])}><Icon name="tag" size={17} /></button>
                {/if}
                {#if wholePlace && e.dir}
                  <button class="icon-btn wide" aria-label="{e.hidden ? 'Show' : 'Keep'} {label(e)} {e.hidden ? 'in' : 'out of'} All files" title={e.hidden ? "Show its files in All files again" : "Keep its files out of All files"} onclick={() => setHidden(e, !e.hidden)}><Icon name={e.hidden ? "eyeOff" : "eye"} size={17} /></button>
                {/if}
                {#if encryption?.available && seal.setUp}
                  {#if e.encrypted}
                    <button class="icon-btn wide" aria-label="Decrypt {label(e)}" title="Decrypt: keep it plain here" onclick={() => decryptItem(e)} disabled={!!working}><Icon name="unlock" size={17} /></button>
                  {:else}
                    <button class="icon-btn wide" aria-label="Encrypt {e.name}" title="Encrypt it here" onclick={() => encryptItem(e)} disabled={!!working}><Icon name="lock" size={17} /></button>
                  {/if}
                {/if}
                {#if place?.kind === "files" && !e.encrypted}
                  <button class="icon-btn wide" aria-label="Share {e.name}" title="Share" onclick={() => (linking = e)}><Icon name="link" size={17} /></button>
                {/if}
                <button class="icon-btn" aria-label="Rename {label(e)}" title="Rename" onclick={async () => { if (e.encrypted && !(await unlocked(e))) return; renaming = e; newName = label(e); }}><Icon name="edit" size={17} /></button>
                <button class="icon-btn wide" aria-label="Move {label(e)}" title="Move to…" onclick={() => startMove([e])}><Icon name="move" size={17} /></button>
                <button class="icon-btn wide" aria-label="{e.extra ? 'Take out of this folder:' : 'Delete'} {label(e)}" title={e.extra ? "Take out of this folder (it stays where it is)" : "Delete (to the bin)"} onclick={() => remove(e)}><Icon name={e.extra ? "close" : "trash"} size={17} /></button>
                <button class="icon-btn narrow" aria-label="More for {label(e)}" title="More" onclick={() => (acting = e)}><Icon name="more" size={17} /></button>
              {/if}
            </span>
          </li>
        {/each}
      </ul>
    {/if}
    {#if more && entries}
      <p class="more" use:nearEnd>
        <button class="btn ghost small" disabled={loadingMore} onclick={loadMore}>{loadingMore ? "Loading…" : "Show more"}</button>
      </p>
    {/if}
  </section>

  {#if dragging > 0}
    <div class="dropping" aria-hidden="true">
      <Icon name="upload" size={34} />
      <strong>Drop to add to {crumbs.length ? crumbLabel(crumbs.at(-1) as string, crumbs.length - 1) : place?.name}{encryption?.rule !== null && encryption?.rule !== undefined ? ", encrypted" : ""}</strong>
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

  {#if note}
    {@const n = note}
    <div class="card toast" role="status">
      <span><strong>{n.what}</strong> {n.text}</span>
      {#if n.act}<button class="btn quiet small" onclick={() => { const { run } = n; note = undefined; run?.(); }}><Icon name="undo" size={16} /> {n.act}</button>{/if}
      <button class="icon-btn" aria-label="Close" onclick={() => (note = undefined)}><Icon name="close" size={16} /></button>
    </div>
  {/if}
</div>

{#if reading}
  {@const doc = reading}
  {@const previous = beside(-1)}
  {@const next = beside(1)}
  {#key doc.path}
  <DocumentView {...previous ? { onPrevious: () => step(-1) } : {}} {...next ? { onNext: () => step(1) } : {}} name={label(doc)} page={docPage(doc)} download={doc.encrypted ? `${fileUrl(doc)}&decrypt=1&download=1` : fileUrl(doc, true)} unlock={unlockDoc(doc)} edit={editable && !doc.encrypted} {...(writable && doc.encrypted) || (editable && !doc.encrypted && /\.pdf$/i.test(doc.name)) ? { save: saveDoc(doc) } : {}} {...writable && place?.kind === "files" && !doc.encrypted ? { onShare: () => (linking = doc) } : {}} onClose={shut} />
  {/key}
{/if}

{#if preview}
  {@const shown = preview}
  <div class="preview" role="dialog" aria-modal="true" aria-label={label(shown)}>
    <header>
      <strong>{label(shown)}</strong>
      {#if shown.encrypted}
        <button class="icon-btn" aria-label="Download" onclick={() => downloadEncrypted(shown)}><Icon name="download" /></button>
      {:else}
        <a class="icon-btn" href={fileUrl(shown, true)} download aria-label="Download"><Icon name="download" /></a>
      {/if}
      <button class="icon-btn" aria-label="Close (Esc)" bind:this={previewClose} onclick={shut}><Icon name="close" /></button>
    </header>
    <MediaStage
      media={isVideo(shown)
        ? { kind: "video", src: shown.encrypted ? previewSrc : fileUrl(shown) }
        : {
            kind: "image",
            src: shown.encrypted ? previewSrc : thumbUrl(shown, "l"),
            alt: label(shown),
            full: !shown.encrypted && SHARP.test(shown.name) ? fileUrl(shown) : undefined,
          }}
      {...beside(-1) ? { onPrevious: () => step(-1) } : {}}
      {...beside(1) ? { onNext: () => step(1) } : {}}
    />
  </div>
{/if}

<Dialog bind:open={encryptionOpen} title="Encryption" width={520}>
  {#if !seal.setUp}
    <p>Encryption isn't set up for your account yet. Set it up under your name → <strong>Encryption</strong>: you get a passphrase and recovery words, made on your device. Then files here can be kept so that only you can open them, not even the server's admin.</p>
  {:else if encryption}
    <p>
      {#if encryptedHere}<strong>{plural(encryptedHere, "thing")}</strong> in {folderTitle} {encryptedHere === 1 ? "is" : "are"} encrypted: only your key opens {encryptedHere === 1 ? "it" : "them"}, on your device.{:else}Nothing in {folderTitle} is encrypted yet.{/if}
      Encrypted things show with a small lock.
    </p>
    {#if place?.shared || encryption.recipients.length > 1}
      <button class="btn quiet small" onclick={() => { encryptionOpen = false; sharing = true; }}><Icon name="users" size={15} /> Who can open them</button>
    {/if}
    {#if encryption.rule !== null && encryption.rule !== path}
      <p class="muted">What comes in here is encrypted, like in the folder above it{encryption.rule ? ` (${encryption.rule.split("/").at(-1)})` : ""}. Change that there.</p>
    {:else if writable}
      <label class="check">
        <input type="checkbox" checked={encryption.rule === path} onchange={(e) => setRule((e.currentTarget as HTMLInputElement).checked)} />
        <span><strong>Encrypt what comes in.</strong> What comes into {folderTitle} and the folders in it is encrypted from now on: on this device when you add it here, and by the server as it arrives from elsewhere (a phone backup over WebDAV). Names are encrypted too. Folders made over WebDAV keep their names.</span>
      </label>
    {/if}
    {#if writable && plainHere > 0}
      {#if confirmAll}
        <div class="confirm">
          <p>The {plural(plainHere, "thing")} in {folderTitle} that {plainHere === 1 ? "isn't" : "aren't"} encrypted get encrypted where they are, folders with everything in them. The plain copies are removed. A disk can still hold their old blocks for a while, as can backups made before.</p>
          <div class="row-actions">
            <button class="btn ghost small" onclick={() => (confirmAll = false)}>Not now</button>
            <button class="btn small" disabled={!!working} onclick={encryptHere}><Icon name="lock" size={15} /> Encrypt them</button>
          </div>
        </div>
      {:else}
        <button class="btn ghost small" disabled={!!working} onclick={() => (confirmAll = true)}><Icon name="lock" size={15} /> Encrypt the {plural(plainHere, "thing")} already here…</button>
      {/if}
    {/if}
  {/if}
  {#if error && encryptionOpen}<p class="error-box">{error}</p>{/if}
  {#snippet actions()}
    <button class="btn" onclick={() => (encryptionOpen = false)}>Done</button>
  {/snippet}
</Dialog>

<Dialog bind:open={() => !!acting, (v) => !v && (acting = undefined)} title={acting ? label(acting) : ""} width={400}>
  {#if acting}
    {@const e = acting}
    <div class="sheet">
      {#if canLabel}
        <button class="dir" onclick={() => { acting = undefined; startLabels([e]); }}><Icon name="tag" size={18} /><span>Labels</span></button>
      {/if}
      {#if wholePlace && e.dir}
        <button class="dir" onclick={() => { acting = undefined; setHidden(e, !e.hidden); }}><Icon name={e.hidden ? "eye" : "eyeOff"} size={18} /><span>{e.hidden ? "Show in All files again" : "Keep out of All files"}</span></button>
      {/if}
      <button class="dir" onclick={() => { acting = undefined; startMove([e]); }}><Icon name="move" size={18} /><span>Move to…</span></button>
      {#if place?.kind === "files" && !e.encrypted}
        <button class="dir" onclick={() => { acting = undefined; linking = e; }}><Icon name="link" size={18} /><span>Share</span></button>
      {/if}
      {#if encryption?.available && seal.setUp}
        {#if e.encrypted}
          <button class="dir" disabled={!!working} onclick={() => { acting = undefined; decryptItem(e); }}><Icon name="unlock" size={18} /><span>Decrypt: keep it plain here</span></button>
        {:else}
          <button class="dir" disabled={!!working} onclick={() => { acting = undefined; encryptItem(e); }}><Icon name="lock" size={18} /><span>Encrypt it here</span></button>
        {/if}
      {/if}
      <button class="dir bad" onclick={() => { acting = undefined; remove(e); }}><Icon name={e.extra ? "close" : "trash"} size={18} /><span>{e.extra ? "Take out of this folder" : "Delete (to the bin)"}</span></button>
    </div>
  {/if}
</Dialog>

{#if labelling}
  {@const list = labelling}
  <LabelDialog
    bind:open={() => !!labelling, (v) => !v && (labelling = undefined)}
    title={list.length === 1 && list[0] ? label(list[0]) : plural(list.length, "thing")}
    have={list.map(labelsOf)}
    known={knownLabels}
    onSave={(add, remove) => saveLabels(list, add, remove)}
  />
{/if}

<!-- Where a file is (in All files) and its labels, beside its name. -->
{#snippet about(e: Entry)}
  {@const own = labelsOf(e)}
  {@const from = view === "all" ? inheritedOf(e).filter((l) => !hasLabel(own, l)) : []}
  {@const folder = view === "all" || e.extra ? folderName(e) : ""}
  {@const also = e.extra ? [] : (e.also ?? [])}
  {#if own.length || from.length || folder || also.length || e.from || (e.hidden && wholePlace)}
    <span class="about">
      {#if e.hidden && wholePlace}<small class="muted">not in All files</small>{/if}
      {#each own.slice(0, 3) as l (l)}
        {#if wholePlace}<button class="chip tag" onclick={() => navigate(allUrl([l]))} title="All files labelled {l}">{l}</button>{:else}<span class="chip tag">{l}</span>{/if}
      {/each}
      {#if own.length > 3}<small class="muted" title={own.slice(3).join(", ")}>+{own.length - 3}</small>{/if}
      {#each from.slice(0, 2) as l (l)}
        <button class="chip tag from" onclick={() => navigate(allUrl([l]))} title="{l}: a label of the folder it is in">{l}</button>
      {/each}
      {#if folder}<button class="folder" onclick={() => navigate(at(parentOf(e.path)))} title="In {folder}"><Icon name="folder" size={13} />{folder.split("/").at(-1)}</button>{/if}
      {#if also.length}<button class="folder" onclick={() => navigate(at(also[0] ?? ""))} title="Also in {also.map((f) => whence(f) || place?.name).join(', ')}"><Icon name="shown" size={13} />{foldersText(also)}</button>{/if}
      {#if e.from && writable && place}{@const id = place.id}{@const was = whence(parentOf(e.from)) || place.name}<button class="folder" onclick={() => putBack(id, { paths: [e.path] })} title="Put back in {was}"><Icon name="undo" size={13} />{was}</button>{/if}
    </span>
  {/if}
{/snippet}

{#if place}<Sharing library={place.id} bind:open={sharing} />{/if}
{#if place && linking}
  <ShareLink library={place.id} path={linking.path} title={linking.name} canWrite={linking.dir || isEditableName(linking.name)} note={linkNote} bind:open={() => !!linking, (v) => !v && (linking = undefined)} />
{/if}

<Dialog bind:open={making} title="New folder" width={400}>
  <form id="mk" onsubmit={(e) => { e.preventDefault(); makeFolder(); }}>
    <input class="input" bind:value={newFolder} placeholder="Name" aria-label="Folder name" />
  </form>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (making = false)}>Cancel</button>
    <button class="btn" type="submit" form="mk" disabled={!newFolder.trim()}>Make it</button>
  {/snippet}
</Dialog>

{#if moving && place}
  {@const list = moving}
  {@const id = place.id}
  <MoveDialog
    items={list}
    place={id}
    placeName={place.name}
    loose={wholePlace}
    {label}
    {reveal}
    {whence}
    onMove={(to) => move(list, to)}
    here={view === "folders" ? path : undefined}
    onAdd={(to, where) => addTo(list, to, where)}
    onRelease={(options) => release(list, options)}
    onPutBack={() => putBack(id, { paths: list.map((e) => e.path) })}
    onClose={() => (moving = undefined)}
  />
{/if}

<Dialog bind:open={() => !!asking, (v) => !v && (asking = undefined)} title="Others see this" width={420}>
  <p>{asking?.shared.length === 1 ? "The folder" : "The folders"} <strong>{asking?.shared.join(", ")}</strong> {asking?.shared.length === 1 ? "is" : "are"} shared. Who sees it only there won't see it any more once it is out.</p>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (asking = undefined)}>Cancel</button>
    <button class="btn" onclick={() => asking && release(asking.list, asking.options, true)}>Take it out</button>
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
            <span class="name" title={label(i)}>{#if i.encrypted}<span class="lock"><Icon name={details(i) ? "unlock" : "lock"} size={13} /></span>{/if}{label(i)}</span>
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
              <button class="icon-btn" aria-label="Delete {label(i)} for good" title="Delete for good" onclick={() => (confirming = i.id)}><Icon name="trash" size={17} /></button>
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
    grid-template-columns: minmax(0, 1fr);
    padding: 28px clamp(16px, 3vw, 36px) 80px;
    min-height: 100%;
    position: relative;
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
  .place {
    width: auto;
    max-width: 240px;
    height: 38px;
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
    gap: 4px;
    padding-right: 6px;
    border-radius: 10px;
    min-width: 0;
    transition: background 0.12s;
  }
  .row:hover,
  .row:focus-within {
    background: var(--hover);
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
    border-radius: 10px;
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
  .about {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 5px;
    min-width: 0;
    flex: 0 1 auto;
    max-width: 45%;
    overflow: hidden;
  }
  .about small {
    white-space: nowrap;
  }
  .chip.tag {
    border: 0;
    max-width: 140px;
    display: inline-block;
    line-height: 24px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  button.chip.tag {
    cursor: pointer;
  }
  .chip.tag.from {
    background: none;
    box-shadow: inset 0 0 0 1px var(--line);
    color: var(--muted);
  }
  .folder {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    border: 0;
    background: none;
    padding: 3px 5px;
    border-radius: 6px;
    font: inherit;
    font-size: 12.5px;
    color: var(--muted);
    cursor: pointer;
    white-space: nowrap;
  }
  .folder:hover,
  button.chip.tag:hover {
    color: var(--accent);
  }
  .link {
    border: 0;
    background: none;
    padding: 0;
    font: inherit;
    color: var(--accent);
    cursor: pointer;
  }
  .more {
    text-align: center;
    margin: 16px 0 0;
  }
  @media (max-width: 800px) {
    /* A second line under the name. */
    .row:has(.about) {
      flex-wrap: wrap;
    }
    .about {
      order: 3;
      flex: 1 0 100%;
      max-width: 100%;
      justify-content: flex-start;
      padding: 0 6px 6px 54px;
      margin-top: -6px;
    }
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
  }
  /* With a mouse, a row's actions take the place of its size and date while it is pointed at. */
  @media (hover: hover) and (min-width: 801px) {
    .acts {
      display: none;
    }
    .row:hover .acts,
    .row:focus-within .acts {
      display: flex;
    }
    .row:hover .meta,
    .row:focus-within .meta {
      display: none;
    }
  }
  .row.over,
  .tile.over .pic,
  .crumb.over {
    background: var(--accent-soft);
    box-shadow: inset 0 0 0 2px var(--accent);
  }
  .tidy {
    display: flex;
    align-items: center;
    gap: 12px;
    margin: 0 0 14px;
    padding: 10px 14px;
    border: 1px solid var(--line);
    border-radius: 12px;
    font-size: 13.5px;
    color: var(--ink-2);
  }
  .tidy span {
    flex: 1;
  }
  .tidy .btn {
    flex: none;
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
    grid-template: auto minmax(0, 1fr) / minmax(0, 1fr);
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
  @media (max-width: 800px) {
    .page {
      grid-template-columns: minmax(0, 1fr);
    }
    .meta {
      width: auto;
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
  .lock {
    display: inline-flex;
    vertical-align: -2px;
    margin-right: 5px;
    color: var(--accent);
  }
  .shown {
    display: inline-flex;
    vertical-align: -2px;
    margin-left: 5px;
    color: var(--muted);
  }
  .name.sealed {
    color: var(--muted);
    font-style: italic;
  }
  .crumb :global(svg) {
    color: var(--accent);
    margin-right: 4px;
    vertical-align: 0;
  }
  .pic {
    position: relative;
  }
  .badge {
    position: absolute;
    right: 8px;
    bottom: 8px;
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: 999px;
    background: var(--surface);
    border: 1px solid var(--line);
    color: var(--accent);
  }
  .working {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--muted);
    font-size: 14px;
    margin: 0 0 12px;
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
  .small {
    font-size: 13px;
  }
  .narrow {
    display: none;
  }
  .sheet {
    display: grid;
    gap: 4px;
  }
  .sheet .bad {
    color: var(--danger, #b3261e);
  }
  @media (max-width: 600px) {
    .acts .wide {
      display: none;
    }
    .acts .narrow {
      display: grid;
    }
  }
  .choosebar {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin: -6px 0 12px;
    padding: 6px 0;
  }
  .choosebar.on {
    position: sticky;
    top: 0;
    z-index: 3;
    background: var(--bg);
    border-bottom: 1px solid var(--line);
  }
  .grow {
    flex: 1;
  }
  .pick {
    margin: 0 4px 0 6px;
    width: 18px;
    height: 18px;
    accent-color: var(--accent);
  }
  .row.picked,
  .tile.picked .pic {
    background: var(--accent-soft);
  }
  .tile.picked .pic {
    outline: 2px solid var(--accent);
  }
</style>
