<script lang="ts">
import {
  Avatar,
  bytes,
  Dialog,
  del,
  get,
  Icon,
  patch,
  plural,
  post,
  type User,
} from "@allod/web-ui";

type Row = User & { usedBytes: number };

let { me, onChange }: { me: User; onChange: () => void } = $props();

let users: Row[] = $state([]);
let error = $state("");
let editing: Row | null = $state(null);
let creating = $state(false);
let removing: Row | null = $state(null);
let form = $state({
  username: "",
  displayName: "",
  password: "",
  isAdmin: false,
  /** A number input binds a number, or null when empty. */
  quotaGb: null as number | null,
  disabled: false,
  photosPath: "",
  messagesPath: "",
});
let formError = $state("");
let busy = $state(false);

async function load() {
  try {
    users = (await get<{ users: Row[] }>("/api/admin/users")).users;
  } catch (e) {
    error = (e as Error).message;
  }
}
load();

const toBytes = (gb: number | null) =>
  gb === null || Number.isNaN(gb) ? null : Math.round(gb * 1e9);
const toGb = (b: number | null) => (b === null ? null : +(b / 1e9).toFixed(2));

function openNew() {
  form = {
    username: "",
    displayName: "",
    password: "",
    isAdmin: false,
    quotaGb: null,
    disabled: false,
    photosPath: "",
    messagesPath: "",
  };
  formError = "";
  creating = true;
}

function openEdit(u: Row) {
  form = {
    username: u.username,
    displayName: u.displayName,
    password: "",
    isAdmin: u.isAdmin,
    quotaGb: toGb(u.quotaBytes),
    disabled: u.disabled,
    photosPath: "",
    messagesPath: "",
  };
  formError = "";
  editing = u;
}

async function save() {
  busy = true;
  formError = "";
  try {
    if (creating) {
      await post("/api/admin/users", {
        username: form.username,
        displayName: form.displayName,
        password: form.password,
        isAdmin: form.isAdmin,
        quotaBytes: toBytes(form.quotaGb),
        photosPath: form.photosPath,
        messagesPath: form.messagesPath,
      });
      creating = false;
    } else if (editing) {
      await patch(`/api/admin/users/${editing.id}`, {
        displayName: form.displayName,
        isAdmin: form.isAdmin,
        quotaBytes: toBytes(form.quotaGb),
        disabled: form.disabled,
        ...(form.password ? { password: form.password } : {}),
      });
      editing = null;
    }
    await load();
    onChange();
  } catch (e) {
    formError = (e as Error).message;
  } finally {
    busy = false;
  }
}

async function remove() {
  if (!removing) return;
  formError = "";
  try {
    await del(`/api/admin/users/${removing.id}`);
    removing = null;
    await load();
  } catch (e) {
    formError = (e as Error).message;
  }
}

const dialogOpen = $derived(creating || editing !== null);
function closeForm() {
  creating = false;
  editing = null;
}
</script>

<div class="bar-top">
  <p class="muted">{plural(users.length, "account")}. Each has a folder of their own, with a library for each app.</p>
  <button class="btn" onclick={openNew}><Icon name="plus" size={18} /> New user</button>
