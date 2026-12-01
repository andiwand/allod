<script lang="ts">
// Import in three steps: drop anything in (files, folders, archives, links the server fetches
// itself, or pick from the server);
// see what Allod found and answer only what it needs (where to, a key or password); watch it run.

import {
  bytes,
  count,
  createUpload,
  del,
  droppedFiles,
  formatDateTime,
  get,
  Icon,
  type Library,
  type Picked,
  pickedFiles,
  plural,
  post,
  qs,
  sameUpload,
  type UploadInfo,
  upload,
} from "@allod/web-ui";
import { untrack } from "svelte";

interface Kind {
  id: string;
  app: "photos" | "messages" | "mail" | "notes" | "calendar" | "contacts" | "files";
  label: string;
  hint: string;
  accept: string;
  options?: { id: string; label: string; placeholder?: string; secret?: boolean; more?: boolean }[];
}
interface Job {
  id: number;
  kind: string;
  libraryId: number;
  inputs: string[];
  status: "queued" | "running" | "done" | "failed";
  progress: { phase?: string; done?: number; total?: number; message?: string } | null;
  summary: Record<string, unknown> | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}
interface Entry {
  name: string;
  path: string;
  dir: boolean;
  size: number;
}
interface Pending {
  key: string;
  file?: File;
  folder: string;
  info?: UploadInfo;
  name: string;
  size: number;
  received: number;
  error?: string;
  done: boolean;
  /** A link the server fetches; `fetching` while it does. */
  url?: string;
  fetching?: boolean;
  /** A link the server was told to stop fetching for now. */
  paused?: boolean;
  /** Already on the server from before: not sent again. */
  reused?: boolean;
}
interface Group {
  kind: string;
  uploads: string[];
  paths: string[];
  names: string[];
  media: number;
  libraryId: number;
  options: Record<string, string>;
}

let {
  libraries,
  params,
  onImported,
  navigate,
}: {
  libraries: Library[];
  params: URLSearchParams;
  onImported: () => void;
  navigate: (path: string) => void;
} = $props();

let step: "drop" | "found" | "running" = $state("drop");
let kinds: Kind[] = $state([]);
let canBrowse = $state(false);
let pending: Pending[] = $state([]);
let jobs: Job[] = $state([]);
let started: number[] = $state([]);
let groups: Group[] = $state([]);
let unknown: string[] = $state([]);
/** Uploads out of the batch, kept a while to import again without sending them again. */
let recent: UploadInfo[] = $state([]);
/** What was just done with recent uploads ("Put in My files"). */
let recentNote = $state("");
/** Takeout parts with nothing to import, and what they hold. */
let takeout: { name: string; holds: string[] }[] = $state([]);
let error = $state("");
let busy = $state(false);
let dragging = $state(0);
let browsing = $state(false);
let browsePath: string | null = $state(null);
let roots: string[] = $state([]);
let entries: Entry[] = $state([]);
let picked: string[] = $state([]);
/** Walking a dropped folder: thousands of files take a moment to list. */
let reading = $state(false);
let linking = $state(false);
let links = $state("");
let linkBusy = $state(false);
/** Uploads and links stopped for now; they go on from where they were. */
let paused = $state(false);
/** Bytes per second, from the last few seconds; null until there is enough to say. */
let rate: number | null = $state(null);

/** Still to come: uploads and links, also paused ones. */
const uploading = $derived(
  pending.some((p) => (p.file || (p.url && (p.fetching || p.paused))) && !p.done && !p.error),
);
const fetchingLinks = $derived(pending.some((p) => p.fetching));
const uploaded = $derived(pending.filter((p) => p.done && p.info));
const totalBytes = $derived(pending.reduce((n, p) => n + p.size, 0));
const sentBytes = $derived(pending.reduce((n, p) => n + p.received, 0));
const failed = $derived(pending.filter((p) => p.error));
const waiting = $derived(pending.filter((p) => !p.done && !p.file && !p.url && !p.error));
/** Imports still going, also those started elsewhere or before this page was opened. */
const active = $derived(jobs.filter((j) => j.status === "queued" || j.status === "running"));
const mine = $derived(jobs.filter((j) => started.includes(j.id)));
const earlier = $derived(
  jobs.filter((j) => !started.includes(j.id) && !(step === "drop" && active.includes(j))),
);
const allDone = $derived(
  mine.length > 0 && mine.every((j) => j.status === "done" || j.status === "failed"),
);
/** Uploads in flight, so removing one (or leaving the page) stops it. */
const controllers = new Map<string, AbortController>();
/** A few files at a time: a dropped folder can hold thousands. */
const PARALLEL = 3;
/** Rows shown in the list of files; the rest are counted. */
const LISTED = 200;
const listed = $derived(
  pending.length <= LISTED
    ? pending
    : [...failed, ...pending.filter((p) => !p.error)].slice(0, LISTED),
);

async function init() {
  const res = await get<{ kinds: Kind[]; canBrowse: boolean }>("/api/imports/kinds");
  kinds = res.kinds;
  canBrowse = res.canBrowse;
  const existing = (await get<{ uploads: UploadInfo[] }>("/api/uploads")).uploads;
  pending = existing.filter((u) => !u.doneAt).map(fromServer);
  recent = existing.filter((u) => u.doneAt);
  // Links paused before: the page is paused until told to go on.
  paused = pending.some((p) => p.paused);
  await refreshJobs();
}

