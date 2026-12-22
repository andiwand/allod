<script lang="ts">
// Sharing a file, folder or album: with people who have an account here (files and folders; they
// find it in their Files), and by a link for anyone who has it. To look at, or to change too. A
// link can end after some days and ask for a password. See spec/sharing.md.

import { del, get, patch, post } from "./api.ts";
import Dialog from "./Dialog.svelte";
import Icon from "./Icon.svelte";

let {
  open = $bindable(false),
  library,
  path,
  album,
  title,
  canWrite = false,
  note = "",
}: {
  open: boolean;
  library: number;
  /** A file or folder of Files. */
  path?: string;
  /** An album of Photos. */
  album?: string;
  title: string;
  /** It can be shared to be changed too: a folder, or a document that can be edited. */
  canWrite?: boolean;
  /** Something to know before sharing it. */
  note?: string;
} = $props();

type Role = "read" | "write";
interface Person {
  username: string;
  displayName: string;
}
interface Share {
  id: number;
  libraryId: number;
  kind: "files" | "album";
  path: string;
  role: Role;
  to: Person | null;
}

let people: Person[] = $state([]);
let shares: Share[] = $state([]);
let person = $state("");
let personRole: Role = $state("read");
let role: Role = $state("read");
let days = $state("");
let password = $state("");
let usePassword = $state(false);
let link = $state("");
let busy = $state(false);
let error = $state("");
let copied = $state(false);

/** Who has it already, and who could. */
const having = $derived(shares.filter((s) => s.to));
const free = $derived(people.filter((p) => !having.some((s) => s.to?.username === p.username)));
const nameOf = (p: Person) => p.displayName || p.username;

$effect(() => {
  if (open) {
    link = "";
    error = "";
    password = "";
    usePassword = false;
    days = "";
    copied = false;
    person = "";
    role = "read";
    personRole = "read";
    if (album === undefined) load();
  }
});

async function load() {
  try {
    people = (await get<{ people: Person[] }>("/api/people")).people;
    const all = (await get<{ shares: Share[] }>("/api/shares")).shares;
    shares = all.filter((s) => s.kind === "files" && s.libraryId === library && s.path === path);
  } catch (e) {
    error = (e as Error).message;
  }
}

async function attempt(work: () => Promise<unknown>) {
  busy = true;
  error = "";
  try {
    await work();
  } catch (e) {
    error = (e as Error).message;
  } finally {
    busy = false;
  }
}

const give = () =>
  attempt(async () => {
    await post("/api/shares", {
      libraryId: library,
      path: path ?? "",
      to: person,
      role: personRole,
    });
    person = "";
    await load();
  });
const change = (s: Share, to: Role) =>
  attempt(async () => {
    await patch(`/api/shares/${s.id}`, { role: to });
    await load();
  });
const takeBack = (s: Share) =>
  attempt(async () => {
    await del(`/api/shares/${s.id}`);
    await load();
  });

const make = () =>
  attempt(async () => {
    const r = await post<{ url: string }>("/api/shares", {
      libraryId: library,
      ...(album !== undefined ? { album } : { path: path ?? "", role }),
      ...(days ? { days: Number(days) } : {}),
      ...(usePassword && password ? { password } : {}),
    });
    link = new URL(r.url, location.origin).href;
  });

async function copy() {
  try {
    await navigator.clipboard.writeText(link);
    copied = true;
  } catch {
    copied = false;
  }
}
</script>

