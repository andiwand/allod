<script lang="ts">
// Where the copy goes: a folder on this computer, or one on an Allod server (connected through
// the browser, then a folder chosen there).
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { onDestroy } from "svelte";
import * as api from "./api.ts";
import Glyph from "./Glyph.svelte";
import { poll } from "./poll.ts";

let { onchoose }: { onchoose: (target: api.Target) => void } = $props();

let onServer = $state(false);
let account = $state<api.ServerInfo | null>(null);
const ADDRESS_KEY = "server-address";
const KEEP_KEY = "server-keep";
const keeps: { value: api.Keep; label: string; about: string }[] = [
  {
    value: "keychain",
    label: "In the system's keychain",
    about: "The system may ask you before the app can read it, on a Mac again after each update.",
  },
  {
    value: "file",
    label: "In a file of this app",
    about: "Never asks. Not encrypted: programs you run, and copies of your disk, can read it.",
  },
  {
    value: "nowhere",
    label: "Don't keep it",
    about:
      "Forgotten when the app quits: you connect again each time, as a new entry in Devices and apps.",
  },
];
let address = $state(localStorage.getItem(ADDRESS_KEY) ?? "");
let keep = $state<api.Keep>(
  keeps.find((k) => k.value === localStorage.getItem(KEEP_KEY))?.value ?? "keychain",
);
/** Asked to connect: waiting for the user's answer in the browser. */
let asked = $state<api.Asked | null>(null);
let stopAsking = () => {};
onDestroy(() => stopAsking());
let path = $state("/");
let folders = $state<string[]>([]);
let busy = $state(false);
let error = $state<string | null>(null);

async function run(f: () => Promise<void>) {
  busy = true;
  error = null;
  try {
    await f();
  } catch (e) {
    error = String(e);
  } finally {
    busy = false;
  }
}

async function onThisComputer() {
  const dir = await open({ directory: true, title: "Where the copy goes" });
  if (typeof dir === "string") onchoose({ folder: dir });
}

async function toServer() {
  onServer = true;
  await run(async () => {
    account = await api.serverAccount();
    if (!account) return;
    keep = account.keep;
    await go("/");
  });
}

/** Chosen anew while connected. */
const keepElsewhere = () =>
  run(async () => {
    try {
      account = await api.serverKeep(keep);
      localStorage.setItem(KEEP_KEY, keep);
    } finally {
      // Where it really is: a file when there is no keychain.
      if (account) keep = account.keep;
    }
  });

const connect = () =>
  run(async () => {
    const a = await api.serverConnect(address);
    asked = a;
    localStorage.setItem(ADDRESS_KEY, address);
    localStorage.setItem(KEEP_KEY, keep);
    stopAsking();
    stopAsking = poll(
      async () => {
        const state = await api.serverConnectAnswer(address, a.secret, keep);
        return state === "waiting" ? undefined : state;
      },
      (state) => {
        stop();
        if (state === "denied") error = "It wasn't allowed in the browser.";
        else toServer();
      },
      (e) => {
        stop();
        error = String(e);
      },
    );
    // After the asking began: "Open the page again" helps when no browser opened.
    await openUrl(a.page);
  });

function stop() {
  stopAsking();
  asked = null;
}

const signOut = () =>
  run(async () => {
    await api.serverSignOut();
    account = null;
    folders = [];
    path = "/";
  });

async function go(to: string) {
  folders = await api.serverFolders(to);
  path = to;
}

const up = () => run(() => go(path.replace(/\/[^/]+\/?$/, "") || "/"));
const into = (name: string) => run(() => go(`${path === "/" ? "" : path}/${name}`));
</script>