/** An upload as the server has it (one from before, or a link it fetches). */
function fromServer(u: UploadInfo): Pending {
  return {
    key: u.id,
    info: u,
    folder: "",
    name: u.name,
    size: u.size,
    received: u.received,
    done: !u.fetching && !u.error && u.size > 0 && u.received >= u.size,
    ...(u.error ? { error: u.error } : {}),
    ...(u.url ? { url: u.url, fetching: u.fetching === true, paused: u.paused === true } : {}),
  };
}
init().catch((e) => (error = (e as Error).message));

let seen = false;
async function refreshJobs() {
  const done = (list: Job[]) => list.filter((j) => j.status === "done").length;
  const ended = (list: Job[]) => list.filter((j) => j.status === "done" || j.status === "failed");
  const before = done(jobs);
  const endedBefore = ended(jobs).length;
  jobs = (await get<{ jobs: Job[] }>("/api/jobs")).jobs;
  // An import that finished changes what the libraries hold, and its uploads are recent ones.
  if (seen && done(jobs) > before) onImported();
  if (seen && ended(jobs).length > endedBefore) await refreshRecent();
  seen = true;
}

async function refreshRecent() {
  recent = (await get<{ uploads: UploadInfo[] }>("/api/uploads")).uploads.filter((u) => u.doneAt);
}

// ---------- recent uploads ----------

interface RecentGroup {
  key: string;
  name: string;
  ids: string[];
  size: number;
  /** The earliest it goes; null: kept until removed. */
  expiresAt: string | null;
}

/** A dropped folder is one row, not thousands. */
const recentGroups = $derived.by(() => {
  const byKey = new Map<string, RecentGroup>();
  for (const u of recent) {
    const root = u.folder ? (u.folder.split("/")[0] as string) : "";
    const key = root ? `folder:${root}` : u.id;
    const g = byKey.get(key) ?? {
      key,
      name: root || u.name,
      ids: [],
      size: 0,
      expiresAt: u.expiresAt ?? null,
    };
    g.ids.push(u.id);
    g.size += u.size;
    if (u.expiresAt && (!g.expiresAt || u.expiresAt < g.expiresAt)) g.expiresAt = u.expiresAt;
    byKey.set(key, g);
  }
  return [...byKey.values()];
});
const recentBytes = $derived(recent.reduce((n, u) => n + u.size, 0));
/** The user's own Files, where "Keep in Files" puts an upload. */
const myFiles = $derived(libraries.find((l) => l.app === "files" && l.role === "owner"));

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });

async function importAgain(g: RecentGroup) {
  error = "";
  recentNote = "";
  try {
    const res = await post<{ uploads: UploadInfo[] }>("/api/uploads/again", { uploads: g.ids });
    recent = recent.filter((u) => !g.ids.includes(u.id));
    pending = [...pending, ...res.uploads.map(fromServer)];
    await look();
  } catch (e) {
    error = (e as Error).message;
  }
}

async function keepInFiles(g: RecentGroup) {
  if (!myFiles) return;
  error = "";
  recentNote = "";
  try {
    await post(`/api/files/${myFiles.id}/upload`, { uploads: g.ids, path: "" });
    recent = recent.filter((u) => !g.ids.includes(u.id));
    recentNote = `${g.name} is in ${myFiles.name} now.`;
  } catch (e) {
    error = (e as Error).message;
  }
}

async function removeRecent(g: RecentGroup) {
  recent = recent.filter((u) => !g.ids.includes(u.id));
  const ids = [...g.ids];
  const next = async (): Promise<void> => {
    const id = ids.pop();
    if (id === undefined) return;
    await del(`/api/uploads/${encodeURIComponent(id)}`).catch(() => {});
    return next();
  };
  await Promise.all(Array.from({ length: PARALLEL * 2 }, next));
}

const going = $derived(active.length > 0);
$effect(() => {
  if (!going) return;
  const t = setInterval(() => refreshJobs().catch(() => {}), 1500);
  return () => clearInterval(t);
});

$effect(() => () => {
  for (const c of controllers.values()) c.abort();
});

// How fast it goes: bytes over the last 15 seconds, looked at every second.
$effect(() => {
  if (!uploading || paused) {
    rate = null;
    return;
  }
  let samples: { t: number; b: number }[] = [];
  const t = setInterval(() => {
    const now = Date.now();
    const b = untrack(() => sentBytes);
    // Something removed: start again.
    if (samples.length && b < (samples.at(-1)?.b ?? 0)) samples = [];
    samples = [...samples.filter((s) => now - s.t <= 15_000), { t: now, b }];
    const first = samples[0];
    rate = first && now - first.t >= 3000 ? ((b - first.b) / (now - first.t)) * 1000 : null;
  }, 1000);
  return () => clearInterval(t);
});

/** Time left at the speed now, if every size is known. */
const left = $derived(
  rate && rate > 0 && !pending.some((p) => p.url && !p.size && !p.done)
    ? (totalBytes - sentBytes) / rate
    : null,
);

function duration(seconds: number): string {
  if (seconds < 60) return "less than a minute";
  if (seconds < 3600) return plural(Math.round(seconds / 60), "minute");
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return m ? `${plural(h, "hour")} ${plural(m, "minute")}` : plural(h, "hour");
}

/** Stops every upload and link for now: what came stays, they go on from there. */
async function pause() {
  paused = true;
  for (const c of controllers.values()) c.abort();
  await Promise.all(
    pending
      .filter((p) => p.url && p.info && !p.done && !p.error)
      .map(async (p) => {
        const res = await post<{ upload: UploadInfo }>(
          `/api/uploads/${encodeURIComponent(p.info?.id ?? "")}/pause`,
        ).catch(() => undefined);
        if (res) Object.assign(p, fromServer(res.upload), { key: p.key });
      }),
  );
}

