<script lang="ts">
import {
  bytes,
  del,
  formatDateTime,
  get,
  Icon,
  type Library,
  plural,
  post,
  qs,
  type User,
} from "@allod/web-ui";
import { type UploadInfo, upload } from "./upload.ts";

interface Kind {
  id: string;
  app: "photos" | "messages";
  label: string;
  hint: string;
  accept: string;
  options?: { id: string; label: string; placeholder?: string; secret?: boolean }[];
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
  info?: UploadInfo;
  name: string;
  size: number;
  received: number;
  error?: string;
  done: boolean;
}

let {
  user,
  libraries,
  params,
  onImported,
}: { user: User; libraries: Library[]; params: URLSearchParams; onImported: () => void } = $props();

let kinds: Kind[] = $state([]);
let canBrowse = $state(false);
let kindId = $state("");
let libraryId = $state(0);
let from: "upload" | "server" = $state("upload");
let pending: Pending[] = $state([]);
let options: Record<string, string> = $state({});
let jobs: Job[] = $state([]);
let error = $state("");
let starting = $state(false);
let dragging = $state(false);
let browsePath: string | null = $state(null);
let roots: string[] = $state([]);
let entries: Entry[] = $state([]);
let picked: string[] = $state([]);

const kind = $derived(kinds.find((k) => k.id === kindId));
const targets = $derived(libraries.filter((l) => l.app === kind?.app && l.role !== "read"));
const uploading = $derived(pending.some((p) => !p.done && !p.error));
const ready = $derived(
  !!kind &&
    !!libraryId &&
    (from === "upload" ? pending.length > 0 && pending.every((p) => p.done) : picked.length > 0),
);

async function init() {
  const res = await get<{ kinds: Kind[]; canBrowse: boolean }>("/api/imports/kinds");
  kinds = res.kinds;
  canBrowse = res.canBrowse;
  const app = params.get("app");
  kindId = kinds.find((k) => k.app === app)?.id ?? kinds[0]?.id ?? "";
  const existing = (await get<{ uploads: UploadInfo[] }>("/api/uploads")).uploads;
  pending = existing.map((u) => ({
    key: u.id,
    info: u,
    name: u.name,
    size: u.size,
    received: u.received,
    done: u.received >= u.size,
  }));
  await refreshJobs();
}
init().catch((e) => (error = (e as Error).message));

$effect(() => {
  const wanted = Number(params.get("library"));
  libraryId = targets.find((l) => l.id === wanted)?.id ?? targets[0]?.id ?? 0;
});

async function refreshJobs() {
  jobs = (await get<{ jobs: Job[] }>("/api/jobs")).jobs;
}

$effect(() => {
  if (!jobs.some((j) => j.status === "queued" || j.status === "running")) return;
  const t = setInterval(async () => {
    const before = jobs.filter((j) => j.status === "done").length;
    await refreshJobs().catch(() => {});
    if (jobs.filter((j) => j.status === "done").length > before) onImported();
  }, 1500);
  return () => clearInterval(t);
});

async function add(files: FileList | File[]) {
  error = "";
  for (const file of Array.from(files)) {
    // The same file chosen again after a reload resumes its upload.
    const match = pending.find(
      (p) => !p.file && p.name === file.name && p.size === file.size && !p.done,
    );
    const item: Pending = match ?? {
      key: `${file.name}:${file.size}:${Math.random()}`,
      name: file.name,
      size: file.size,
      received: 0,
      done: false,
    };
    item.file = file;
    item.error = undefined;
    if (!match) pending = [...pending, item];
    run(item);
  }
}

async function run(item: Pending) {
  if (!item.file) return;
  const update = (patch: Partial<Pending>) => {
    pending = pending.map((p) => (p.key === item.key ? { ...p, ...patch } : p));
  };
  try {
    const info = await upload(item.file, (received) => update({ received }), undefined, item.info);
    update({ info, received: info.received, done: true });
  } catch (e) {
    update({ error: (e as Error).message });
  }
}

async function remove(item: Pending) {
  if (item.info) await del(`/api/uploads/${item.info.id}`).catch(() => {});
  pending = pending.filter((p) => p.key !== item.key);
}

async function browse(path: string | null) {
  error = "";
  try {
    const res = await get<{ path: string | null; roots: string[]; entries: Entry[] }>(
      `/api/admin/browse${qs({ path })}`,
    );
    browsePath = res.path;
    roots = res.roots;
    entries = res.entries;
  } catch (e) {
    error = (e as Error).message;
  }
}

let browsed = false;
$effect(() => {
  if (from === "server" && !browsed) {
    browsed = true;
    browse(null);
  }
});

