<script lang="ts">
import {
  bytes,
  Dialog,
  del,
  EncryptionSection,
  formatWhen,
  get,
  Icon,
  post,
  type User,
} from "@allod/web-ui";
import { untrack } from "svelte";
import { install } from "./install.svelte.ts";

let {
  open = $bindable(false),
  user,
  usedBytes,
  onSignOut,
  onAdmin,
  onImport,
  apps = [],
  onApp,
}: {
  open?: boolean;
  user: User;
  usedBytes: number;
  onSignOut: () => void;
  onAdmin: () => void;
  /** On a phone, Import is here (the tab bar has Search in its place). */
  onImport?: () => void;
  /** On a phone, the apps without a tab of their own. */
  apps?: { id: string; label: string; mark: string; to: string; empty?: boolean }[];
  onApp?: (to: string) => void;
} = $props();

let current = $state("");
let next = $state("");
let message = $state("");
let error = $state("");

interface AppPassword {
  id: number;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** Made by connecting an app: ends unless used. */
  expiresAt: string | null;
}

// App passwords: for backup apps and file managers that speak WebDAV.
const davAddress = `${location.origin}/dav/`;
let devices: AppPassword[] = $state([]);
let deviceName = $state("");
let created: { name: string; password: string } | null = $state(null);
let deviceError = $state("");
let copied = $state("");

async function loadDevices() {
  try {
    devices = (await get<{ passwords: AppPassword[] }>("/api/me/app-passwords")).passwords;
  } catch (err) {
    deviceError = (err as Error).message;
  }
}

$effect(() => {
  if (open) untrack(loadDevices);
  else created = null;
});

// ---------- what is shared (see spec/sharing.md) ----------

interface ShareView {
  id: number;
  kind: "files" | "album";
  title: string;
  role: "read" | "write";
  /** Shared with this user; null: a link. */
  to: { username: string; displayName: string } | null;
  hasPassword: boolean;
  createdAt: string;
  expiresAt: string | null;
  views: number;
}
let links: ShareView[] = $state([]);
async function loadLinks() {
  try {
    links = (await get<{ shares: ShareView[] }>("/api/shares")).shares;
  } catch {}
}
async function takeBack(l: ShareView) {
  try {
    await del(`/api/shares/${l.id}`);
    await loadLinks();
  } catch (err) {
    deviceError = (err as Error).message;
  }
}
$effect(() => {
  if (open) untrack(loadLinks);
});

async function addDevice(e: SubmitEvent) {
  e.preventDefault();
  deviceError = "";
  try {
    const res = await post<{ password: string; appPassword: AppPassword }>(
      "/api/me/app-passwords",
      { name: deviceName },
    );
    created = { name: res.appPassword.name, password: res.password };
    deviceName = "";
    await loadDevices();
  } catch (err) {
    deviceError = (err as Error).message;
  }
}

async function revoke(device: AppPassword) {
  if (!confirm(`Revoke the app password “${device.name}”? Apps that use it stop working.`)) return;
  deviceError = "";
  try {
    await del(`/api/me/app-passwords/${device.id}`);
    if (created?.name === device.name) created = null;
    await loadDevices();
  } catch (err) {
    deviceError = (err as Error).message;
  }
}

async function copy(what: string, text: string) {
  try {
    await navigator.clipboard.writeText(text);
    copied = what;
    setTimeout(() => {
      if (copied === what) copied = "";
    }, 1500);
  } catch {
    deviceError = "Copying isn't allowed here; select the text and copy it by hand.";
  }
}

async function change(e: SubmitEvent) {
  e.preventDefault();
  error = "";
  message = "";
  try {
    await post("/api/me/password", { current, next });
    current = "";
    next = "";
    message = "Password changed. Other devices are signed out.";
  } catch (err) {
    error = (err as Error).message;
  }
}
</script>

