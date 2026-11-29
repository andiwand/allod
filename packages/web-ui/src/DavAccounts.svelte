<script lang="ts">
// Accounts a Calendar or Contacts library is kept in step with: iCloud, Fastmail, Nextcloud or
// any CalDAV / CardDAV server, with an app password. Their calendars or address books show here,
// read only, and follow what changes there. See "Calendar and contacts accounts" in
// spec/sources.md.

import { del, get, post } from "./api.ts";
import Dialog from "./Dialog.svelte";
import { formatWhen } from "./format.ts";
import Icon from "./Icon.svelte";

let {
  open = $bindable(false),
  app,
  library,
  onChanged,
}: {
  open: boolean;
  app: "calendar" | "contacts";
  library: number;
  onChanged: () => void;
} = $props();

interface Account {
  name: string;
  url: string;
  username: string;
  every: number;
  deletes: "follow" | "keep";
  hasPassword: boolean;
  lastSync: string | null;
  lastError: string | null;
  job: { status: string; error: string | null } | null;
}
interface Preset {
  id: string;
  label: string;
  url: string;
}

const what = $derived(app === "calendar" ? "calendars" : "address books");
let accounts: Account[] = $state([]);
let presets: Preset[] = $state([]);
let adding = $state(false);
let preset = $state("icloud");
let url = $state("");
let username = $state("");
let password = $state("");
let every = $state(30);
let deletes: "follow" | "keep" = $state("follow");
let busy = $state(false);
let error = $state("");
let removing: Account | undefined = $state();
let alsoCollections = $state(false);

const HINTS: Record<string, string> = {
  icloud:
    "Your Apple ID, and an app-specific password: account.apple.com → Sign-In and Security → App-Specific Passwords.",
  fastmail: "Your Fastmail address, and an app password (Settings → Privacy & Security).",
  other:
    "The server's address (Nextcloud: https://cloud.example.org/remote.php/dav/), your username and an app password.",
};

async function load() {
  try {
    const r = await get<{ accounts: Account[]; presets: Preset[] }>(
      `/api/${app}/${library}/accounts`,
    );
    accounts = r.accounts;
    presets = r.presets;
  } catch (e) {
    error = (e as Error).message;
  }
}

$effect(() => {
  if (!open) return;
  load();
  const t = setInterval(() => {
    if (accounts.some((a) => a.job?.status === "queued" || a.job?.status === "running"))
      load().then(onChanged);
  }, 2000);
  return () => clearInterval(t);
});

$effect(() => {
  const p = presets.find((x) => x.id === preset);
  url = p ? p.url : "";
});

async function add(e: SubmitEvent) {
  e.preventDefault();
  busy = true;
  error = "";
  try {
    await post(`/api/${app}/${library}/accounts`, {
      name: presets.find((x) => x.id === preset)?.label ?? "",
      url,
      username,
      password,
      every,
      deletes,
    });
    adding = false;
    password = "";
    await load();
  } catch (err) {
    error = (err as Error).message;
  } finally {
    busy = false;
  }
}

async function syncNow(a: Account) {
  await post(`/api/${app}/${library}/accounts/${encodeURIComponent(a.name)}/sync`).catch(
    (e: Error) => (error = e.message),
  );
  await load();
}

async function remove() {
  const a = removing;
  if (!a) return;
  try {
    await del(
      `/api/${app}/${library}/accounts/${encodeURIComponent(a.name)}${alsoCollections ? "?collections=1" : ""}`,
    );
    removing = undefined;
    await load();
    onChanged();
  } catch (e) {
    error = (e as Error).message;
  }
}

const status = (a: Account) =>
  a.job?.status === "queued" || a.job?.status === "running"
    ? "Syncing…"
    : a.lastError
      ? a.lastError
      : a.lastSync
        ? `Synced ${formatWhen(a.lastSync)}`
        : "Not synced yet";
</script>