function togglePick(path: string) {
  picked = picked.includes(path) ? picked.filter((p) => p !== path) : [...picked, path];
}

async function start() {
  if (!kind) return;
  starting = true;
  error = "";
  try {
    await post("/api/jobs", {
      libraryId,
      kind: kind.id,
      ...(from === "upload"
        ? { uploads: pending.map((p) => p.info?.id).filter(Boolean) }
        : { paths: picked }),
      options,
    });
    pending = [];
    picked = [];
    await refreshJobs();
  } catch (e) {
    error = (e as Error).message;
  } finally {
    starting = false;
  }
}

const libName = (id: number) => libraries.find((l) => l.id === id)?.name ?? `#${id}`;
const kindName = (id: string) => kinds.find((k) => k.id === id)?.label ?? id;
const percent = (j: Job) =>
  j.progress?.total
    ? Math.min(100, Math.round(((j.progress.done ?? 0) / j.progress.total) * 100))
    : null;
const facts = (s: Record<string, unknown>) =>
  Object.entries(s)
    .filter(([k, v]) => typeof v === "number" && v > 0 && !["parts", "mediaFiles"].includes(k))
    .map(
      ([k, v]) => `${(v as number).toLocaleString()} ${k.replace(/([A-Z])/g, " $1").toLowerCase()}`,
    );
</script>