async function resume() {
  paused = false;
  pump();
  await Promise.all(
    pending
      .filter((p) => p.url && p.info && p.paused)
      .map(async (p) => {
        const res = await post<{ upload: UploadInfo }>(
          `/api/uploads/${encodeURIComponent(p.info?.id ?? "")}/retry`,
        ).catch((e: Error) => {
          p.error = e.message;
          return undefined;
        });
        if (res) Object.assign(p, fromServer(res.upload), { key: p.key });
      }),
  );
}

// Links come in on the server: how far they are, until they are all there.
$effect(() => {
  if (!fetchingLinks) return;
  const t = setInterval(() => refreshLinks().catch(() => {}), 1500);
  return () => clearInterval(t);
});

async function refreshLinks() {
  const now = new Map(
    (await get<{ uploads: UploadInfo[] }>("/api/uploads")).uploads.map((u) => [u.id, u]),
  );
  for (const p of pending.filter((p) => p.url && p.info)) {
    const u = now.get(p.info?.id ?? "");
    if (u) Object.assign(p, { error: undefined }, fromServer(u), { key: p.key });
  }
  goOnWhenReady();
}

// ---------- step 1: drop ----------

function add(files: Picked[]) {
  error = "";
  // The same file chosen again after a reload resumes its upload.
  const halfDone = new Map(
    pending.filter((p) => !p.file && !p.done).map((p) => [`${p.name}:${p.size}`, p]),
  );
  const fresh: Pending[] = [];
  for (const { file, folder } of files) {
    const match = halfDone.get(`${file.name}:${file.size}`);
    if (match) {
      halfDone.delete(`${file.name}:${file.size}`);
      Object.assign(match, { file, folder, error: undefined });
    } else {
      fresh.push({
        key: `${folder}/${file.name}:${file.size}:${Math.random()}`,
        file,
        folder,
        name: file.name,
        size: file.size,
        received: 0,
        done: false,
      });
    }
  }
  // One change for the whole drop, however many files it has.
  pending = [...pending, ...fresh];
  pump();
}

/** Starts uploads until PARALLEL run; each one that ends starts the next. */
function pump() {
  if (paused) return;
  const running = pending.filter((p) => controllers.has(p.key)).length;
  const next = pending.filter((p) => p.file && !p.done && !p.error && !controllers.has(p.key));
  for (const item of next.slice(0, Math.max(0, PARALLEL - running))) run(item);
}

async function run(item: Pending) {
  const file = item.file;
  if (!file) return;
  // `item` is the list's own (reactive) entry: changing it changes only its row.
  const update = (patch: Partial<Pending>) => Object.assign(item, patch);
  const controller = new AbortController();
  controllers.set(item.key, controller);
  update({ error: undefined });
  try {
    // Keep the upload's id as soon as it exists, so a retry goes on with it.
    let info = item.info;
    // Uploaded before and kept (Recent uploads): the same file isn't sent again.
    if (!info) {
      const before = recent.find(
        (u) => u.name === file.name && u.size === file.size && (u.folder ?? "") === item.folder,
      );
      if (before && (await sameUpload(before.id, file))) {
        if (controller.signal.aborted) return;
        const res = await post<{ uploads: UploadInfo[] }>("/api/uploads/again", {
          uploads: [before.id],
        });
        recent = recent.filter((u) => u.id !== before.id);
        const again = res.uploads[0] ?? before;
        update({ info: again, received: again.size, done: true, reused: true });
        return;
      }
    }
    if (!info) {
      info = await createUpload(file, item.folder);
      // Removed while it was being announced: the server forgets it too.
      if (controller.signal.aborted) {
        await del(`/api/uploads/${encodeURIComponent(info.id)}`).catch(() => {});
        return;
      }
      update({ info });
    }
    info = await upload(file, info, (received) => update({ received }), controller.signal);
    update({ info, received: info.received, done: true });
  } catch (e) {
    if ((e as Error).name !== "AbortError") update({ error: (e as Error).message });
  } finally {
    controllers.delete(item.key);
    pump();
    goOnWhenReady();
  }
}

/** All there: on to what it is, without another click. */
function goOnWhenReady() {
  if (
    step === "drop" &&
    !uploading &&
    failed.length === 0 &&
    uploaded.length > 0 &&
    controllers.size === 0 &&
    !busy
  ) {
    look();
  }
}

async function retry(item: Pending) {
  error = "";
  if (item.url && item.info) {
    paused = false;
    try {
      const res = await post<{ upload: UploadInfo }>(
        `/api/uploads/${encodeURIComponent(item.info.id)}/retry`,
      );
      Object.assign(item, fromServer(res.upload), { key: item.key, error: undefined });
    } catch (e) {
      error = (e as Error).message;
    }
    return;
  }
  item.error = undefined;
  pump();
}

/** Links, one per line: the server opens each (and says what's wrong right away), then fetches. */
async function addLinks() {
  const urls = links
    .split(/\s+/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!urls.length) return;
  error = "";
  linkBusy = true;
  const refused: { url: string; why: string }[] = [];
  try {
    for (const url of urls) {
      try {
        const res = await post<{ upload: UploadInfo }>("/api/uploads/link", { url });
        pending = [...pending, fromServer(res.upload)];
      } catch (e) {
        refused.push({ url, why: (e as Error).message });
      }
    }
  } finally {
    linkBusy = false;
  }
  // What didn't work stays in the box, to fix.
  links = refused.map((r) => r.url).join("\n");
  if (refused.length === 1) error = refused[0]?.why ?? "";
  else if (refused.length)
    error = `${plural(refused.length, "link")} didn't work: ${refused.map((r) => `${r.url} (${r.why})`).join("; ")}`;
  else linking = false;
}

