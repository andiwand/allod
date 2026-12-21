<script lang="ts">
import { Avatar, Dialog, del, get, Icon, patch, post, put, type User } from "@allod/web-ui";

interface Lib {
  id: number;
  app: "photos" | "messages" | "files" | "mail" | "notes" | "calendar" | "contacts";
  name: string;
  path: string;
  ownerId: number | null;
  members: { userId: number; role: "read" | "write" }[];
  inPlace: { folder: string; imports: string; write: boolean } | null;
  /** Anything in it yet. */
  filled: boolean;
}

let { onChange }: { onChange: () => void } = $props();

let libs: Lib[] = $state([]);
let users: User[] = $state([]);
let error = $state("");
let creating = $state(false);
let editing: Lib | null = $state(null);
let removing: Lib | null = $state(null);
let form = $state({
  /** Whose it is: a user's id, or "" for shared. */
  ownerId: "",
  app: "photos" as "photos" | "messages" | "files" | "mail" | "notes" | "calendar" | "contacts",
  name: "",
  path: "",
  folder: "",
  write: false,
});
const blank = () => ({
  ownerId: "",
  app: "photos" as const,
  name: "",
  path: "",
  folder: "",
  write: false,
});
/** Photos: a library Allod lays out, or a folder people already have, read in place. */
let mode = $state<"layout" | "inplace">("layout");
/** What the folder in question holds, and whether Allod can write there. */
let check = $state<Survey | null>(null);
/** Allod's own folder was given by hand: don't put the suggested one over it. */
let pathTouched = false;
const inside = (a: string, b: string) => isIn(a, b) || isIn(b, a);

/** Looks at the folder given (names only), for the hints below it. */
async function checkFolder() {
  const p = (mode === "inplace" ? form.folder : form.path).trim();
  if (form.app !== "photos" || !p.startsWith("/")) {
    check = null;
    return;
  }
  try {
    const s = await get<Survey>(
      `/api/admin/survey?path=${encodeURIComponent(p)}${form.ownerId ? `&owner=${form.ownerId}` : ""}${editing ? `&except=${editing.id}` : ""}`,
    );
    check = s;
    // Allod's own folder: the one it suggests, unless it was given or still fits.
    if (mode === "inplace" && !pathTouched && (!editing || !form.path || inside(form.path, p)))
      form.path = s.spare;
  } catch {
    check = null;
  }
}
const looksExisting = $derived(
  mode === "layout" && !!check?.exists && !!check.apps.some((a) => a.app === "photos" && a.inPlace),
);

/** The folder given turned out to hold photos: read it in place instead. */
function readInPlace() {
  formError = "";
  form.folder = form.path;
  form.path = "";
  mode = "inplace";
  pathTouched = false;
  checkFolder();
}

/** What to send about a folder read in place: set it, end it, or leave it. */
const inPlaceOf = (was: Lib["inPlace"] | undefined) =>
  form.app !== "photos"
    ? {}
    : mode === "inplace" && form.folder.trim()
      ? { inPlace: { folder: form.folder.trim(), write: form.write } }
      : was
        ? { inPlace: null }
        : {};

/** Brings an error into view where it appears (the dialog may be scrolled). */
function reveal(node: HTMLElement) {
  node.scrollIntoView({ block: "nearest", behavior: "smooth" });
}
/** The form as it was opened: Done saves only when something differs. */
let opening = $state("");
const snapshot = () =>
  JSON.stringify([form.name, form.path, form.ownerId, form.folder, form.write, mode]);
let formError = $state("");
let addUser = $state("");
let addRole = $state<"read" | "write">("read");

async function load() {
  try {
    libs = (await get<{ libraries: Lib[] }>("/api/admin/libraries")).libraries;
    users = (await get<{ users: User[] }>("/api/admin/users")).users;
    if (editing) editing = libs.find((l) => l.id === editing?.id) ?? null;
  } catch (e) {
    error = (e as Error).message;
  }
}
load();

const userName = (id: number) => users.find((u) => u.id === id)?.displayName ?? `#${id}`;

/** The apps in the order they are shown. */
const APPS: Lib["app"][] = ["files", "photos", "mail", "messages", "notes", "calendar", "contacts"];
const APP_NAMES: Record<Lib["app"], string> = {
  files: "Files",
  photos: "Photos",
  mail: "Mail",
  messages: "Messages",
  notes: "Notes",
  calendar: "Calendar",
  contacts: "Contacts",
};
/** What has something in it first, then by app. */
const byApp = (a: Lib, b: Lib) =>
  Number(b.filled) - Number(a.filled) ||
  APPS.indexOf(a.app) - APPS.indexOf(b.app) ||
  a.name.localeCompare(b.name);