<div class="page">
  <header>
    <h1 class="title">Import</h1>
    <p class="subtitle">Bring your data in. Imports never change or delete anything where it came from, and running one twice never makes two copies.</p>
  </header>

  {#if error}<p class="error-box">{error}</p>{/if}

  <section class="step">
    <h2><span>1</span> What</h2>
    <div class="kinds">
      {#each kinds as k (k.id)}
        <button class="kind card" class:on={k.id === kindId} onclick={() => (kindId = k.id)} aria-pressed={k.id === kindId}>
          <img src="/brand/apps/{k.app}.svg" alt="" width="40" height="40" />
          <span><strong>{k.label}</strong><small>{k.hint}</small></span>
        </button>
      {/each}
    </div>
  </section>

  {#if kind}
    <section class="step">
      <h2><span>2</span> Into</h2>
      {#if targets.length === 0}
        <p class="muted">You can't write to any {kind.app} library.</p>
      {:else}
        <select class="select narrow" bind:value={libraryId} aria-label="Library">
          {#each targets as l (l.id)}<option value={l.id}>{l.name}{l.ownerId === null ? " (shared)" : ""}</option>{/each}
        </select>
        <small class="path">{targets.find((l) => l.id === libraryId)?.path ?? ""}</small>
      {/if}
      {#if kind.options?.length}
        <div class="opts">
          {#each kind.options as o (o.id)}
            <label class="field"><span>{o.label}</span><input class="input" type={o.secret ? "password" : "text"} autocomplete="off" bind:value={options[o.id]} placeholder={o.placeholder ?? ""} /></label>
          {/each}
        </div>
      {/if}
    </section>

    <section class="step">
      <h2><span>3</span> Files</h2>
      {#if canBrowse}
        <div class="tabs" role="tablist">
          <button role="tab" aria-selected={from === "upload"} onclick={() => (from = "upload")}><Icon name="upload" size={16} /> Upload</button>
          <button role="tab" aria-selected={from === "server"} onclick={() => (from = "server")}><Icon name="server" size={16} /> From the server</button>
        </div>
      {/if}

      {#if from === "upload"}
        <label
          class="drop"
          class:dragging
          ondragover={(e) => { e.preventDefault(); dragging = true; }}
          ondragleave={() => (dragging = false)}
          ondrop={(e) => { e.preventDefault(); dragging = false; if (e.dataTransfer?.files) add(e.dataTransfer.files); }}
        >
          <input type="file" multiple accept={kind.accept} onchange={(e) => { const f = (e.currentTarget as HTMLInputElement).files; if (f) add(f); (e.currentTarget as HTMLInputElement).value = ""; }} />
          <Icon name="upload" size={30} />
          <strong>Drop files here, or choose them</strong>
          <small>{kind.hint} Big files upload in pieces and resume if the connection drops.</small>
        </label>
        {#if pending.length}
          <ul class="files">
            {#each pending as p (p.key)}
              <li>
                <Icon name={p.done ? "check" : p.error ? "alert" : "file"} />
                <span class="grow">
                  <strong>{p.name}</strong>
                  <small>
                    {#if p.error}<span class="bad">{p.error}</span>
                    {:else if p.done}{bytes(p.size)} · uploaded
                    {:else if !p.file}{bytes(p.received)} of {bytes(p.size)} · choose the file again to resume
                    {:else}{bytes(p.received)} of {bytes(p.size)}{/if}
                  </small>
                  {#if !p.done}<div class="bar"><i style:width="{(p.received / p.size) * 100}%"></i></div>{/if}
                </span>
                {#if p.error && p.file}<button class="btn quiet small" onclick={() => run(p)}>Retry</button>{/if}
                <button class="icon-btn" onclick={() => remove(p)} aria-label="Remove"><Icon name="close" size={18} /></button>
              </li>
            {/each}
          </ul>
        {/if}
      {:else}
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
                  <label class="check"><input type="checkbox" checked={picked.includes(e.path)} onchange={() => togglePick(e.path)} /></label>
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
          {#if picked.length}<p class="muted">{plural(picked.length, "item")} chosen</p>{/if}
        </div>
      {/if}

      <div class="go">
        <button class="btn big" disabled={!ready || starting || uploading} onclick={start}>
          <Icon name="import" size={18} /> {uploading ? "Uploading…" : starting ? "Starting…" : "Start import"}
        </button>
      </div>
    </section>
  {/if}

  {#if jobs.length}
    <section class="step">
      <h2>Imports</h2>
      <ul class="jobs">
        {#each jobs as j (j.id)}
          {@const pc = percent(j)}
          <li class="job card">
            <div class="jhead">
              <strong>{kindName(j.kind)}</strong>
              <span class="chip" class:good={j.status === "done"} class:bad={j.status === "failed"} class:accent={j.status === "running"}>{j.status}</span>
              <small>into {libName(j.libraryId)} · {formatDateTime(j.createdAt)}</small>
            </div>
            <small class="inputs">{j.inputs.join(", ")}</small>
            {#if j.status === "running" || j.status === "queued"}
              <div class="bar"><i style:width="{pc ?? 4}%"></i></div>
              <small class="muted">{j.progress?.phase ?? "Waiting"}{pc !== null ? ` · ${pc}%` : ""}{j.progress?.message ? ` · ${j.progress.message}` : ""}</small>
            {:else if j.status === "done" && j.summary}
              <p class="facts">{facts(j.summary).join(" · ") || "Nothing new"}</p>
            {:else if j.error}
              <p class="bad">{j.error}</p>
            {/if}
          </li>
        {/each}
      </ul>
    </section>
  {/if}
</div>

<style>
  .page {
    padding: 28px clamp(16px, 3vw, 36px) 64px;
    max-width: 980px;
  }
  header {
    margin-bottom: 28px;
  }
  .subtitle {
    max-width: 640px;
  }
  .step {
    margin-bottom: 34px;
    display: grid;
    gap: 14px;
    justify-items: start;
  }
  .step > * {
    width: 100%;
  }
  .step > .tabs,
  .step > .narrow {
    width: auto;
  }
  h2 {
    display: flex;
    align-items: center;
    gap: 10px;
    font: 500 22px var(--display);
  }
  h2 span {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    background: var(--accent);
    color: var(--accent-ink);
    font: 700 13px var(--body);
  }
  .kinds {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: 12px;
  }
  .kind {
    display: flex;
    gap: 14px;
    align-items: flex-start;
    padding: 16px;
    text-align: left;
    cursor: pointer;
    transition: border-color 0.15s, box-shadow 0.15s, transform 0.2s var(--ease);
  }
  .kind:hover {
    transform: translateY(-2px);
  }
  .kind.on {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .kind span {
    display: grid;
    gap: 4px;
  }
  .kind small {
    color: var(--muted);
  }
  .opts {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: 12px;
  }
  .drop {
    display: grid;
    justify-items: center;
    gap: 6px;
    padding: 34px 20px;
    border: 1.5px dashed var(--line-strong);
    border-radius: 16px;
    color: var(--muted);
    text-align: center;
    cursor: pointer;
    transition: border-color 0.15s, background 0.15s;
  }
  .drop strong {
    color: var(--ink);
  }
  .drop:hover,
  .drop.dragging {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .drop input {
    display: none;
  }
  .files,
  .jobs,
  .browser ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  .files li {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 12px;
    border-radius: 12px;
    background: var(--surface);
    border: 1px solid var(--line);
  }
  .grow {
    flex: 1;
    display: grid;
    gap: 4px;
    min-width: 0;
  }
  .grow strong {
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
  .browser {
    padding: 10px;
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
    overflow: hidden;
    text-overflow: ellipsis;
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
  .path {
    font-family: var(--mono);
    font-size: 12px;
    overflow-wrap: anywhere;
    margin-top: -6px;
  }
  .narrow {
    min-width: 260px;
  }
  .facts {
    margin: 0;
    color: var(--ink-2);
  }
</style>
