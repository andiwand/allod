<script lang="ts">
import { Dialog, del, get, Icon, patch, post, put, type User } from "@allod/web-ui";

interface Lib {
  id: number;
  app: "photos" | "messages" | "files" | "mail" | "notes" | "calendar" | "contacts";
  name: string;
  path: string;
  ownerId: number | null;
  members: { userId: number; role: "read" | "write" }[];
  inPlace: { folder: string; imports: string; write: boolean } | null;
}

let { onChange }: { onChange: () => void } = $props();

let libs: Lib[] = $state([]);
let users: User[] = $state([]);
let error = $state("");
let creating = $state(false);
let editing: Lib | null = $state(null);
let removing: Lib | null = $state(null);
let form = $state({
  app: "photos" as "photos" | "messages" | "files" | "mail" | "notes" | "calendar" | "contacts",
  name: "",
  path: "",
  folder: "",
  write: false,
});
const blank = () => ({ app: "photos" as const, name: "", path: "", folder: "", write: false });
/** What to send about a folder read in place: set it, end it, or leave it. */
const inPlaceOf = (was: Lib["inPlace"] | undefined) =>
  form.app !== "photos"
    ? {}
    : form.folder.trim()
      ? { inPlace: { folder: form.folder.trim(), write: form.write } }
      : was
        ? { inPlace: null }
        : {};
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

const owner = (l: Lib) => users.find((u) => u.id === l.ownerId);
const userName = (id: number) => users.find((u) => u.id === id)?.displayName ?? `#${id}`;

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

async function save() {
  if (!editing) return;
  formError = "";
  try {
    await patch(`/api/admin/libraries/${editing.id}`, {
      name: form.name,
      path: form.path,
      ...inPlaceOf(editing.inPlace),
    });
    await load();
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

{#snippet inPlaceFields()}
  <fieldset class="inplace">
    <legend>An existing photo folder</legend>
    <label class="field">
      <span>Read in place</span>
      <input class="input" bind:value={form.folder} placeholder="/photos/anna" />
      <small>
        Allod shows the photos in this folder as they are: nothing is renamed or moved, its folders are the albums, and
        imports go to its <code>Imports/</code> subfolder. Allod's own notes stay in the folder above. Leave empty for a
        library Allod lays out itself.
      </small>
    </label>
    {#if form.folder.trim()}
      <label class="check">
        <input type="checkbox" bind:checked={form.write} />
        <span>Allod may delete and replace files there<small>Without this, deleting a photo only hides it, and the better of two copies is shown, the other hidden.</small></span>
      </label>
    {/if}
  </fieldset>
{/snippet}

<div class="bar-top">
  <p class="muted">Every user has their own libraries and files. Shared libraries and folders live where you choose; the people you add can look at them or change them.</p>
  <button class="btn" onclick={() => { form = blank(); formError = ""; creating = true; }}><Icon name="plus" size={18} /> Library or folder</button>
</div>
{#if error}<p class="error-box">{error}</p>{/if}

<div class="grid">
  {#each libs as l (l.id)}
    <article class="card lib">
      <img src="/brand/apps/{l.app}.svg" alt="" width="40" height="40" />
      <div class="info">
        <strong>{l.name}</strong>
        <small>{l.ownerId !== null ? `${owner(l)?.displayName ?? "?"}'s` : "Shared"} · {l.app}</small>
        <code title={l.path}>{l.path}</code>
        {#if l.inPlace}<small>Reads <code>{l.inPlace.folder}</code> in place{l.inPlace.write ? "; may change files there" : ""}</small>{/if}
        {#if l.members.length}
          <div class="members">
            {#each l.members as m (m.userId)}<span class="chip">{userName(m.userId)} · {m.role}</span>{/each}
          </div>
        {/if}
      </div>
      <div class="acts">
        <button class="btn quiet small" onclick={() => { form = { app: l.app, name: l.name, path: l.path, folder: l.inPlace?.folder ?? "", write: l.inPlace?.write ?? false }; formError = ""; editing = l; }}>Edit</button>
        <button class="icon-btn" onclick={() => { formError = ""; removing = l; }} aria-label="Forget {l.name}"><Icon name="trash" size={18} /></button>
      </div>
    </article>
  {/each}
</div>

<Dialog bind:open={creating} title="New library or folder" width={500}>
  <form class="form" id="lib-form" onsubmit={(e) => { e.preventDefault(); create(); }}>
    <div class="tabs" role="tablist">
      <button type="button" role="tab" aria-selected={form.app === "photos"} onclick={() => (form.app = "photos")}>Photos</button>
      <button type="button" role="tab" aria-selected={form.app === "messages"} onclick={() => (form.app = "messages")}>Messages</button>
      <button type="button" role="tab" aria-selected={form.app === "files"} onclick={() => (form.app = "files")}>Files</button>
      <button type="button" role="tab" aria-selected={form.app === "mail"} onclick={() => (form.app = "mail")}>Mail</button>
      <button type="button" role="tab" aria-selected={form.app === "notes"} onclick={() => (form.app = "notes")}>Notes</button>
      <button type="button" role="tab" aria-selected={form.app === "calendar"} onclick={() => (form.app = "calendar")}>Calendar</button>
      <button type="button" role="tab" aria-selected={form.app === "contacts"} onclick={() => (form.app = "contacts")}>Contacts</button>
    </div>
    {#if form.app === "files"}<p class="muted">A folder on the server, shown as it is in Files to the people you add: to look at, or to change.</p>{/if}
    <label class="field"><span>Name</span><input class="input" bind:value={form.name} placeholder="Family" required /></label>
    <label class="field"><span>Folder on the server</span><input class="input" bind:value={form.path} placeholder="/data/shared/family" required /><small>An existing folder works too: Allod reads what is there.</small></label>
    {#if form.app === "photos"}{@render inPlaceFields()}{/if}
    {#if formError}<p class="error-box">{formError}</p>{/if}
  </form>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (creating = false)}>Cancel</button>
    <button class="btn" type="submit" form="lib-form">Create</button>
  {/snippet}
</Dialog>

{#if editing}
  {@const lib = editing}
  <Dialog bind:open={() => true, (v) => !v && (editing = null)} title={lib.name} width={540}>
    <form class="form" onsubmit={(e) => { e.preventDefault(); save(); }}>
      <label class="field"><span>Name</span><input class="input" bind:value={form.name} /></label>
      <label class="field"><span>Folder on the server</span><input class="input" bind:value={form.path} /><small>Moving the folder is up to you; this only tells Allod where it is.</small></label>
      {#if lib.app === "photos"}{@render inPlaceFields()}{/if}
      <button class="btn ghost small" type="submit">Save</button>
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
    {#if formError}<p class="error-box">{formError}</p>{/if}
    {#snippet actions()}<button class="btn" onclick={() => (editing = null)}>Done</button>{/snippet}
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
  .inplace {
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 10px 14px 14px;
    display: grid;
    gap: 12px;
    margin: 0;
  }
  .inplace legend {
    font-weight: 600;
    font-size: 13px;
    padding: 0 4px;
  }
  .check span {
    display: grid;
  }
  .check small {
    color: var(--muted);
  }
  .info small code {
    color: var(--muted);
    white-space: normal;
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
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(340px, 100%), 1fr));
    gap: 12px;
  }
  .lib {
    display: flex;
    gap: 14px;
    padding: 16px;
    align-items: flex-start;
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
  .acts {
    display: flex;
    align-items: center;
  }
  .form {
    display: grid;
    gap: 12px;
    justify-items: start;
  }
  .form > .field,
  .form > .inplace,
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