async function remove(item: Pending) {
  controllers.get(item.key)?.abort();
  pending = pending.filter((p) => p.key !== item.key);
  if (item.info) await del(`/api/uploads/${encodeURIComponent(item.info.id)}`).catch(() => {});
}

async function clearAll() {
  const all = pending;
  for (const c of controllers.values()) c.abort();
  pending = [];
  // A few at a time, not thousands of requests at once.
  const ids = all.flatMap((p) => (p.info ? [p.info.id] : []));
  const next = async (): Promise<void> => {
    const id = ids.pop();
    if (id === undefined) return;
    await del(`/api/uploads/${encodeURIComponent(id)}`).catch(() => {});
    return next();
  };
  await Promise.all(Array.from({ length: PARALLEL * 2 }, next));
}

let browseAsk = 0;
async function browse(path: string | null) {
  error = "";
  const ask = ++browseAsk;
  try {
    const res = await get<{ path: string | null; roots: string[]; entries: Entry[] }>(
      `/api/admin/browse${qs({ path })}`,
    );
    // Quick clicks: only the last folder asked for is shown.
    if (ask !== browseAsk) return;
    browsePath = res.path;
    roots = res.roots;
    entries = res.entries;
  } catch (e) {
    error = (e as Error).message;
  }
}

function openBrowser() {
  browsing = !browsing;
  if (browsing && browsePath === null && roots.length === 0) browse(null);
}

function togglePick(path: string) {
  picked = picked.includes(path) ? picked.filter((p) => p !== path) : [...picked, path];
}

// ---------- step 2: what was found ----------

const kindOf = (id: string) => kinds.find((k) => k.id === id);
const targetsOf = (id: string) =>
  libraries.filter((l) => l.app === kindOf(id)?.app && l.role !== "read");

async function look() {
  busy = true;
  error = "";
  try {
    const res = await post<{
      groups: Omit<Group, "libraryId" | "options">[];
      unknown: string[];
      takeout?: { name: string; holds: string[] }[];
    }>("/api/imports/detect", {
      uploads: uploaded.flatMap((p) => (p.info ? [p.info.id] : [])),
      paths: picked,
    });
    const wanted = Number(params.get("library"));
    groups = res.groups.map((g) => {
      const targets = targetsOf(g.kind);
      return {
        ...g,
        libraryId: targets.find((l) => l.id === wanted)?.id ?? targets[0]?.id ?? 0,
        options: {},
      };
    });
    unknown = res.unknown;
    takeout = res.takeout ?? [];
    step = "found";
  } catch (e) {
    error = (e as Error).message;
  } finally {
    busy = false;
  }
}

const ready = $derived(groups.some((g) => g.libraryId));

async function start() {
  busy = true;
  error = "";
  const ids: number[] = [];
  try {
    // All together: a Takeout part read by two imports stays until both ran.
    const res = await post<{ jobs: Job[] }>("/api/jobs/batch", {
      jobs: groups
        .filter((g) => g.libraryId)
        .map((g) => ({
          libraryId: g.libraryId,
          kind: g.kind,
          uploads: g.uploads,
          paths: g.paths,
          options: g.options,
        })),
    });
    ids.push(...res.jobs.map((j) => j.id));
    started = ids;
    // What is imported leaves the batch when its import ends (kept a week, to import again);
    // what Allod couldn't use is set aside now, kept until removed.
    const used = new Set(groups.flatMap((g) => g.uploads));
    const aside = pending.flatMap((p) =>
      p.done && p.info && !used.has(p.info.id) ? [p.info.id] : [],
    );
    if (aside.length) await post("/api/uploads/aside", { uploads: aside });
    pending = pending.filter((p) => !p.done || !p.info);
    await refreshRecent();
    picked = [];
    step = "running";
    await refreshJobs();
  } catch (e) {
    error = (e as Error).message;
    if (ids.length) {
      started = ids;
      step = "running";
    }
  } finally {
    busy = false;
  }
}

/** The imports going on now, on step 3, wherever they were started. */
function watch() {
  started = [...new Set([...started, ...active.map((j) => j.id)])];
  step = "running";
}

function again() {
  step = "drop";
  started = [];
  groups = [];
  unknown = [];
  takeout = [];
}

// ---------- jobs ----------

const libName = (id: number) => libraries.find((l) => l.id === id)?.name ?? `#${id}`;
/** Jobs the server runs on its own, which the import page doesn't offer. */
const BACKGROUND: Record<string, string> = {
  "tag-photos": "Looking at photos",
  "scan-folder": "Reading a folder",
  webdav: "Phone backup",
};
const kindName = (id: string) => kindOf(id)?.label ?? BACKGROUND[id] ?? id;
const percent = (j: Job) =>
  j.progress?.total
    ? Math.min(100, Math.round(((j.progress.done ?? 0) / j.progress.total) * 100))
    : null;
const facts = (s: Record<string, unknown>) =>
  Object.entries(s)
    .filter(
      ([k, v]) => typeof v === "number" && v > 0 && !["parts", "mediaFiles", "files"].includes(k),
    )
    .map(([k, v]) => {
      const label = k.replace(/([A-Z])/g, " $1").toLowerCase();
      return `${count(v as number)} ${v === 1 ? label.replace(/s$/, "") : label}`;
    });