</div>
{#if error}<p class="error-box">{error}</p>{/if}

<div class="card wrap">
  <table class="table">
    <thead><tr><th>User</th><th>Role</th><th>Storage</th><th></th></tr></thead>
    <tbody>
      {#each users as u (u.id)}
        <tr class:off={u.disabled}>
          <td>
            <div class="user">
              <Avatar name={u.displayName} />
              <span><strong>{u.displayName}</strong><small>@{u.username}{u.id === me.id ? " · you" : ""}</small></span>
            </div>
          </td>
          <td>
            {#if u.disabled}<span class="chip bad">disabled</span>
            {:else if u.isAdmin}<span class="chip accent">admin</span>
            {:else}<span class="chip">user</span>{/if}
          </td>
          <td class="use">
            <span>{bytes(u.usedBytes)}{u.quotaBytes ? ` of ${bytes(u.quotaBytes)}` : ""}</span>
            {#if u.quotaBytes}
              {@const pc = Math.min(100, (u.usedBytes / u.quotaBytes) * 100)}
              <div class="bar"><i style:width="{pc}%" style:background={pc > 90 ? "var(--bad)" : pc > 75 ? "var(--warn)" : ""}></i></div>
            {:else}<small>no limit</small>{/if}
          </td>
          <td class="actions">
            <button class="btn quiet small" onclick={() => openEdit(u)}>Edit</button>
            {#if u.id !== me.id}<button class="icon-btn" onclick={() => { formError = ""; removing = u; }} aria-label="Delete {u.username}"><Icon name="trash" size={18} /></button>{/if}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
</div>

<Dialog
  bind:open={() => dialogOpen, (v) => !v && closeForm()}
  title={creating ? "New user" : `Edit ${editing?.displayName ?? ""}`}
  width={520}
>
  <form class="form" id="user-form" onsubmit={(e) => { e.preventDefault(); save(); }}>
    {#if creating}
      <label class="field"><span>Username</span><input class="input" bind:value={form.username} autocapitalize="off" required /><small>Lower case, used to sign in and for the folder name.</small></label>
    {/if}
    <label class="field"><span>Name</span><input class="input" bind:value={form.displayName} /></label>
    <label class="field">
      <span>{creating ? "Password" : "New password"}</span>
      <input class="input" type="password" bind:value={form.password} minlength="8" required={creating} autocomplete="new-password" />
      {#if !creating}<small>Leave empty to keep it. Changing it signs the user out everywhere.</small>{/if}
    </label>
    <label class="field"><span>Quota (GB)</span><input class="input" type="number" min="0" step="any" bind:value={form.quotaGb} placeholder="No limit" /></label>
    {#if creating}
      <details>
        <summary>Special folders</summary>
        <p class="muted">By default the libraries live in the data folder under <code>users/&lt;username&gt;/</code>. Point them somewhere else, for example a folder that already holds this person's photos.</p>
        <label class="field"><span>Photos folder</span><input class="input" bind:value={form.photosPath} placeholder="/data/users/…/photos" /></label>
        <label class="field"><span>Messages folder</span><input class="input" bind:value={form.messagesPath} placeholder="/data/users/…/messages" /></label>
      </details>
    {/if}
    <label class="check"><input type="checkbox" bind:checked={form.isAdmin} /> Admin: manages users, libraries and the server</label>
    {#if !creating}<label class="check"><input type="checkbox" bind:checked={form.disabled} /> Disabled: can't sign in; files stay</label>{/if}
    {#if formError}<p class="error-box">{formError}</p>{/if}
  </form>
  {#snippet actions()}
    <button class="btn ghost" onclick={closeForm}>Cancel</button>
    <button class="btn" type="submit" form="user-form" disabled={busy}>{creating ? "Create user" : "Save"}</button>
  {/snippet}
</Dialog>

<Dialog bind:open={() => removing !== null, (v) => !v && (removing = null)} title="Delete {removing?.displayName}?" width={440}>
  <p>The account is removed and can't sign in any more. Its libraries and files stay on the server as shared libraries without an owner, so nothing is lost; you can forget them under Libraries.</p>
  {#if formError}<p class="error-box">{formError}</p>{/if}
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (removing = null)}>Cancel</button>
    <button class="btn danger" onclick={remove}>Delete account</button>
  {/snippet}
</Dialog>

<style>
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
  .wrap {
    overflow-x: auto;
  }
  .user {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .user span {
    display: grid;
    line-height: 1.3;
  }
  .use {
    min-width: 180px;
  }
  .use .bar {
    margin-top: 6px;
    max-width: 200px;
  }
  .actions {
    text-align: right;
    white-space: nowrap;
  }
  tr.off td {
    opacity: 0.55;
  }
  .form {
    display: grid;
    gap: 14px;
  }
  details {
    display: grid;
    gap: 10px;
    padding: 10px 14px;
    border-radius: 12px;
    background: var(--hover);
  }
  details[open] {
    padding-bottom: 14px;
  }
  details > * + * {
    margin-top: 10px;
  }
  summary {
    cursor: pointer;
    font-weight: 600;
  }
</style>