<Dialog bind:open title={user.displayName} width={440}>
  <p class="who">@{user.username}{user.isAdmin ? " · admin" : ""}</p>
  {#if apps.length && onApp}
    <nav class="apps phone-only" aria-label="More apps">
      {#each apps as a, i (a.id)}
        <button class="app" class:empty={a.empty} title={a.empty ? "Nothing yet" : undefined} data-autofocus={i === 0 ? "" : undefined} onclick={() => { open = false; onApp(a.to); }}><img src={a.mark} alt="" width="30" height="30" /><span>{a.label}</span></button>
      {/each}
      {#if onImport}<button class="app" onclick={() => { open = false; onImport(); }}><span class="ico"><Icon name="import" size={24} /></span><span>Import</span></button>{/if}
    </nav>
  {/if}
  <div class="use">
    <span>Storage</span>
    <strong>{bytes(usedBytes)}{user.quotaBytes ? ` of ${bytes(user.quotaBytes)}` : ""}</strong>
    {#if user.quotaBytes}<div class="bar"><i style:width="{Math.min(100, (usedBytes / user.quotaBytes) * 100)}%"></i></div>{/if}
  </div>
  {#if install.way}
    <div class="install">
      <img src="/icons/icon-192.png" alt="" width="40" height="40" />
      <span>
        <strong>Allod on this device</strong>
        {#if install.way === "ios"}
          <small>In Safari, tap Share, then “Add to Home Screen”. Allod then opens like an app.</small>
        {:else}
          <small>Opens like an app, in its own window, from your home screen or dock.</small>
        {/if}
      </span>
      {#if install.way === "prompt"}<button class="btn small" onclick={() => install.prompt()}><Icon name="download" size={16} /> Install</button>{/if}
    </div>
  {/if}
  <EncryptionSection />
  <section class="devices">
    <h3>Devices and apps</h3>
    <p class="muted">Use it in a backup app like PhotoSync (WebDAV) to send your camera roll to Allod.</p>
    {#if created}
      <div class="created">
        <p>The app password for <strong>{created.name}</strong>. It is shown only now: put it into the app.</p>
        {#each [["Address", davAddress], ["Username", user.username], ["Password", created.password]] as [label, value] (label)}
          <div class="row">
            <span>{label}</span>
            <code>{value}</code>
            <button type="button" class="btn small quiet" onclick={() => copy(label, value)}>{copied === label ? "Copied" : "Copy"}</button>
          </div>
        {/each}
        <button type="button" class="btn small ghost" onclick={() => (created = null)}>Done</button>
      </div>
    {/if}
    <form onsubmit={addDevice} class="add">
      <input class="input" bind:value={deviceName} placeholder="Name, like iPhone backup" maxlength="100" required aria-label="Name of the app password" />
      <button class="btn ghost"><Icon name="key" size={16} /> Create app password</button>
    </form>
    {#if deviceError}<p class="error-box">{deviceError}</p>{/if}
    {#if devices.length}
      <ul>
        {#each devices as d (d.id)}
          <li>
            <span>
              <strong>{d.name}</strong>
              <small>{d.lastUsedAt ? `Last used ${formatWhen(d.lastUsedAt)}` : "Not used yet"}{d.expiresAt ? (Date.parse(d.expiresAt) < Date.now() ? " · ended" : ` · ends ${formatWhen(d.expiresAt)} unless used`) : ""}</small>
            </span>
            <button type="button" class="btn small quiet" onclick={() => revoke(d)}>Revoke</button>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
  {#if links.length}
    <section class="devices">
      <h3>Shared</h3>
      <p class="muted">Files, folders and albums you share, with people here or by a link for anyone who has it. Taking one back ends it at once.</p>
      <ul>
        {#each links as l (l.id)}
          <li>
            <span>
              <strong><Icon name={l.kind === "album" ? "album" : "link"} size={14} /> {l.title}</strong>
              <small>
                {l.to ? `With ${l.to.displayName || l.to.username}` : "By link"} · {l.role === "write" ? "can edit" : "can view"} · since {formatWhen(l.createdAt)}{l.expiresAt ? (Date.parse(l.expiresAt) < Date.now() ? " · ended" : ` · ends ${formatWhen(l.expiresAt)}`) : ""}{l.hasPassword ? " · with a password" : ""}{l.to ? "" : ` · downloaded ${l.views}×`}
              </small>
            </span>
            <button type="button" class="btn small quiet" onclick={() => takeBack(l)}>Take back</button>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
  <form onsubmit={change} class="pw">
    <h3>Change password</h3>
    <label class="field"><span>Current password</span><input class="input" type="password" bind:value={current} autocomplete="current-password" required /></label>
    <label class="field"><span>New password</span><input class="input" type="password" bind:value={next} minlength="8" autocomplete="new-password" required /></label>
    {#if error}<p class="error-box">{error}</p>{/if}
    {#if message}<p class="ok">{message}</p>{/if}
    <button class="btn ghost">Change password</button>
  </form>
  {#snippet actions()}
    {#if user.isAdmin}<button class="btn quiet" onclick={() => { open = false; onAdmin(); }}>Admin</button>{/if}
    <button class="btn ghost" onclick={onSignOut}>Sign out</button>
  {/snippet}
</Dialog>

<style>
  .install {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px;
    border-radius: 12px;
    background: var(--surface-2);
    margin-bottom: 16px;
  }
  .install img {
    border-radius: 9px;
    flex: none;
  }
  .install span {
    flex: 1;
    display: grid;
    gap: 2px;
  }
  .install small {
    color: var(--muted);
  }
  .who {
    margin: -10px 0 0;
    color: var(--muted);
  }
  .use {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 8px;
    padding: 14px 16px;
    border-radius: 12px;
    background: var(--hover);
  }
  .use .bar {
    grid-column: 1 / -1;
  }
  .pw {
    display: grid;
    gap: 12px;
    justify-items: start;
  }
  .pw label {
    width: 100%;
  }
  h3 {
    font: 600 15px var(--body);
  }
  .devices {
    display: grid;
    gap: 10px;
    margin: 16px 0;
  }
  .devices h3,
  .devices p {
    margin: 0;
  }
  .muted,
  .devices small {
    color: var(--muted);
  }
  .created {
    display: grid;
    gap: 8px;
    justify-items: start;
    padding: 12px;
    border-radius: 12px;
    background: var(--surface-2);
  }
  .created .row {
    display: grid;
    grid-template-columns: 70px 1fr auto;
    align-items: center;
    gap: 8px;
    width: 100%;
  }
  .created code {
    font: 13px var(--mono);
    overflow-wrap: anywhere;
    user-select: all;
  }
  .add {
    display: flex;
    gap: 8px;
  }
  .add .input {
    flex: 1;
    min-width: 0;
  }
  .devices ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 4px;
  }
  .devices li {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 0;
    border-top: 1px solid var(--line);
  }
  .devices li span {
    flex: 1;
    display: grid;
  }
  .ok {
    color: var(--good);
    margin: 0;
  }
  .phone-only {
    display: none;
  }
  @media (max-width: 820px) {
    .phone-only {
      display: inline-flex;
    }
  }
  .app.empty {
    color: var(--muted);
  }
  .app.empty img {
    opacity: 0.4;
    filter: grayscale(1);
  }
  .apps {
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 6px;
    margin: 4px 0 16px;
  }
  @media (max-width: 820px) {
    .apps.phone-only {
      display: grid;
    }
  }
  .app {
    display: grid;
    justify-items: center;
    gap: 4px;
    padding: 10px 4px;
    border: 0;
    border-radius: 12px;
    background: var(--hover);
    color: var(--ink);
    font: 500 12px inherit;
    cursor: pointer;
  }
  .app .ico {
    width: 30px;
    height: 30px;
    display: grid;
    place-items: center;
  }
</style>