const STATUS: Record<Job["status"], string> = {
  queued: "waiting",
  running: "running",
  done: "done",
  failed: "failed",
};
const appOf = (j: Job) => libraries.find((l) => l.id === j.libraryId)?.app;

function onDrop(e: DragEvent) {
  e.preventDefault();
  dragging = 0;
  if (step !== "drop" || !e.dataTransfer) return;
  reading = true;
  droppedFiles(e.dataTransfer)
    .then(add, (err: Error) => (error = err.message))
    .finally(() => (reading = false));
}
</script>

<!-- The whole page takes a drop, not only the box. -->
<div
  class="page"
  role="region"
  aria-label="Import"
  ondragenter={(e) => { if (step === "drop") { e.preventDefault(); dragging++; } }}
  ondragover={(e) => { if (step === "drop") e.preventDefault(); }}
  ondragleave={() => (dragging = Math.max(0, dragging - 1))}
  ondrop={onDrop}
>
  <header>
    <h1 class="title">Import</h1>
    <ol class="steps" aria-label="Steps">
      <li class:on={step === "drop"} class:past={step !== "drop"}><span>1</span> Bring it in</li>
      <li class:on={step === "found"} class:past={step === "running"}><span>2</span> Check</li>
      {#if step !== "running" && active.length}
        <li><button class="step" onclick={watch}><span>3</span> Import</button></li>
      {:else}
        <li class:on={step === "running"}><span>3</span> Import</li>
      {/if}
    </ol>
  </header>

  {#if error}<p class="error-box">{error}</p>{/if}

  {#if step === "drop"}
    <section class="stage">
      {#if active.length}
        <button class="card going" onclick={watch}>
          <Icon name="import" size={20} />
          <span class="grow">
            <strong>{active.length === 1 ? `${kindName(active[0]?.kind ?? "")} is importing` : `${count(active.length)} imports are going on`}</strong>
            <small class="muted">{active.some((j) => j.status === "running") ? "Running on the server" : active.length === 1 ? "Waiting its turn" : "Waiting their turn"}</small>
          </span>
          <span class="see">See them <Icon name="right" size={16} /></span>
        </button>
      {/if}
      <label class="drop" class:dragging={dragging > 0}>
        <input class="sr-only" type="file" multiple onchange={(e) => { const i = e.currentTarget as HTMLInputElement; if (i.files) add(pickedFiles(i.files)); i.value = ""; }} />
        <span class="mark"><Icon name="upload" size={34} /></span>
        <strong>Drop anything here</strong>
        <small>
          Photos and videos, whole folders, a Google Takeout, chat exports or backups from WhatsApp, Telegram, Signal and
          Threema. Allod works out what it is. Nothing is changed where it came from, and nothing is imported twice.
        </small>
        <span class="buttons">
          <span class="btn">{reading ? "Reading the folder…" : "Choose files"}</span>
        </span>
      </label>
      <div class="more">
        <label class="btn ghost small">
          <input class="sr-only" type="file" webkitdirectory onchange={(e) => { const i = e.currentTarget as HTMLInputElement; if (i.files) add(pickedFiles(i.files)); i.value = ""; }} />
          <Icon name="folder" size={16} /> Choose a folder
        </label>
        <button class="btn ghost small" aria-expanded={linking} onclick={() => (linking = !linking)}><Icon name="link" size={16} /> From a link</button>
        {#if canBrowse}
          <button class="btn ghost small" aria-expanded={browsing} onclick={openBrowser}><Icon name="server" size={16} /> From the server's folders</button>
        {/if}
      </div>

      {#if linking}
        <form class="card links" onsubmit={(e) => { e.preventDefault(); addLinks(); }}>
          <label class="field">
            <span>Download links, one per line</span>
            <textarea class="input" rows="3" bind:value={links} placeholder="https://…" spellcheck="false" autocomplete="off"></textarea>
          </label>
          <small class="muted">
            The server downloads them itself, nothing goes through this browser. Links that work without signing in: a file shared with anyone who has the link
            (Google Drive, Dropbox, Nextcloud), a backup on a web server. Google Takeout's own download links need you signed in; have Takeout put the export into
            Google Drive instead and share the files from there.
          </small>
          <div class="go">
            <button class="btn" disabled={linkBusy || !links.trim()}><Icon name="download" size={18} /> {linkBusy ? "Opening…" : "Fetch"}</button>
          </div>
        </form>
      {/if}

      {#if pending.length}
        <div class="card uploads">
          <div class="uhead">
            <Icon name={paused && uploading ? "pause" : uploading ? "upload" : failed.length ? "alert" : "check"} />
            <span class="grow">
              <strong>{plural(pending.length, "file")} · {bytes(totalBytes)}</strong>
              <small>
                {#if uploading && paused}Paused, {count(uploaded.length)} of {count(pending.length)} done.
                {:else if uploading}{pending.some((p) => p.file && !p.done) ? "Uploading" : "Fetching"}, {count(uploaded.length)} of {count(pending.length)} done{#if rate !== null}&ensp;·&ensp;<b class="speed">{bytes(rate)}/s</b>{#if left !== null}, {duration(left)} left{/if}{/if}
                {:else if failed.length}{plural(failed.length, "file")} didn't make it.
                {:else if waiting.length}{plural(waiting.length, "upload")} from before, half done: choose the same files again to go on.
                {:else}All uploaded.{/if}
              </small>
              {#if uploading}
                <!-- A line of its own: the one above changes length with the speed. -->
                <small>{paused ? "What came stays; it goes on from there." : "Big files go in pieces and resume if the connection drops."}</small>
              {/if}
              <div class="bar"><i style:width="{totalBytes ? (sentBytes / totalBytes) * 100 : 0}%"></i></div>
            </span>
            {#if uploading}
              {#if paused}
                <button class="btn quiet small" onclick={resume}><Icon name="play" size={16} /> Go on</button>
              {:else}
                <button class="btn quiet small" onclick={pause}><Icon name="pause" size={16} /> Pause</button>
              {/if}
            {/if}
            <button class="btn quiet small" onclick={clearAll}>Clear</button>
          </div>
          <details open={pending.length <= 6 || failed.length > 0}>
            <summary>Files</summary>
            <ul class="files">
              {#each listed as p (p.key)}
                <li>
                  <Icon name={p.done ? "check" : p.error ? "alert" : p.url ? "link" : "file"} size={18} />
                  <span class="grow">
                    <span class="fname">{p.folder ? `${p.folder}/` : ""}{p.name}</span>
                    {#if p.error}<small class="bad">{p.error}</small>{:else if p.reused}<small class="muted">already on the server, not sent again</small>{/if}
                  </span>
                  <small>{p.done ? bytes(p.size) : p.size ? `${bytes(p.received)} of ${bytes(p.size)}` : bytes(p.received)}</small>
                  {#if p.error && (p.file || p.url)}<button class="btn quiet small" onclick={() => retry(p)}>Retry</button>{/if}
                  <button class="icon-btn" onclick={() => remove(p)} aria-label="Remove {p.name}"><Icon name="close" size={16} /></button>
                </li>
              {/each}
              {#if pending.length > listed.length}<li class="muted">and {plural(pending.length - listed.length, "more file")}</li>{/if}
            </ul>
          </details>
        </div>
      {/if}

      {#if recentGroups.length}
        <details class="card recent">
          <summary><strong>Recent uploads</strong> <span class="muted">{plural(recent.length, "file")} · {bytes(recentBytes)}</span></summary>
          <p class="muted small">Kept to import again without uploading again. They count towards your space; imported ones go after {plural(7, "day")}.</p>
          {#if recentNote}<p class="small">{recentNote}</p>{/if}
          <ul class="files">
            {#each recentGroups as g (g.key)}
              <li>
                <Icon name={g.ids.length > 1 ? "folder" : "file"} size={18} />
                <span class="grow">
                  <span class="fname">{g.name}</span>
                  <small class="muted">{g.ids.length > 1 ? `${plural(g.ids.length, "file")} · ` : ""}{bytes(g.size)} · {g.expiresAt ? `kept until ${day(g.expiresAt)}` : "kept until you remove it"}</small>
                </span>
                <button class="btn quiet small" onclick={() => importAgain(g)}>Import again</button>
                {#if myFiles}<button class="btn quiet small" onclick={() => keepInFiles(g)}>Keep in Files</button>{/if}
                <button class="icon-btn" onclick={() => removeRecent(g)} aria-label="Remove {g.name}"><Icon name="close" size={16} /></button>
              </li>
            {/each}
          </ul>
        </details>
      {/if}

      {#if browsing}
        <div class="browser card">
          <div class="crumbs">
            <button class="btn quiet small" onclick={() => browse(null)}><Icon name="server" size={16} /> Import folders</button>
            {#if browsePath}<code>{browsePath}</code>{/if}
          </div>
          <ul>
            {#if browsePath === null}
              {#each roots as r (r)}
                <li><button class="entry" onclick={() => browse(r)}><Icon name="folder" /> <span>{r}</span></button></li>
              {:else}
                <li class="muted">No import folders set. Add them under Admin → Server.</li>
              {/each}
            {:else}
              {#each entries as e (e.path)}
                <li>
                  <label class="check"><input type="checkbox" checked={picked.includes(e.path)} onchange={() => togglePick(e.path)} aria-label="Import {e.name}" /></label>
                  {#if e.dir}
                    <button class="entry" onclick={() => browse(e.path)}><Icon name="folder" /> <span>{e.name}</span></button>
                  {:else}
                    <span class="entry"><Icon name="file" /> <span>{e.name}</span><small>{bytes(e.size)}</small></span>
                  {/if}
                </li>
              {:else}
                <li class="muted">This folder is empty.</li>
              {/each}
            {/if}
          </ul>
        </div>
      {/if}

      {#if (uploaded.length > 0 && !uploading) || picked.length > 0}
        <div class="go">
          <button class="btn big" disabled={busy || uploading} onclick={look}>
            {busy ? "Looking…" : "Continue"} <Icon name="right" size={18} />
          </button>
          {#if picked.length}<small class="muted">{plural(picked.length, "item")} from the server</small>{/if}
        </div>
      {/if}
    </section>
  {:else if step === "found"}
    <section class="stage">
      <h2>{groups.length ? "Here's what Allod found" : "Nothing Allod can import"}</h2>
      {#if groups.length > 1 && groups.some((g, i) => groups.some((h, j) => j !== i && h.uploads.some((u) => g.uploads.includes(u))))}
        <p class="muted">Some parts hold more than one thing; each goes where it belongs.</p>
      {/if}
      {#each groups as g, i (i)}
        {@const kind = kindOf(g.kind)}
        {@const targets = targetsOf(g.kind)}
        {#if kind}
          <article class="card group">
            <img src="/brand/apps/{kind.app}.svg" alt="" width="44" height="44" />
            <div class="gbody">
              <h3>{kind.label}</h3>
              <p class="muted">
                {#if g.kind === "files"}{plural(g.media, "photo or video", "photos and videos")}{#if g.names.length}&ensp;·&ensp;{/if}{/if}{g.names.join(", ")}{g.names.length >= 5 ? ", …" : ""}
              </p>
              {#if targets.length === 0}
                <p class="bad">You can't add to any {kind.app} library; it is left out.</p>
              {:else if targets.length > 1}
                <label class="field"><span>Into</span>
                  <select class="select" bind:value={groups[i].libraryId}>
                    {#each targets as l (l.id)}<option value={l.id}>{l.name}{l.ownerId === null ? " (shared)" : ""}</option>{/each}
                  </select>
                </label>
              {/if}
              {#if kind.options?.some((o) => !o.more)}
                <div class="opts">
                  {#each kind.options.filter((o) => !o.more) as o (o.id)}
                    <label class="field"><span>{o.label}</span><input class="input" type={o.secret ? "password" : "text"} autocomplete="off" bind:value={groups[i].options[o.id]} placeholder={o.placeholder ?? ""} /></label>
                  {/each}
                </div>
              {/if}
              {#if kind.options?.some((o) => o.more)}
                <details class="moreopts">
                  <summary>More options</summary>
                  <div class="opts">
                    {#each kind.options.filter((o) => o.more) as o (o.id)}
                      <label class="field"><span>{o.label}</span><input class="input" type="text" autocomplete="off" bind:value={groups[i].options[o.id]} placeholder={o.placeholder ?? ""} /></label>
                    {/each}
                  </div>
                </details>
              {/if}
              <small class="muted">{kind.hint}</small>
            </div>
          </article>
        {/if}
      {/each}
      {#each takeout as t (t.name)}
        <div class="note">
          <Icon name="info" />
          <p><strong>{t.name}</strong> is a part of a Google Takeout with nothing Allod imports: only {t.holds.join(", ")}. It is left out.</p>
        </div>
      {/each}
      {#if unknown.length}
        <div class="note">
          <Icon name="alert" />
          <p><strong>Allod can't tell what {unknown.length === 1 ? "this is" : "these are"}:</strong> {unknown.slice(0, 8).join(", ")}{unknown.length > 8 ? ", …" : ""}. {unknown.length === 1 ? "It is" : "They are"} left out.</p>
        </div>
      {/if}
      <div class="go">
        <button class="btn ghost" onclick={() => (step = "drop")}><Icon name="back" size={18} /> Back</button>
        <button class="btn big" disabled={!ready || busy} onclick={start}>
          <Icon name="import" size={18} /> {busy ? "Starting…" : "Import"}
        </button>
      </div>
    </section>
  {:else}
    <section class="stage">
      <div class="intro">
        <h2>{allDone ? "Done" : "Importing"}</h2>
        <p class="muted">
          {#if !allDone}You can leave this page; imports go on on the server, and come back here to see them.{/if}
          What you uploaded stays a week under Recent uploads, to import again without sending it again.
        </p>
      </div>
      <ul class="jobs">
        {#each mine as j (j.id)}{@render job(j)}{/each}
      </ul>
      <div class="go">
        {#if allDone}
          {#each [...new Set(mine.filter((j) => j.status === "done").map((j) => j.libraryId))] as id (id)}
            {@const app = libraries.find((l) => l.id === id)?.app}
            {#if app}<button class="btn" onclick={() => navigate(`/${app}/${id}`)}>Open {libName(id)}</button>{/if}
          {/each}
        {/if}
        <button class="btn ghost" onclick={again}><Icon name="import" size={18} /> Import something else</button>
      </div>
    </section>
  {/if}

  {#if earlier.length}
    <details class="earlier">
      <summary>Earlier imports <span class="muted">{count(earlier.length)}</span></summary>
      <ul class="jobs">
        {#each earlier.slice(0, 20) as j (j.id)}{@render job(j)}{/each}
      </ul>
    </details>
  {/if}
</div>

{#snippet job(j: Job)}
  {@const pc = percent(j)}
  <li class="job card">
    <div class="jhead">
      <img src="/brand/apps/{appOf(j) ?? 'photos'}.svg" alt="" width="22" height="22" />
      <strong>{kindName(j.kind)}</strong>
      <span class="chip" class:good={j.status === "done"} class:bad={j.status === "failed"} class:accent={j.status === "running"}>{STATUS[j.status] ?? j.status}</span>
      <small>into {libName(j.libraryId)} · {formatDateTime(j.createdAt)}</small>
    </div>
    <small class="inputs">{j.inputs.slice(0, 5).join(", ")}{j.inputs.length > 5 ? ` and ${count(j.inputs.length - 5)} more` : ""}</small>
    {#if j.status === "running" || j.status === "queued"}
      <div class="bar" class:moving={j.status === "running" && pc === null}><i style:width="{pc ?? 0}%"></i></div>
      <small class="muted">{j.progress?.phase ?? "Waiting"}{pc !== null ? ` · ${pc}%` : ""}{j.progress?.message ? ` · ${j.progress.message}` : ""}</small>
    {:else if j.status === "done" && j.summary}
      <p class="facts">{facts(j.summary).join(" · ") || "Nothing new"}</p>
    {:else if j.error}
      <p class="bad">{j.error}</p>
    {/if}
  </li>
{/snippet}

<style>
  .page {
    padding: 28px clamp(16px, 3vw, 36px) 64px;
    max-width: 920px;
    min-height: 100%;
  }
  header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;
    margin-bottom: 26px;
  }
  .steps {
    display: flex;
    gap: 6px;
    list-style: none;
    margin: 0;
    padding: 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--muted);
  }
  .steps li {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 5px 12px 5px 6px;
    border-radius: 99px;
  }
  .steps li.on {
    background: var(--surface);
    color: var(--ink);
    box-shadow: 0 1px 0 var(--line);
  }
  .steps span {
    display: grid;
    place-items: center;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: var(--surface-2);
    font-size: 11px;
  }
  .steps .on span {
    background: var(--accent);
    color: var(--accent-ink);
  }
  .steps .past span {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .stage {
    display: grid;
    gap: 16px;
    animation: rise 0.35s var(--ease);
  }
  @keyframes rise {
    from {
      opacity: 0;
      transform: translateY(6px);
    }
  }
  h2 {
    font: 500 26px var(--display);
  }
  .drop {
    display: grid;
    justify-items: center;
    gap: 10px;
    padding: 56px 24px 44px;
    border: 1.5px dashed var(--line-strong);
    border-radius: 22px;
    color: var(--muted);
    text-align: center;
    cursor: pointer;
    background: var(--surface);
    transition: border-color 0.15s, background 0.15s, transform 0.2s var(--ease);
  }
  .drop strong {
    color: var(--ink);
    font: 500 24px var(--display);
  }
  .drop small {
    max-width: 520px;
  }
  .mark {
    display: grid;
    place-items: center;
    width: 66px;
    height: 66px;
    border-radius: 50%;
    background: var(--accent-soft);
    color: var(--accent);
    margin-bottom: 4px;
  }
  .buttons {
    margin-top: 8px;
  }
  .drop:hover,
  .drop.dragging {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent-soft) 60%, var(--surface));
  }
  .drop.dragging {
    transform: scale(1.01);
  }
  .drop:focus-within {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .more {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    justify-content: center;
    margin-top: -4px;
  }
  .more label {
    cursor: pointer;
  }
  .uploads {
    padding: 14px 16px;
    display: grid;
    gap: 8px;
  }
  .speed {
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .uhead {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  details summary {
    cursor: pointer;
    color: var(--muted);
    font-size: 13px;
    font-weight: 600;
  }
  .files,
  .jobs,
  .browser ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 6px;
  }
  .files {
    margin-top: 8px;
    max-height: 320px;
    overflow: auto;
  }
  .files li {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 2px;
    font-size: 14px;
  }
  .grow {
    flex: 1;
    display: grid;
    gap: 4px;
    min-width: 0;
  }
  .files li > small {
    white-space: nowrap;
  }
  .fname {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  small,
  .muted {
    color: var(--muted);
  }
  .bad {
    color: var(--bad);
    margin: 0;
  }
  .group {
    display: flex;
    gap: 16px;
    align-items: flex-start;
    padding: 18px;
  }
  .gbody {
    flex: 1;
    display: grid;
    gap: 10px;
    min-width: 0;
  }
  .gbody h3 {
    font: 600 17px var(--body);
    margin: 0;
  }
  .gbody p {
    margin: -6px 0 0;
    overflow-wrap: anywhere;
  }
  .opts {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 12px;
  }
  .moreopts .opts {
    margin-top: 10px;
  }
  .note {
    display: flex;
    gap: 12px;
    align-items: flex-start;
    padding: 12px 14px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--warn) 8%, var(--surface));
  }
  .note p {
    margin: 0;
  }
  .browser {
    padding: 10px;
  }
  .recent {
    padding: 12px 14px;
  }
  .recent summary {
    cursor: pointer;
    display: flex;
    gap: 8px;
    align-items: baseline;
  }
  .recent .small {
    font-size: 13px;
    margin: 8px 0 0;
  }
  .recent .grow {
    display: grid;
  }
  .links {
    display: grid;
    gap: 8px;
    padding: 14px;
  }
  .links textarea {
    height: auto;
    min-height: 72px;
    resize: vertical;
    font-family: var(--mono, ui-monospace, monospace);
    font-size: 13px;
  }
  .crumbs {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 4px 10px;
    border-bottom: 1px solid var(--line);
    margin-bottom: 6px;
  }
  .crumbs code {
    color: var(--muted);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .browser li {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .entry {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border: 0;
    border-radius: 9px;
    background: transparent;
    text-align: left;
    cursor: pointer;
    color: var(--ink);
    min-width: 0;
  }
  button.entry:hover {
    background: var(--hover);
  }
  .entry span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .entry small {
    margin-left: auto;
  }
  .go {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    padding-top: 4px;
  }
  .big {
    height: 44px;
    padding: 0 22px;
  }
  .job {
    padding: 14px 16px;
    display: grid;
    gap: 8px;
  }
  .jhead {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .inputs {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .intro {
    display: grid;
    gap: 6px;
  }
  .intro p {
    margin: 0;
    max-width: 62ch;
  }
  .going {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 16px;
    font: inherit;
    color: inherit;
    text-align: left;
    cursor: pointer;
    width: 100%;
  }
  .going:hover {
    border-color: var(--accent);
  }
  .going .grow {
    display: grid;
    gap: 2px;
  }
  .going .see {
    display: flex;
    align-items: center;
    gap: 4px;
    color: var(--accent);
    font-weight: 600;
    font-size: 14px;
  }
  .step {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 0;
    border: 0;
    background: none;
    font: inherit;
    color: var(--accent);
    cursor: pointer;
  }
  .step:hover {
    text-decoration: underline;
  }
  .facts {
    margin: 0;
    color: var(--ink-2);
  }
  .earlier {
    margin-top: 40px;
  }
  .earlier summary {
    font-size: 15px;
    margin-bottom: 12px;
  }
</style>