const parentOf = (p: string) => p.replace(/\/+$/, "").replace(/\/[^/]*$/, "") || "/";
/** A long path by its end, which tells folders apart: "…/users/anna/photos". */
const short = (p: string) => {
  const parts = p.split("/");
  return p.length > 44 && parts.length > 4 ? `…/${parts.slice(-3).join("/")}` : p;
};
const baseOf = (p: string) => p.replace(/\/+$/, "").split("/").pop() ?? "";
/** A library where Allod puts it: a folder named after its app, in the given folder. */
const isDefault = (l: Lib, home: string) =>
  !l.inPlace && parentOf(l.path) === home && baseOf(l.path) === l.app;

/** Each user's own libraries, as one folder: the folder most of them are in (users/<name>). */
const homes = $derived(
  users
    .map((user) => {
      const own = libs.filter((l) => l.ownerId === user.id).sort(byApp);
      const counts = new Map<string, number>();
      for (const l of own)
        if (baseOf(l.path) === l.app)
          counts.set(parentOf(l.path), (counts.get(parentOf(l.path)) ?? 0) + 1);
      const home =
        [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? (own[0] ? parentOf(own[0].path) : "");
      return { user, libs: own, home, elsewhere: own.filter((l) => !isDefault(l, home)) };
    })
    .filter((h) => h.libs.length),
);
const shared = $derived(libs.filter((l) => l.ownerId === null));
/** Libraries by the folder they show: one line for a disk with Files and Photos on it. */
const places = (list: Lib[]) => {
  const by = new Map<string, Lib[]>();
  for (const l of list) {
    const where = l.inPlace?.folder ?? l.path;
    by.set(where, [...(by.get(where) ?? []), l]);
  }
  return [...by];
};
const isIn = (p: string, root: string) =>
  p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`);

interface Folder {
  root: string;
  name: string;
  libs: Lib[];
  /** Who may use it: their role, or the apps they have when it differs between them. */
  people: { userId: number; role: Lib["members"][number]["role"] | null; apps: Lib["app"][] }[];
}

/**
 * Shared libraries by the folder they are in: one read in place by its folder, the others by
 * their own; libraries named after their app beside each other (a former user's) by the
 * folder that holds them. A folder inside another one belongs to it.
 */
const folders = $derived.by(() => {
  const placeOf = new Map(shared.map((l) => [l.id, l.inPlace?.folder ?? l.path]));
  const roots = new Set(placeOf.values());
  const appNamed = shared.filter((l) => !l.inPlace && baseOf(l.path) === l.app);
  for (const l of appNamed) {
    const parent = parentOf(l.path);
    if (roots.has(parent) || appNamed.filter((o) => parentOf(o.path) === parent).length > 1)
      placeOf.set(l.id, parent);
  }
  const keys = [...new Set(placeOf.values())].sort((a, b) => a.length - b.length);
  const groups = new Map<string, Lib[]>();
  for (const l of [...shared].sort(byApp)) {
    const place = placeOf.get(l.id) as string;
    const root = keys.find((k) => isIn(place, k)) ?? place;
    groups.set(root, [...(groups.get(root) ?? []), l]);
  }
  return [...groups]
    .map(([root, list]): Folder => {
      const at = list.filter((l) => (l.inPlace?.folder ?? l.path) === root);
      const ids = [...new Set(list.flatMap((l) => l.members.map((m) => m.userId)))];
      return {
        root,
        name: (at.find((l) => l.app === "files") ?? at[0])?.name ?? (baseOf(root) || root),
        libs: list,
        people: ids.map((userId) => {
          const roles = list.map((l) => l.members.find((m) => m.userId === userId)?.role);
          const same = roles.every((r) => r === roles[0]) ? (roles[0] ?? null) : null;
          return { userId, role: same, apps: list.filter((_, i) => roles[i]).map((l) => l.app) };
        }),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
});
let opened: string | null = $state(null);
const openedFolder = $derived(folders.find((f) => f.root === opened));
const roleName = (r: "read" | "write") => (r === "write" ? "can change" : "can view");

interface Suggestion {
  app: Lib["app"];
  path: string;
  inPlace?: string;
  found: string;
  clashes?: Lib["app"][];
  existing?: { id: number; name: string };
}
interface Survey {
  path: string;
  exists: boolean;
  writable: boolean;
  spare: string;
  spareWritable: boolean;
  name: string;
  apps: Suggestion[];
  partial: boolean;
  notes: string[];
}

/** Adding a folder: where it is, what is in it, which apps show it, and to whom. */
let adding = $state(false);
let place = $state({ path: "", name: "", owner: "", looking: false, busy: false });
let found = $state<Survey | null>(null);
let chosen: boolean[] = $state([]);
let people: { userId: number; role: "read" | "write" }[] = $state([]);

function openAdd(path = "", owner = "") {
  place = { path, name: "", owner, looking: false, busy: false };
  viewing = null;
  found = null;
  chosen = [];
  people = [];
  addUser = "";
  formError = "";
  opened = null;
  adding = true;
  if (path) look();
}

async function look() {
  formError = "";
  place.looking = true;
  try {
    const s = await get<Survey>(
      `/api/admin/survey?path=${encodeURIComponent(place.path.trim())}${place.owner ? `&owner=${place.owner}` : ""}`,
    );
    found = s;
    // Photos reading the whole folder, or the libraries inside it: Photos, unless there is more
    // than a Notes folder in there (a former server's layout, say).
    const whole = s.apps.find((a) => a.clashes && !a.existing);
    const inPlace = !!whole?.clashes?.every((c) => c === "notes");
    chosen = s.apps.map((a) =>
      a.existing ? false : !whole || a.app === "files" ? true : a === whole ? inPlace : !inPlace,
    );
    if (!place.name) place.name = s.name;
  } catch (e) {
    found = null;
    formError = (e as Error).message;
  } finally {
    place.looking = false;
  }
}

/** Ticking Photos in place unticks the libraries inside the folder, and the other way round. */
function choose(i: number, on: boolean) {
  if (!found) return;
  const whole = found.apps.findIndex((a) => a.clashes && !a.existing);
  chosen[i] = on;
  if (!on || whole < 0) return;
  if (i === whole)
    chosen = chosen.map((c, j) => (found?.apps[j]?.app === "files" || j === i ? c : false));
  else if (found.apps[i]?.app !== "files") chosen[whole] = false;
}

/** Makes a library for every app chosen, then gives each of them to the people chosen. */
async function addFolder() {
  if (!found) return;
  formError = "";
  place.busy = true;
  try {
    // Photos first: reading a folder in place is what the server may refuse.
    const picks = found.apps
      .filter((a, i) => chosen[i] && !a.existing)
      .sort((a, b) => Number(!a.inPlace) - Number(!b.inPlace));
    for (const a of picks) {
      const { library } = await post<{ library: Lib }>("/api/admin/libraries", {
        app: a.app,
        name: place.name.trim() || found.name,
        path: a.path,
        ...(a.inPlace ? { inPlace: { folder: a.inPlace, write: false } } : {}),
        ownerId: place.owner ? Number(place.owner) : null,
      });
      for (const p of people)
        await put(`/api/admin/libraries/${library.id}/members`, { userId: p.userId, role: p.role });
    }
    adding = false;
    await load();
    onChange();
  } catch (e) {
    formError = (e as Error).message;
    await load();
  } finally {
    place.busy = false;
  }
}
const picked = $derived(found ? found.apps.filter((a, i) => chosen[i] && !a.existing).length : 0);

/** Gives a shared folder's libraries to one user as their own (they then show with theirs). */
async function moveFolder(f: Folder, owner: string) {
  if (!owner) return;
  formError = "";
  try {
    for (const l of f.libs) await patch(`/api/admin/libraries/${l.id}`, { ownerId: Number(owner) });
    opened = null;
    await load();
    onChange();
  } catch (e) {
    formError = (e as Error).message;
    await load();
  }
}

/** Gives someone the same access to every library of a folder; null takes it away. */
async function setFolderMember(f: Folder, userId: number, role: "read" | "write" | null) {
  formError = "";
  try {
    for (const l of f.libs) await put(`/api/admin/libraries/${l.id}/members`, { userId, role });
    addUser = "";
    await load();
    onChange();
  } catch (e) {
    formError = (e as Error).message;
    await load();
  }
}
let viewing: number | null = $state(null);
const viewed = $derived(homes.find((h) => h.user.id === viewing));

function openLib(l: Lib) {
  form = {
    ownerId: l.ownerId === null ? "" : String(l.ownerId),
    app: l.app,
    name: l.name,
    path: l.path,
    folder: l.inPlace?.folder ?? "",
    write: l.inPlace?.write ?? false,
  };
  formError = "";
  viewing = null;
  opened = null;
  mode = l.inPlace ? "inplace" : "layout";
  check = null;
  pathTouched = false;
  editing = l;
  opening = snapshot();
  if (l.app === "photos") checkFolder();
}

async function create() {
  formError = "";
  try {
    await post("/api/admin/libraries", {
      app: form.app,
      name: form.name,
      path: form.path,
      ...inPlaceOf(undefined),
    });
    creating = false;
    await load();
    onChange();
  } catch (e) {
    formError = (e as Error).message;
  }
}

/** Done: saves what was changed, then closes; a refusal keeps it open, saying why. */
async function finish() {
  if (!editing) return;
  if (snapshot() === opening) {
    editing = null;
    return;
  }
  formError = "";
  try {
    const ownerId = form.ownerId ? Number(form.ownerId) : null;
    await patch(`/api/admin/libraries/${editing.id}`, {
      name: form.name,
      path: form.path,
      ...(ownerId !== editing.ownerId ? { ownerId } : {}),
      ...inPlaceOf(editing.inPlace),
    });
    await load();
    editing = null;
    onChange();
  } catch (e) {
    formError = (e as Error).message;
  }
}

async function setMember(userId: number, role: "read" | "write" | null) {
  if (!editing) return;
  try {
    await put(`/api/admin/libraries/${editing.id}/members`, { userId, role });
    addUser = "";
    await load();
    onChange();
  } catch (e) {
    formError = (e as Error).message;
  }
}

async function remove() {
  if (!removing) return;
  formError = "";
  try {
    await del(`/api/admin/libraries/${removing.id}`);
    removing = null;
    await load();
    onChange();
  } catch (e) {
    formError = (e as Error).message;
  }
}
</script>

{#snippet photoFields(edit: boolean)}
  <div class="choice" role="radiogroup" aria-label="Which photos">
    <label class="radio" class:on={mode === "layout"}>
      <input type="radio" name="photo-mode" checked={mode === "layout"} onchange={() => { mode = "layout"; if (form.folder && !form.path) form.path = form.folder; checkFolder(); }} />
      <span><strong>Allod lays it out</strong><small>A new or empty folder: Allod puts the photos in it, by year and month.</small></span>
    </label>
    <label class="radio" class:on={mode === "inplace"}>
      <input type="radio" name="photo-mode" checked={mode === "inplace"} onchange={() => { mode = "inplace"; if (!form.folder && form.path) readInPlace(); else checkFolder(); }} />
      <span><strong>A folder I already have</strong><small>Shown as it is: nothing renamed or moved, its folders are the albums.</small></span>
    </label>
  </div>
  {#if mode === "layout"}
    <label class="field">
      <span>Folder for the photos</span>
      <input class="input" bind:value={form.path} placeholder="/data/shared/family/photos" required onchange={checkFolder} />
      {#if edit}<small>Moving the folder is up to you; this only tells Allod where it is.</small>{/if}
    </label>
    {#if looksExisting}
      <div class="hint">
        <span>This looks like an existing photo folder ({check?.apps.find((a) => a.inPlace)?.found.replace(", read in place", "")}). Read it in place?</span>
        <button class="btn small" type="button" onclick={readInPlace}>Read it in place</button>
      </div>
    {:else if check && !check.writable}
      <p class="warn">Allod can't write to this folder, and laying out photos means writing there. For photos already in it, choose "A folder I already have".</p>
    {/if}
  {:else}
    <label class="field">
      <span>Your photo folder</span>
      <input class="input" bind:value={form.folder} placeholder="/photos/anna" required onchange={checkFolder} />
      <small>Imports go to its <code>Imports/</code> subfolder.</small>
    </label>
    {#if check && !check.exists}<p class="warn">There is no such folder on the server.</p>{/if}
    <label class="check">
      <input type="checkbox" bind:checked={form.write} />
      <span>Allod may delete and replace files there<small>Without this, deleting a photo only hides it, and the better of two copies is shown, the other hidden.</small></span>
    </label>
    {#if form.write && check?.exists && !check.writable}<p class="warn">The folder is read-only for Allod: deleting and replacing won't work.</p>{/if}
    <details class="more" open={!!check && form.path === check.spare && !check.spareWritable}>
      <summary>More</summary>
      <label class="field">
        <span>Allod's own folder</span>
        <input class="input" bind:value={form.path} oninput={() => (pathTouched = true)} required />
        <small>For its notes: sidecars, albums, <code>allod.toml</code>. Outside the photo folder; Allod picks one in the data folder.</small>
      </label>
      {#if check && form.path === check.spare && !check.spareWritable}<p class="warn">Allod can't write to this folder.</p>{/if}
    </details>
  {/if}
{/snippet}

<div class="bar-top">
  <p class="muted">Every user has a folder of their own, with a library for each app. Shared folders live where you choose; the people you add can look at them or change them.</p>
  <div class="adds">
    <button class="btn ghost" onclick={() => { form = blank(); formError = ""; mode = "layout"; check = null; pathTouched = false; creating = true; }}>One library</button>
    <button class="btn" onclick={() => openAdd()}><Icon name="plus" size={18} /> Add folder</button>
  </div>
</div>
{#if error}<p class="error-box">{error}</p>{/if}

{#snippet owners(value: string, set: (v: string) => void)}
  <label class="field">
    <span>Belongs to</span>
    <select class="select" {value} onchange={(e) => set(e.currentTarget.value)}>
      <option value="">Nobody: shared with the people added</option>
      {#each users as u (u.id)}<option value={String(u.id)}>{u.displayName}, as their own</option>{/each}
    </select>
    <small>{value ? "Shown with their own libraries, also when shared with others. On their quota only if it is in the data folder." : "Counts towards nobody's quota."}</small>
  </label>
{/snippet}

{#snippet chips(list: Lib[])}
  {@const given = list.flatMap((l) => l.members.map((m) => ({ ...m, lib: l })))}
  {#if given.length}
    <div class="members">
      {#each given as m (`${m.lib.id}-${m.userId}`)}
        <span class="chip" title={m.role === "write" ? "can change" : "can view"}>{userName(m.userId)} · {list.length > 1 ? APP_NAMES[m.lib.app] : m.role === "write" ? "can change" : "can view"}</span>
      {/each}
    </div>
  {:else}<span class="muted">—</span>{/if}
{/snippet}

<h2>Users' own</h2>
<div class="card wrap">
  <table class="table">
    <thead><tr><th>User</th><th>Folder</th><th>Apps</th><th>Shared with</th><th></th></tr></thead>
    <tbody>
      {#each homes as h (h.user.id)}
        <tr>
          <td>
            <div class="who">
              <Avatar name={h.user.displayName} />
              <span><strong>{h.user.displayName}</strong><small>@{h.user.username}</small></span>
            </div>
          </td>
          <td>
            <div class="path">
            <code title={h.home}>{short(h.home)}</code>
            {#each places(h.elsewhere) as [where, list] (where)}
                <small><code title={where}>{short(where)}</code>: {list.map((l) => `${APP_NAMES[l.app]}${l.inPlace ? " (read in place)" : ""}`).join(", ")}</small>
              {/each}
            </div>
          </td>
          <td>
            <div class="apps">
              {#each h.libs as l (l.id)}<img src="/brand/apps/{l.app}.svg" alt={l.name} title={l.filled ? l.name : `${l.name}: nothing yet`} class:empty={!l.filled} width="22" height="22" />{/each}
            </div>
          </td>
          <td>{@render chips(h.libs)}</td>
          <td class="actions"><button class="btn quiet small" onclick={() => (viewing = h.user.id)}>Edit</button></td>
        </tr>
      {/each}
    </tbody>
  </table>
</div>

{#if folders.length}
  <h2>Shared folders</h2>
  <div class="card wrap">
    <table class="table">
      <thead><tr><th>Folder</th><th>Apps</th><th>People</th><th></th></tr></thead>
      <tbody>
        {#each folders as f (f.root)}
          <tr>
            <td>
              <div class="path">
                <strong>{f.name}</strong>
                <code title={f.root}>{short(f.root)}</code>
              </div>
            </td>
            <td>
              <div class="apps">
                {#each f.libs as l (l.id)}<img src="/brand/apps/{l.app}.svg" alt={l.name} class:empty={!l.filled} title="{l.name}{l.inPlace ? ' (read in place)' : ''}{l.filled ? '' : ': nothing yet'}" width="22" height="22" />{/each}
              </div>
            </td>
            <td>
              {#if f.people.length}
                <div class="members">
                  {#each f.people as p (p.userId)}
                    <span class="chip">{userName(p.userId)} · {p.role ? roleName(p.role) : p.apps.map((a) => APP_NAMES[a]).join(", ")}</span>
                  {/each}
                </div>
              {:else}<span class="muted">Nobody yet</span>{/if}
            </td>
            <td class="actions"><button class="btn quiet small" onclick={() => { formError = ""; addUser = ""; opened = f.root; }}>Edit</button></td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
{/if}

{#if openedFolder}
  {@const f = openedFolder}
  <Dialog bind:open={() => true, (v) => !v && (opened = null)} title={f.name} width={560}>
    <p class="muted"><code>{f.root}</code></p>
    <div class="form">
      {@render owners("", (v) => moveFolder(f, v))}
      <h3>People</h3>
      {#each f.people as p (p.userId)}
        <div class="member">
          <span>{userName(p.userId)}{#if !p.role}<small> · {p.apps.map((a) => APP_NAMES[a]).join(", ")}</small>{/if}</span>
          <select class="select" value={p.role ?? ""} aria-label="What {userName(p.userId)} can do" onchange={(e) => setFolderMember(f, p.userId, (e.currentTarget as HTMLSelectElement).value as "read" | "write")}>
            {#if !p.role}<option value="" disabled>only some apps</option>{/if}
            <option value="read">can view</option><option value="write">can change</option>
          </select>
          <button class="icon-btn" onclick={() => setFolderMember(f, p.userId, null)} aria-label="Remove {userName(p.userId)}"><Icon name="close" size={18} /></button>
        </div>
      {/each}
      <div class="member">
        <select class="select" bind:value={addUser} aria-label="User">
          <option value="">Add someone…</option>
          {#each users.filter((u) => !f.people.some((p) => p.userId === u.id)) as u (u.id)}
            <option value={String(u.id)}>{u.displayName}</option>
          {/each}
        </select>
        <select class="select" bind:value={addRole} aria-label="What they can do"><option value="read">can view</option><option value="write">can change</option></select>
        <button class="btn small" disabled={!addUser} onclick={() => setFolderMember(f, Number(addUser), addRole)}>Add</button>
      </div>
      <h3>Apps</h3>
    </div>
    <ul class="libs">
      {#each f.libs as l (l.id)}
        {@const where = l.inPlace?.folder ?? l.path}
        <li class:empty={!l.filled}>
          <img src="/brand/apps/{l.app}.svg" alt="" width="28" height="28" />
          <span class="info">
            <strong>{l.name}</strong>
            <code title={where}>{where === f.root ? "the folder itself" : isIn(where, f.root) ? `${where.slice(f.root.length + 1)}/` : short(where)}</code>
            {#if l.inPlace}<small>Read in place{l.inPlace.write ? "; may change files there" : ""}</small>{/if}
            {#if !l.filled}<small>Nothing yet</small>{/if}
          </span>
          <button class="btn quiet small" onclick={() => openLib(l)}>Edit</button>
          <button class="icon-btn" onclick={() => { formError = ""; opened = null; removing = l; }} aria-label="Forget {l.name}"><Icon name="trash" size={18} /></button>
        </li>
      {/each}
    </ul>
    {#if formError}<p class="error-box">{formError}</p>{/if}
    {#snippet actions()}
      <button class="btn ghost" onclick={() => openAdd(f.root)}>Look for more apps</button>
      <button class="btn" onclick={() => (opened = null)}>Done</button>
    {/snippet}
  </Dialog>
{/if}

{#if viewed}
  {@const h = viewed}
  <Dialog bind:open={() => true, (v) => !v && (viewing = null)} title="{h.user.displayName}'s libraries" width={560}>
    <p class="muted">In <code>{h.home}</code>. They come with the account: deleting the user leaves them on the server.</p>
    <ul class="libs">
      {#each h.libs as l (l.id)}
        <li class:empty={!l.filled}>
          <img src="/brand/apps/{l.app}.svg" alt="" width="28" height="28" />
          <span class="info">
            <strong>{l.name}</strong>
            <code title={l.inPlace?.folder ?? l.path}>{isDefault(l, h.home) ? `${baseOf(l.path)}/` : (l.inPlace?.folder ?? l.path)}</code>
            {#if !l.filled}<small>Nothing yet</small>{/if}
            {#if l.members.length}<small>{l.members.map((m) => `${userName(m.userId)} ${m.role === "write" ? "can change" : "can view"}`).join(", ")}</small>{/if}
          </span>
          <button class="btn quiet small" onclick={() => openLib(l)}>Edit</button>
        </li>
      {/each}
    </ul>
    {#snippet actions()}
      <button class="btn ghost" onclick={() => openAdd("", String(h.user.id))}><Icon name="plus" size={16} /> Folder for {h.user.displayName}</button>
      <button class="btn" onclick={() => (viewing = null)}>Done</button>
    {/snippet}
  </Dialog>
{/if}

<Dialog bind:open={adding} title="Add a folder" width={580}>
  <form class="form" id="add-form" onsubmit={(e) => { e.preventDefault(); if (found && found.path === place.path.trim()) addFolder(); else look(); }}>
    <label class="field">
      <span>Folder on the server</span>
      <span class="look">
        <input class="input" bind:value={place.path} placeholder="/data/shared/family" required />
        <button class="btn ghost small" type="button" disabled={!place.path.trim() || place.looking} onclick={look}>{place.looking ? "Looking…" : "Look inside"}</button>
      </span>
      <small>Mount it into the server first. Allod reads the names of what is there, not the files, and moves nothing.</small>
    </label>
    {#if found}
      <label class="field"><span>Name</span><input class="input" bind:value={place.name} /></label>
      {@render owners(place.owner, (v) => { place.owner = v; people = people.filter((p) => String(p.userId) !== v); look(); })}
      <div class="field">
        <span>Show it in</span>
        <ul class="libs found">
          {#each found.apps as a, i (`${a.app}-${a.path}`)}
            {@const where = a.inPlace ?? a.path}
            <li>
              <input type="checkbox" checked={chosen[i]} onchange={(e) => choose(i, e.currentTarget.checked)} disabled={!!a.existing} aria-label={APP_NAMES[a.app]} />
              <img src="/brand/apps/{a.app}.svg" alt="" width="28" height="28" />
              <span class="info">
                <strong>{APP_NAMES[a.app]}</strong>
                <small>{a.existing ? `Added already, as “${a.existing.name}”` : a.found}{where !== found.path ? ` · ${isIn(where, found.path) ? `${where.slice(found.path.length + 1)}/` : where}` : ""}</small>
                {#if a.clashes && !a.existing}<small>Or {[...new Set(a.clashes)].map((c) => APP_NAMES[c]).join(" and ")} inside it: Photos reads the whole folder, which can't hold another library.</small>{/if}
              </span>
            </li>
          {:else}
            <li><span class="muted">Nothing Allod can show is in there.</span></li>
          {/each}
        </ul>
        {#each found.notes as n}<small>{n}</small>{/each}
        {#if found.partial}<small>A big folder: Allod stopped looking after 50,000 names. Each app reads all of it once added.</small>{/if}
        {#if found.apps.some((a, i) => chosen[i] && a.inPlace)}<small>Photos shows the pictures as they are and changes nothing in the folder; allow it to delete there under Edit.</small>{/if}
      </div>
      <div class="field">
        <span>{place.owner ? "Also for" : "People"}</span>
        {#each people as p, i (p.userId)}
          <div class="member">
            <span>{userName(p.userId)}</span>
            <select class="select" bind:value={people[i].role} aria-label="What {userName(p.userId)} can do"><option value="read">can view</option><option value="write">can change</option></select>
            <button class="icon-btn" type="button" onclick={() => (people = people.filter((o) => o.userId !== p.userId))} aria-label="Remove {userName(p.userId)}"><Icon name="close" size={18} /></button>
          </div>
        {/each}
        <div class="member">
          <select class="select" bind:value={addUser} aria-label="User">
            <option value="">Add someone…</option>
            {#each users.filter((u) => String(u.id) !== place.owner && !people.some((p) => p.userId === u.id)) as u (u.id)}<option value={String(u.id)}>{u.displayName}</option>{/each}
          </select>
          <select class="select" bind:value={addRole} aria-label="What they can do"><option value="read">can view</option><option value="write">can change</option></select>
          <button class="btn small" type="button" disabled={!addUser} onclick={() => { people = [...people, { userId: Number(addUser), role: addRole }]; addUser = ""; }}>Add</button>
        </div>
      </div>
    {/if}
    {#if formError}<p class="error-box">{formError}</p>{/if}
  </form>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (adding = false)}>Cancel</button>
    {#if found && found.path === place.path.trim()}
      <button class="btn" type="submit" form="add-form" disabled={!picked || place.busy}>{place.busy ? "Adding…" : picked === 1 ? "Add 1 app" : `Add ${picked} apps`}</button>
    {:else}
      <button class="btn" type="submit" form="add-form" disabled={!place.path.trim() || place.looking}>Look inside</button>
    {/if}
  {/snippet}
</Dialog>

<Dialog bind:open={creating} title="One library" width={500}>
  <form class="form" id="lib-form" onsubmit={(e) => { e.preventDefault(); create(); }}>
    <div class="tabs" role="tablist">
      <button type="button" role="tab" aria-selected={form.app === "photos"} onclick={() => { form.app = "photos"; checkFolder(); }}>Photos</button>
      <button type="button" role="tab" aria-selected={form.app === "messages"} onclick={() => (form.app = "messages")}>Messages</button>
      <button type="button" role="tab" aria-selected={form.app === "files"} onclick={() => (form.app = "files")}>Files</button>
      <button type="button" role="tab" aria-selected={form.app === "mail"} onclick={() => (form.app = "mail")}>Mail</button>
      <button type="button" role="tab" aria-selected={form.app === "notes"} onclick={() => (form.app = "notes")}>Notes</button>
      <button type="button" role="tab" aria-selected={form.app === "calendar"} onclick={() => (form.app = "calendar")}>Calendar</button>
      <button type="button" role="tab" aria-selected={form.app === "contacts"} onclick={() => (form.app = "contacts")}>Contacts</button>
    </div>
    {#if form.app === "files"}<p class="muted">A folder on the server, shown as it is in Files to the people you add: to look at, or to change.</p>{/if}
    <label class="field"><span>Name</span><input class="input" bind:value={form.name} placeholder="Family" required /></label>
    {#if form.app === "photos"}{@render photoFields(false)}
    {:else}<label class="field"><span>Folder on the server</span><input class="input" bind:value={form.path} placeholder="/data/shared/family" required /><small>An existing folder works too: Allod reads what is there.</small></label>{/if}
    {#if formError}<p class="error-box" use:reveal>{formError}</p>{/if}
  </form>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (creating = false)}>Cancel</button>
    <button class="btn" type="submit" form="lib-form">Create</button>
  {/snippet}
</Dialog>

{#if editing}
  {@const lib = editing}
  <Dialog bind:open={() => true, (v) => !v && (editing = null)} title={lib.name} width={540}>
    <form class="form" onsubmit={(e) => { e.preventDefault(); finish(); }}>
      <label class="field"><span>Name</span><input class="input" bind:value={form.name} /></label>
      {#if lib.app === "photos"}{@render photoFields(true)}
      {:else}<label class="field"><span>Folder on the server</span><input class="input" bind:value={form.path} /><small>Moving the folder is up to you; this only tells Allod where it is.</small></label>{/if}
      {@render owners(form.ownerId, (v) => (form.ownerId = v))}
      {#if formError}<p class="error-box" use:reveal>{formError}</p>{/if}
    </form>
    <div class="form">
      <h3>Members</h3>
      {#each lib.members as m (m.userId)}
        <div class="member">
          <span>{userName(m.userId)}</span>
          <select class="select" value={m.role} aria-label="What {userName(m.userId)} can do" onchange={(e) => setMember(m.userId, (e.currentTarget as HTMLSelectElement).value as "read" | "write")}>
            <option value="read">can view</option><option value="write">can add and delete</option>
          </select>
          <button class="icon-btn" onclick={() => setMember(m.userId, null)} aria-label="Remove {userName(m.userId)}"><Icon name="close" size={18} /></button>
        </div>
      {/each}
      <div class="member">
        <select class="select" bind:value={addUser} aria-label="User">
          <option value="">Add someone…</option>
          {#each users.filter((u) => u.id !== lib.ownerId && !lib.members.some((m) => m.userId === u.id)) as u (u.id)}
            <option value={String(u.id)}>{u.displayName}</option>
          {/each}
        </select>
        <select class="select" bind:value={addRole} aria-label="What they can do"><option value="read">can view</option><option value="write">can add and delete</option></select>
        <button class="btn small" disabled={!addUser} onclick={() => setMember(Number(addUser), addRole)}>Add</button>
      </div>
    </div>
    {#snippet actions()}<button class="btn" onclick={finish}>Done</button>{/snippet}
  </Dialog>
{/if}

<Dialog bind:open={() => removing !== null, (v) => !v && (removing = null)} title="Forget {removing?.name}?" width={440}>
  <p>Allod stops showing this library. The folder and every file in it stay on the server, untouched; add it again any time.</p>
  {#if formError}<p class="error-box">{formError}</p>{/if}
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (removing = null)}>Cancel</button>
    <button class="btn danger" onclick={remove}>Forget library</button>
  {/snippet}
</Dialog>

<style>
  .check span {
    display: grid;
  }
  .check small {
    color: var(--muted);
  }
  .bar-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 14px;
    flex-wrap: wrap;
  }
  .muted,
  small {
    color: var(--muted);
  }
  img.empty,
  li.empty img {
    opacity: 0.35;
    filter: grayscale(1);
  }
  .choice {
    display: grid;
    gap: 8px;
    width: 100%;
  }
  .radio {
    display: flex;
    gap: 10px;
    align-items: flex-start;
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-radius: 12px;
    cursor: pointer;
  }
  .radio.on {
    border-color: var(--accent);
    background: var(--hover);
  }
  .radio input {
    margin-top: 3px;
  }
  .radio span {
    display: grid;
    gap: 2px;
  }
  .hint {
    display: flex;
    gap: 10px;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    padding: 10px 12px;
    border-radius: 12px;
    background: var(--hover);
  }
  .warn {
    color: var(--warn);
    font-size: 13px;
  }
  .more {
    width: 100%;
  }
  .more summary {
    cursor: pointer;
    font-weight: 600;
    font-size: 13px;
  }
  .more[open] > .field {
    margin-top: 10px;
  }
  .adds {
    display: flex;
    gap: 8px;
  }
  .look {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  .look .input {
    flex: 1;
  }
  .found li {
    padding: 8px 0;
  }
  .field > small + small {
    margin-top: 4px;
  }
  h2 {
    font: 600 13px var(--body);
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.06em;
    margin: 22px 0 10px;
  }
  .wrap {
    overflow-x: auto;
  }
  .who {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .who span,
  .path {
    display: grid;
    line-height: 1.35;
  }
  .path {
    gap: 2px;
    max-width: 420px;
  }
  .path code {
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .apps {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    min-width: 120px;
  }
  .actions {
    text-align: right;
    white-space: nowrap;
  }
  .libs {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
  }
  .libs li {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 0;
    border-top: 1px solid var(--line);
  }
  .libs li:first-child {
    border-top: 0;
  }
  .info {
    flex: 1;
    display: grid;
    gap: 4px;
    min-width: 0;
  }
  .info code {
    font-size: 12px;
    color: var(--ink-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .members {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 6px;
  }
  .form {
    display: grid;
    gap: 12px;
    justify-items: start;
  }
  .form > .field,
  .form > .member {
    width: 100%;
  }
  h3 {
    font: 600 15px var(--body);
    margin-top: 6px;
  }
  .member {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .member > span {
    flex: 1;
  }
  .member .select {
    width: auto;
    flex: 1 1 140px;
    min-width: 0;
  }
</style>