{#snippet keeping(onchange?: () => void)}
  <label class="field">
    <span>Keep this app's password</span>
    <select class="input" bind:value={keep} {onchange} disabled={busy}>
      {#each keeps as k (k.value)}
        <option value={k.value}>{k.label}</option>
      {/each}
    </select>
  </label>
  <p class="muted">{keeps.find((k) => k.value === keep)?.about}</p>
{/snippet}

{#if !onServer}
  <div class="actions">
    <button class="btn" onclick={onThisComputer}>
      <Glyph name="folder" size={16} /> On this computer
    </button>
    <button class="btn ghost" onclick={toServer}>
      <Glyph name="download" size={16} /> On your Allod server
    </button>
  </div>
{:else if asked}
  <div class="server">
    <p>Allow it in your browser, signed in to Allod. It shows this code:</p>
    <p class="code">{asked.code}</p>
    <p class="muted">
      The app gets a password of its own, not your account's. It ends 90 days after it was last
      used, and you can revoke it in Allod under your name → Devices and apps.
    </p>
    <div class="actions">
      <button class="btn ghost" onclick={() => asked && openUrl(asked.page)}>Open the page again</button>
      <button class="btn quiet" onclick={stop}>Cancel</button>
    </div>
  </div>
{:else if !account}
  <form
    class="server"
    onsubmit={(e) => {
      e.preventDefault();
      connect();
    }}
  >
    <label class="field">
      <span>Your Allod's address</span>
      <input class="input" bind:value={address} placeholder="allod.example.org" required />
    </label>
    {@render keeping()}
    <div class="actions">
      <button class="btn" disabled={busy}>Connect</button>
      <button type="button" class="btn quiet" onclick={() => (onServer = false)}>Back</button>
    </div>
  </form>
{:else}
  <div class="server">
    <p class="who">
      {account.user} on {account.url.replace(/^https?:\/\//, "").replace(/\/dav$/, "")}
      <button class="link" onclick={signOut}>Disconnect</button>
    </p>
    <div class="crumbs">
      {#if path !== "/"}
        <button class="btn quiet small" onclick={up} disabled={busy}>
          <Glyph name="back" size={14} /> Up
        </button>
      {/if}
      <b>{path === "/" ? "Your places" : path.slice(1)}</b>
    </div>
    <ul class="folders">
      {#each folders as name (name)}
        <li>
          <button onclick={() => into(name)} disabled={busy}>
            <Glyph name="folder" size={16} />
            {name}
          </button>
        </li>
      {:else}
        <li class="empty">No folders in here.</li>
      {/each}
    </ul>
    {#if path === "/"}
      <p class="muted">
        "Photos upload" puts photos and videos into Photos; what it has already, under any name, is
        left out.
      </p>
    {/if}
    {@render keeping(keepElsewhere)}
    <div class="actions">
      <button class="btn" disabled={busy || path === "/"} onclick={() => onchoose({ server: path })}>
        Choose this folder
      </button>
      <button class="btn quiet" onclick={() => (onServer = false)}>Back</button>
    </div>
  </div>
{/if}
{#if error}
  <p class="note bad"><Glyph name="alert" size={16} /> {error}</p>
{/if}

<style>
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .actions .btn,
  .crumbs .btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .server {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .who {
    font-size: 14px;
    color: var(--muted);
    margin: 0;
  }
  .link {
    border: 0;
    background: none;
    font: inherit;
    color: var(--accent);
    cursor: pointer;
    padding: 0 0 0 6px;
  }
  .code {
    font-family: var(--mono);
    font-size: 26px;
    letter-spacing: 0.08em;
    margin: 0;
  }
  .crumbs {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .folders {
    list-style: none;
    margin: 0;
    padding: 4px;
    max-height: 220px;
    overflow: auto;
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
  }
  .folders button {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    border: 0;
    background: none;
    font: inherit;
    text-align: left;
    padding: 8px 10px;
    border-radius: 8px;
    cursor: pointer;
    color: var(--ink);
  }
  .folders button:hover {
    background: var(--surface-2);
  }
  .folders :global(svg) {
    color: var(--tint);
  }
  .empty {
    padding: 8px 10px;
    color: var(--muted);
    font-size: 14px;
  }
  .muted {
    margin: 0;
    font-size: 13px;
    color: var(--muted);
  }
  .note {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    font-size: 14px;
    margin: 0;
  }
  .note.bad {
    color: var(--bad);
    background: color-mix(in srgb, var(--bad) 10%, transparent);
  }
</style>