<Dialog bind:open title="Accounts" width={520}>
  <p class="lead">
    Keep {what} from iCloud, Fastmail, Nextcloud or another server here. They are copied in and
    follow what changes there; you change them there (on your phone, for example).
  </p>
  {#if accounts.length}
    <ul class="list">
      {#each accounts as a (a.name)}
        <li>
          <span class="who">
            <strong>{a.name}</strong>
            <small class:bad={!!a.lastError && !a.job?.status?.match(/queued|running/)}>{a.username} · {status(a)}</small>
          </span>
          <button class="icon-btn" title="Sync now" aria-label="Sync {a.name} now" onclick={() => syncNow(a)}><Icon name="refresh" size={16} /></button>
          <button class="icon-btn" title="Remove" aria-label="Remove {a.name}" onclick={() => { removing = a; alsoCollections = false; }}><Icon name="trash" size={16} /></button>
        </li>
      {/each}
    </ul>
  {/if}
  {#if adding}
    <form id="dav-add" class="form" onsubmit={add}>
      <label>Service
        <select class="select" bind:value={preset}>
          {#each presets as p (p.id)}<option value={p.id}>{p.label}</option>{/each}
          <option value="other">Another server (CalDAV / CardDAV)</option>
        </select>
      </label>
      <p class="hint">{HINTS[preset] ?? HINTS.other}</p>
      {#if preset === "other"}
        <input class="input" bind:value={url} placeholder="https://…" aria-label="Server" required />
      {/if}
      <input class="input" bind:value={username} placeholder="Username or address" aria-label="Username" autocomplete="off" required />
      <input class="input" type="password" bind:value={password} placeholder="App password" aria-label="App password" autocomplete="new-password" required />
      <div class="row">
        <label>Sync
          <select class="select" bind:value={every}>
            <option value={15}>every 15 minutes</option>
            <option value={30}>every 30 minutes</option>
            <option value={60}>every hour</option>
            <option value={1440}>once a day</option>
            <option value={0}>only by hand</option>
          </select>
        </label>
        <label>Deleted there
          <select class="select" bind:value={deletes}>
            <option value="follow">deleted here too</option>
            <option value="keep">kept here</option>
          </select>
        </label>
      </div>
      <p class="hint">Google needs its own sign-in; it comes with the Google connection.</p>
    </form>
  {/if}
  {#if error}<p class="error-box">{error}</p>{/if}
  {#snippet actions()}
    {#if adding}
      <button class="btn ghost" onclick={() => (adding = false)}>Cancel</button>
      <button class="btn" type="submit" form="dav-add" disabled={busy}>{busy ? "Signing in…" : "Add"}</button>
    {:else}
      <button class="btn ghost" onclick={() => { adding = true; error = ""; }}><Icon name="plus" size={16} /> Add an account</button>
      <span class="grow"></span>
      <button class="btn" onclick={() => (open = false)}>Done</button>
    {/if}
  {/snippet}
</Dialog>

<Dialog bind:open={() => !!removing, (v) => !v && (removing = undefined)} title="Remove {removing?.name}?" width={440}>
  <p>Its {what} stop following the account. They stay here, to change here, unless you remove them too.</p>
  <label class="check"><input type="checkbox" bind:checked={alsoCollections} /> Remove its {what} here too</label>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (removing = undefined)}>Keep it</button>
    <button class="btn danger" onclick={remove}>Remove</button>
  {/snippet}
</Dialog>

<style>
  .lead {
    margin: 0 0 12px;
    line-height: 1.5;
  }
  .list {
    list-style: none;
    margin: 0 0 12px;
    padding: 0;
  }
  .list li {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 0;
    border-bottom: 1px solid var(--line);
  }
  .who {
    flex: 1;
    display: grid;
    min-width: 0;
  }
  .who small {
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .who small.bad {
    color: var(--bad);
  }
  .form {
    display: grid;
    gap: 10px;
  }
  .form label {
    display: grid;
    gap: 4px;
    font-size: 14px;
  }
  .row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  .hint {
    margin: 0;
    font-size: 13px;
    color: var(--muted);
  }
  .check {
    display: flex;
    gap: 8px;
    align-items: center;
  }
</style>