<Dialog bind:open title="Share “{title}”" width={480}>
  {#if note}<p class="note">{note}</p>{/if}
  {#if album === undefined && (people.length || having.length)}
    <section>
      <h3>With people here</h3>
      {#if having.length}
        <ul class="having">
          {#each having as s (s.id)}
            <li>
              <span>{s.to ? nameOf(s.to) : ""}</span>
              {#if canWrite}
                <select class="select" value={s.role} disabled={busy} aria-label="What {s.to ? nameOf(s.to) : ''} can do" onchange={(e) => change(s, e.currentTarget.value as Role)}>
                  <option value="read">Can view</option>
                  <option value="write">Can edit</option>
                </select>
              {:else}<small class="muted">Can view</small>{/if}
              <button type="button" class="icon-btn" disabled={busy} aria-label="Stop sharing with {s.to ? nameOf(s.to) : ''}" title="Stop sharing" onclick={() => takeBack(s)}><Icon name="close" size={16} /></button>
            </li>
          {/each}
        </ul>
      {/if}
      {#if free.length}
        <form class="row" onsubmit={(e) => { e.preventDefault(); give(); }}>
          <select class="select grow" bind:value={person} aria-label="Person">
            <option value="">Choose someone…</option>
            {#each free as p (p.username)}<option value={p.username}>{nameOf(p)}</option>{/each}
          </select>
          {#if canWrite}
            <select class="select" bind:value={personRole} aria-label="What they can do">
              <option value="read">Can view</option>
              <option value="write">Can edit</option>
            </select>
          {/if}
          <button class="btn" disabled={busy || !person}>Share</button>
        </form>
      {/if}
      <p class="muted">They find it in their Files, under “Shared with me”.</p>
    </section>
  {/if}
  <section>
  {#if album === undefined && (people.length || having.length)}<h3>By link</h3>{/if}
  {#if link}
    <p class="lead">Anyone with this link can {role === "write" ? "look at it, download it and change it" : "look at it and download it"}, without an account. Keep it among people you trust.</p>
    <div class="row">
      <input class="input" value={link} readonly aria-label="The link" onfocus={(e) => e.currentTarget.select()} />
      <button class="btn" onclick={copy}><Icon name="link" size={16} /> {copied ? "Copied" : "Copy"}</button>
    </div>
    <p class="muted">It is shown only now. What you share, and taking it back: under your name → Shared.</p>
  {:else}
    <form id="share-link" class="form" onsubmit={(e) => { e.preventDefault(); make(); }}>
      <p class="lead">A link for anyone you give it to; they need no account.</p>
      {#if canWrite}
        <label>People with the link
          <select class="select" bind:value={role}>
            <option value="read">Can view and download</option>
            <option value="write">Can edit</option>
          </select>
        </label>
      {/if}
      <label>Ends
        <select class="select" bind:value={days}>
          <option value="">Never (until you take it back)</option>
          <option value="1">After a day</option>
          <option value="7">After a week</option>
          <option value="30">After a month</option>
          <option value="365">After a year</option>
        </select>
      </label>
      <label class="check"><input type="checkbox" bind:checked={usePassword} /> Ask for a password</label>
      {#if usePassword}
        <input class="input" type="text" bind:value={password} placeholder="At least 4 characters" aria-label="Password" autocomplete="off" />
      {/if}
    </form>
  {/if}
  </section>
  {#if error}<p class="error-box">{error}</p>{/if}
  {#snippet actions()}
    {#if link}
      <button class="btn" onclick={() => (open = false)}>Done</button>
    {:else}
      <button class="btn ghost" onclick={() => (open = false)}>Close</button>
      <button class="btn" type="submit" form="share-link" disabled={busy || (usePassword && password.length < 4)}>Make a link</button>
    {/if}
  {/snippet}
</Dialog>

<style>
  .note {
    margin: 0 0 14px;
    padding: 10px 14px;
    border: 1px solid var(--line);
    border-radius: 12px;
    font-size: 13.5px;
  }
  section {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
  }
  section + section {
    border-top: 1px solid var(--line);
    padding-top: 16px;
  }
  h3 {
    font-size: 15px;
    font-weight: 600;
  }
  p {
    margin: 0;
    line-height: 1.5;
  }
  .having {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 6px;
  }
  .having li,
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .having li span,
  .row .input,
  .row .grow {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* What someone can do: as wide as its words, beside who it is. */
  .having .select,
  .row .select:not(.grow) {
    width: 120px;
    flex: none;
  }
  .form {
    display: grid;
    gap: 12px;
  }
  .form label:not(.check) {
    display: grid;
    gap: 4px;
    font-size: 14px;
  }
  .muted {
    color: var(--muted);
    font-size: 13px;
  }
</style>
