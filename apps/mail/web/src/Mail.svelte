<script lang="ts">
// The Mail archive: accounts and folders, a list, a thread. Three panes on a wide screen, one at a
// time on a phone. Sync runs on the server; this shows how it goes, in plain words.
import {
  Avatar,
  count,
  Dialog,
  del,
  Empty,
  get,
  Icon,
  type Library,
  post,
  qs,
  requireUnlock,
  seal,
  setSealMode,
} from "@allod/web-ui";
import { untrack } from "svelte";
import AccountDialog from "./AccountDialog.svelte";
import Thread from "./Thread.svelte";
import {
  type Account,
  ago,
  type FolderInfo,
  folderName,
  type LabelInfo,
  type MessageSummary,
  shortDate,
  who,
} from "./types.ts";

let {
  libraries,
  library,
  params,
  navigate,
}: {
  libraries: Library[];
  library: Library;
  params: URLSearchParams;
  navigate: (path: string) => void;
} = $props();

const account = $derived(params.get("a") ?? "");
const folder = $derived(params.get("f") ?? "");
const label = $derived(params.get("l") ?? "");
const filter = $derived(params.get("filter") ?? "");
const opened = $derived(params.get("m") ?? "");
const canWrite = $derived(library.role !== "read");

let folders: FolderInfo[] = $state([]);
let labels: LabelInfo[] = $state([]);
let totals = $state({ total: 0, unread: 0 });
let accounts: Account[] | undefined = $state();
let messages: MessageSummary[] | undefined = $state();
let more = $state(false);
let loadingMore = $state(false);
let error = $state("");
let query = $state("");
let searched = $state("");
let showFolders = $state(false);
let adding = $state(false);
let editing: Account | undefined = $state();
let editOpen = $state(false);
let removing: Account | undefined = $state();
let removeMail = $state(false);
let now = $state(Date.now());

const PAGE = 60;
const base = $derived(`/mail/${library.id}`);

function go(change: Record<string, string | undefined>, keepMessage = false) {
  const next = new URLSearchParams();
  const merged = {
    a: account,
    f: folder,
    l: label,
    filter,
    ...(keepMessage ? { m: opened } : {}),
    ...change,
  };
  for (const [k, v] of Object.entries(merged)) if (v) next.set(k, v);
  const s = next.toString();
  navigate(`${base}${s ? `?${s}` : ""}`);
}

async function loadFolders() {
  const id = library.id;
  const r = await get<{
    folders: FolderInfo[];
    labels: LabelInfo[];
    total: number;
    unread: number;
  }>(`/api/mail/${id}/folders`);
  if (id !== library.id) return;
  folders = r.folders;
  labels = r.labels;
  totals = { total: r.total, unread: r.unread };
}

// ---------- encryption (see "Encryption" in spec/mail.md) ----------

interface Encryption {
  everything: boolean;
  recipients: string[];
  encrypted: number;
  plain: number;
  open: boolean;
  writable: boolean;
  job: Account["job"] | null;
}
let encryption: Encryption | undefined = $state();
let encryptionOpen = $state(false);
let encryptionError = $state("");

async function loadEncryption() {
  const id = library.id;
  const r = await get<Encryption>(`/api/mail/${id}/encryption`);
  if (id === library.id) encryption = r;
}

async function setEncrypt(on: boolean) {
  encryptionError = "";
  try {
    await post(`/api/mail/${library.id}/encryption`, { everything: on });
    await loadEncryption();
  } catch (e) {
    encryptionError = (e as Error).message;
  }
}

/** Encrypted mail is read on the server: unlock there (the key stays there 30 minutes unused). */
async function openEncrypted() {
  try {
    if (seal.locked) {
      // The unlock dialog offers decrypting on the server first.
      const was = seal.mode;
      seal.mode = "server";
      if (!(await requireUnlock())) {
        seal.mode = was;
        return;
      }
    }
    if (seal.mode !== "server" || !seal.serverSession) await setSealMode("server");
    await loadEncryption();
    loadFolders().catch(() => {});
    loadList().catch(() => {});
  } catch (e) {
    error = (e as Error).message;
  }
}

// Unlocked or locked (here, or the server forgot the key): the list shows what it may.
$effect(() => {
  void seal.locked;
  void seal.mode;
  void seal.serverSession;
  void library.id;
  untrack(() => {
    loadEncryption().catch(() => {});
    if (messages !== undefined) loadList().catch(() => {});
  });
});

// While encrypting what is there, its progress.
$effect(() => {
  const j = encryption?.job;
  if (!j || (j.status !== "queued" && j.status !== "running")) return;
  const t = setInterval(() => {
    loadEncryption()
      .then(() => {
        const now = encryption?.job;
        if (!now || (now.status !== "queued" && now.status !== "running")) {
          loadFolders().catch(() => {});
          loadList().catch(() => {});
        }
      })
      .catch(() => {});
  }, 2000);
  return () => clearInterval(t);
});

async function loadAccounts() {
  const id = library.id;
  const r = await get<{ accounts: Account[] }>(`/api/mail/${id}/accounts`);
  if (id !== library.id) return;
  const wasBusy = busy(accounts ?? []);
  accounts = r.accounts;
  // A sync finished: what it brought shows.
  if (wasBusy && !busy(r.accounts)) {
    loadFolders().catch(() => {});
    loadList().catch(() => {});
  }
}

const busy = (list: Account[]) =>
  list.some((a) => a.job && (a.job.status === "queued" || a.job.status === "running"));

function listUrl(after?: MessageSummary): string {
  const cursor = after?.date ? `${Date.parse(after.date)}:${after.uid}` : undefined;
  if (searched)
    return `/api/mail/${library.id}/search${qs({ q: searched, limit: PAGE, after: cursor })}`;
  return `/api/mail/${library.id}/messages${qs({
    account: account || undefined,
    folder: folder || undefined,
    label: label || undefined,
    filter: filter || undefined,
    limit: PAGE,
    after: cursor,
  })}`;
}

async function loadList() {
  const url = listUrl();
  try {
    const r = await get<{ messages: MessageSummary[] }>(url);
    if (url !== listUrl()) return;
    messages = r.messages;
    more = r.messages.length === PAGE;
    error = "";
  } catch (e) {
    error = (e as Error).message;
  }
}

async function loadMore() {
  const last = messages?.at(-1);
  if (!last || loadingMore) return;
  loadingMore = true;
  const list = listUrl();
  try {
    const r = await get<{ messages: MessageSummary[] }>(listUrl(last));
    // Another folder or search meanwhile: this page belongs to the list that was.
    if (list !== listUrl()) return;
    const have = new Set(messages?.map((m) => m.uid));
    messages = [...(messages ?? []), ...r.messages.filter((m) => !have.has(m.uid))];
    more = r.messages.length === PAGE;
  } finally {
    loadingMore = false;
  }
}

$effect(() => {
  void library.id;
  accounts = undefined;
  folders = [];
  labels = [];
  totals = { total: 0, unread: 0 };
  untrack(() => {
    loadFolders().catch((e: Error) => (error = e.message));
    loadAccounts().catch((e: Error) => (error = e.message));
  });
});

$effect(() => {
  void library.id;
  void account;
  void folder;
  void label;
  void filter;
  void searched;
  messages = undefined;
  untrack(loadList);
});

// Searches as you type, after a short pause.
$effect(() => {
  const q = query.trim();
  const timer = setTimeout(() => (searched = q.length >= 2 ? q : ""), 300);
  return () => clearTimeout(timer);
});

// While a sync runs, its progress every few seconds; otherwise now and then.
$effect(() => {
  const fast = busy(accounts ?? []);
  const timer = setInterval(
    () => {
      now = Date.now();
      loadAccounts().catch(() => {});
    },
    fast ? 2500 : 60_000,
  );
  return () => clearInterval(timer);
});

function changed(m: MessageSummary) {
  messages = messages?.map((x) => (x.uid === m.uid ? { ...x, ...m } : x));
  loadFolders().catch(() => {});
}

function deleted(uids: string[]) {
  messages = messages?.filter((m) => !uids.includes(m.uid));
  loadFolders().catch(() => {});
}

async function syncNow(a: Account) {
  try {
    await post(`/api/mail/${library.id}/accounts/${encodeURIComponent(a.name)}/sync`);
    await loadAccounts();
  } catch (e) {
    error = (e as Error).message;
  }
}

async function removeAccount(a: Account) {
  try {
    await del(
      `/api/mail/${library.id}/accounts/${encodeURIComponent(a.name)}${removeMail ? "?mail=1" : ""}`,
    );
    closeRemove();
    if (account === a.name) go({ a: undefined, f: undefined, l: undefined });
    await Promise.all([loadAccounts(), loadFolders()]);
    await loadList();
  } catch (e) {
    error = (e as Error).message;
  }
}

function closeRemove() {
  removing = undefined;
  removeMail = false;
}

function status(a: Account): { text: string; tone: "" | "busy" | "bad" } {
  const job = a.job;
  if (job?.status === "running") {
    const p = job.progress;
    const n = p?.total ? ` ${count(p.done ?? 0)} of ${count(p.total)}` : "";
    return { text: `${p?.phase ?? "Syncing"}${n}…`, tone: "busy" };
  }
  if (job?.status === "queued") return { text: "Waiting to sync…", tone: "busy" };
  if (a.imap && !a.hasPassword) return { text: "Needs its password again", tone: "bad" };
  if (a.lastError) return { text: `Couldn't sync: ${a.lastError}`, tone: "bad" };
  if (a.lastSync) return { text: `Synced ${ago(a.lastSync, now)}`, tone: "" };
  if (a.imports.length)
    return { text: `Imported ${ago(a.imports.at(-1)?.at ?? "", now)}`, tone: "" };
  return { text: a.source === "folder" ? "A folder of mail" : "", tone: "" };
}

const byAccount = $derived(
  (accounts ?? []).map((a) => ({
    a,
    folders: folders.filter((f) => f.account === a.name),
    labels: labels.filter((l) => l.account === a.name),
  })),
);

const title = $derived(
  searched
    ? `Search`
    : label
      ? label
      : folder
        ? folderName(
            folders.find((f) => f.account === account && f.path === folder)?.name ?? folder,
          )
        : account || "All mail",
);
const empty = $derived(accounts !== undefined && accounts.length === 0 && totals.total === 0);

function pick(change: Record<string, string | undefined>) {
  showFolders = false;
  query = "";
  searched = "";
  go({ a: undefined, f: undefined, l: undefined, ...change });
}
</script>

<div class="mail" class:has-message={!!opened} class:show-folders={showFolders}>
  <aside class="folders" aria-label="Accounts and folders">
    <div class="side-head">
      <h1 class="title">Mail</h1>
      {#if libraries.length > 1}
        <select class="select lib" value={library.id} onchange={(e) => navigate(`/mail/${(e.currentTarget as HTMLSelectElement).value}`)} aria-label="Archive">
          {#each libraries as l (l.id)}<option value={l.id}>{l.name}</option>{/each}
        </select>
      {/if}
      <button class="icon-btn close-folders" onclick={() => (showFolders = false)} aria-label="Close"><Icon name="close" /></button>
    </div>
    <nav class="tree">
      <button class="row all" class:active={!account && !label && !searched} onclick={() => pick({})}>
        <Icon name="inbox" size={18} /><span class="name">All mail</span>{#if totals.unread}<b class="count">{count(totals.unread)}</b>{/if}
      </button>
      {#each byAccount as { a, folders: fs, labels: ls } (a.name)}
        {@const st = status(a)}
        <div class="account">
          <div class="acc-head">
            <button class="acc-name" class:active={account === a.name && !folder && !label} onclick={() => pick({ a: a.name })} title={a.name}>{a.name}</button>
            {#if canWrite && a.imap}
              <button class="icon-btn small" onclick={() => syncNow(a)} aria-label="Sync {a.name} now" title="Sync now" disabled={st.tone === "busy"}><span class:spin={st.tone === "busy"}><Icon name="refresh" size={16} /></span></button>
            {/if}
            {#if canWrite}
              <button class="icon-btn small" onclick={() => { editing = a; if (a.imap) editOpen = true; else removing = a; }} aria-label="Settings of {a.name}" title={a.imap ? "Change" : "Remove"}><Icon name="more" size={16} /></button>
            {/if}
          </div>
          {#if st.text}<p class="status {st.tone}" title={st.text}>{st.text}{#if st.tone === "bad" && canWrite && a.imap} <button class="link" onclick={() => { editing = a; editOpen = true; }}>Check the settings</button>{/if}</p>{/if}
          {#each fs as f (f.path)}
            {#if f.holder}
              <div class="row holder" style:--depth={f.depth}><Icon name="folder" size={16} /><span class="name">{folderName(f.name)}</span></div>
            {:else}
              <button class="row" style:--depth={f.depth} class:active={account === a.name && folder === f.path && !searched} onclick={() => pick({ a: a.name, f: f.path })}>
                <Icon name={f.path === "INBOX" ? "inbox" : /^sent/i.test(f.name) ? "send" : "folder"} size={16} />
                <span class="name">{folderName(f.name)}</span>
                {#if f.unread}<b class="count">{count(f.unread)}</b>{:else if f.total}<small class="count">{count(f.total)}</small>{/if}
              </button>
            {/if}
          {/each}
          {#if ls.length}
            <p class="sub">Labels</p>
            {#each ls as l (l.label)}
              <button class="row" class:active={account === a.name && label === l.label && !searched} onclick={() => pick({ a: a.name, l: l.label })}>
                <Icon name="tag" size={16} /><span class="name">{l.label}</span>{#if l.unread}<b class="count">{count(l.unread)}</b>{/if}
              </button>
            {/each}
          {/if}
        </div>
      {/each}
    </nav>
    {#if canWrite}
      <div class="side-foot">
        <button class="btn ghost small" onclick={() => (adding = true)}><Icon name="plus" size={16} /> Add an account</button>
        <button class="btn quiet small" onclick={() => navigate(`/import?app=mail&library=${library.id}`)}><Icon name="import" size={16} /> Import .mbox</button>
        {#if seal.setUp || encryption?.everything}
          <button class="btn quiet small" onclick={() => (encryptionOpen = true)}><Icon name="lock" size={16} /> {encryption?.everything ? "Encryption is on" : "Encryption"}</button>
        {/if}
      </div>
    {/if}
  </aside>

  <section class="list" aria-label="Messages">
    <div class="list-head">
      <div class="row-head">
        <button class="icon-btn open-folders" onclick={() => (showFolders = true)} aria-label="Accounts and folders"><Icon name="folder" /></button>
        <h2>{title}</h2>
      </div>
      <label class="search">
        <Icon name="search" size={18} />
        <input placeholder="Search mail" bind:value={query} aria-label="Search mail" title="Also: from:, to:, subject:, has:attachment, is:unread, before:2020-01-01, after:2019" onkeydown={(e) => e.key === "Escape" && (query = "")} />
        {#if query}<button class="icon-btn" onclick={() => (query = "")} aria-label="Clear the search"><Icon name="close" size={16} /></button>{/if}
      </label>
      {#if !searched}
        <div class="filters" role="group" aria-label="Show">
          {#each [["", "All"], ["unread", "Unread"], ["flagged", "Flagged"], ["attachments", "With attachments"]] as [id, name] (id)}
            <button class="chip" class:on={filter === id} aria-pressed={filter === id} onclick={() => go({ filter: id || undefined })}>{name}</button>
          {/each}
        </div>
      {:else}
        <p class="hint">Try <code>from:anna</code>, <code>subject:invoice</code>, <code>has:attachment</code>, <code>before:2020</code></p>
      {/if}
    </div>
    <div class="items">
      {#if error}<p class="error-box">{error}</p>{/if}
      {#if encryption && encryption.encrypted > 0 && !encryption.open}
        <div class="sealed-note">
          <Icon name="lock" size={18} />
          <span>{count(encryption.encrypted)} {encryption.encrypted === 1 ? "message is" : "messages are"} encrypted: only when {encryption.encrypted === 1 ? "it" : "they"} came shows. They are read on the server, while it holds your key.</span>
          {#if seal.setUp}<button class="btn small" onclick={openEncrypted}>Unlock</button>{/if}
        </div>
      {/if}
      {#if messages === undefined}
        {#each Array(9) as _, i (i)}<div class="item"><span class="skeleton av"></span><span class="skeleton ln"></span></div>{/each}
      {:else if messages.length === 0 && !empty}
        <p class="none">{searched ? "Nothing found." : filter ? "Nothing here with this filter." : "No mail here."}</p>
      {:else}
        {#each messages as m (m.uid)}
          <button class="item" class:unread={!m.seen} class:active={opened === m.uid} onclick={() => (m.locked ? openEncrypted() : go({ m: m.uid }))}>
            {#if m.locked}
              <span class="lock-av"><Icon name="lock" size={18} /></span>
            {:else}
              <Avatar name={who(m.from)} size={36} />
            {/if}
            <span class="body">
              <span class="top"><strong>{m.locked ? "Encrypted" : who(m.from)}</strong>{#if (m.threadSize ?? 1) > 1}<span class="n">{m.threadSize}</span>{/if}{#if m.encrypted && !m.locked}<span class="lk" title="Kept encrypted"><Icon name="lock" size={12} /></span>{/if}<time>{shortDate(m.date)}</time></span>
              <span class="subj">{#if m.flagged}<span class="flag"><Icon name="flag" size={13} /></span>{/if}{m.locked ? "Unlock to read" : m.subject || "(no subject)"}</span>
              <span class="snippet">{#if m.attachments}<span class="clip"><Icon name="clip" size={13} /></span>{/if}{m.snippet}</span>
              {#if !account && accounts && accounts.length > 1}<span class="from-acc">{m.account}</span>{/if}
            </span>
          </button>
        {/each}
        {#if more}<button class="btn quiet more" onclick={loadMore} disabled={loadingMore}>{loadingMore ? "Loading…" : "Show more"}</button>{/if}
      {/if}
    </div>
  </section>

  <main class="pane">
    {#if opened}
      <Thread library={library.id} uid={opened} {canWrite} onBack={() => go({ m: undefined })} onChanged={changed} onDeleted={deleted} />
    {:else if empty}
      <Empty mark="/brand/apps/mail.svg" title="Your mail will live here">
        Copy in an account over IMAP, or import Google Takeout's Mail. Every message stays a file of its own, in
        Maildir folders that Thunderbird, mutt and others read too.
        {#snippet actions()}
          {#if canWrite}
            <button class="btn" onclick={() => (adding = true)}><Icon name="plus" size={18} /> Add an account</button>
            <button class="btn ghost" onclick={() => navigate(`/import?app=mail&library=${library.id}`)}><Icon name="import" size={18} /> Import</button>
          {/if}
        {/snippet}
      </Empty>
    {:else}
      <div class="pick">
        <img src="/brand/apps/mail.svg" alt="" width="64" height="64" />
        <p>{count(totals.total)} {totals.total === 1 ? "message" : "messages"}{#if totals.unread}, {count(totals.unread)} unread{/if}<br />Pick one, or search them all.</p>
      </div>
    {/if}
  </main>
</div>

<Dialog bind:open={encryptionOpen} title="Encryption" width={500}>
  {#if encryption}
    {@const e = encryption}
    <div class="enc">
      <p>
        With encryption on, every message is kept encrypted for {e.recipients.length > 1 ? "the archive's keys" : "your key"}:
        the files and what the search knows of them. Mail still comes in on its own (encrypting needs no key); reading it
        needs your key on the server, while you are unlocked with “decrypt on the server”.
      </p>
      <p class="muted">
        The server sees mail as it comes in, as before (it fetches it). Without your key it knows only when each message came,
        its folder, whether it is read or flagged, and its size. Other mail programs can't read the encrypted files.
      </p>
      <p><strong>{count(e.encrypted)}</strong> encrypted{#if e.plain}, <strong>{count(e.plain)}</strong> not{/if}.</p>
      {#if e.job && (e.job.status === "queued" || e.job.status === "running")}
        <p class="busy">Encrypting{#if e.job.progress?.total} · {e.job.progress.done ?? 0} of {e.job.progress.total}{/if}…</p>
      {/if}
      {#if encryptionError}<p class="error-box">{encryptionError}</p>{/if}
    </div>
  {/if}
  {#snippet actions()}
    <span class="grow"></span>
    <button class="btn ghost" onclick={() => (encryptionOpen = false)}>Close</button>
    {#if encryption?.writable}
      {#if encryption.everything}
        <button class="btn ghost" onclick={() => setEncrypt(false)} title="What is encrypted stays encrypted">Stop encrypting new mail</button>
      {:else}
        <button class="btn" onclick={() => setEncrypt(true)} disabled={!seal.setUp}>Encrypt all mail</button>
      {/if}
    {/if}
  {/snippet}
</Dialog>

<AccountDialog bind:open={adding} library={library.id} onSaved={(name) => { loadAccounts(); go({ a: name, f: "INBOX", l: undefined }); }} />
<AccountDialog bind:open={editOpen} library={library.id} account={editing} onSaved={() => loadAccounts()} onRemove={() => { removing = editing; editOpen = false; }} />

{#if removing}
  {@const r = removing}
  <Dialog bind:open={() => true, (v) => !v && closeRemove()} title="Remove {r.name}?" width={460}>
    <p class="plain">{r.imap ? "Allod stops syncing it and forgets its password." : "Allod forgets this account."} Its mail stays in the archive, as files, unless you choose otherwise. Nothing changes on your mail server.</p>
    <label class="check"><input type="checkbox" bind:checked={removeMail} /> Also delete its mail from the archive</label>
    {#snippet actions()}
      <button class="btn ghost" onclick={closeRemove}>Cancel</button>
      <button class={removeMail ? "btn danger" : "btn"} onclick={() => removeAccount(r)}>{removeMail ? "Remove with its mail" : "Remove"}</button>
    {/snippet}
  </Dialog>
{/if}

<style>
  .mail {
    display: grid;
    grid-template-columns: 248px minmax(300px, 380px) 1fr;
    height: 100dvh;
    position: relative;
  }
  .folders {
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-right: 1px solid var(--line);
    background: var(--paper-2);
  }
  .side-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 24px 16px 12px 20px;
  }
  .side-head .title {
    flex: 1;
  }
  .lib {
    width: auto;
    height: 32px;
  }
  .close-folders,
  .open-folders {
    display: none;
  }
  .tree {
    flex: 1;
    overflow-y: auto;
    padding: 0 10px 16px;
    display: grid;
    align-content: start;
    gap: 1px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 9px;
    width: 100%;
    height: 34px;
    padding: 0 10px 0 calc(10px + var(--depth, 0) * 16px);
    border: 0;
    border-radius: 9px;
    background: none;
    color: var(--ink-2);
    font: inherit;
    font-size: 14px;
    text-align: left;
    cursor: pointer;
  }
  .row:hover {
    background: var(--hover);
    color: var(--ink);
  }
  .row.active {
    background: var(--surface);
    color: var(--ink);
    box-shadow: var(--shadow-sm);
    font-weight: 600;
  }
  .row.holder {
    cursor: default;
    color: var(--muted);
  }
  .row.holder:hover {
    background: none;
  }
  .row.all {
    font-weight: 600;
    margin-bottom: 6px;
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .count {
    font-size: 12px;
    color: var(--muted);
  }
  b.count {
    color: var(--accent);
  }
  .account {
    display: grid;
    gap: 1px;
    padding-top: 12px;
    margin-top: 6px;
    border-top: 1px solid var(--line);
  }
  .acc-head {
    display: flex;
    align-items: center;
    gap: 2px;
    padding-left: 10px;
  }
  .acc-name {
    flex: 1;
    min-width: 0;
    border: 0;
    background: none;
    padding: 4px 0;
    text-align: left;
    font: 600 13px/1.3 var(--body);
    color: var(--ink);
    cursor: pointer;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .acc-name.active {
    color: var(--accent);
  }
  .icon-btn.small {
    width: 28px;
    height: 28px;
  }
  .spin {
    display: inline-grid;
    animation: spin 1s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(1turn);
    }
  }
  .status {
    margin: 0 0 4px;
    padding: 0 10px;
    font-size: 12px;
    color: var(--muted);
    display: -webkit-box;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .status.busy {
    color: var(--accent);
  }
  .status.bad {
    color: var(--bad);
  }
  .link {
    border: 0;
    background: none;
    padding: 0;
    color: inherit;
    text-decoration: underline;
    font: inherit;
    cursor: pointer;
  }
  .sub {
    margin: 8px 0 2px;
    padding: 0 10px;
    font-size: 11.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--faint);
  }
  .side-foot {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 12px 14px 16px;
    border-top: 1px solid var(--line);
  }
  .list {
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-right: 1px solid var(--line);
    background: var(--surface);
  }
  .list-head {
    display: grid;
    gap: 10px;
    padding: 24px 14px 10px;
  }
  .row-head {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 4px;
    min-height: 36px;
  }
  .row-head h2 {
    font: 500 22px/1.2 var(--display);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .search {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 40px;
    padding: 0 6px 0 12px;
    border-radius: 999px;
    background: var(--hover);
    color: var(--muted);
  }
  .search input {
    flex: 1;
    min-width: 0;
    border: 0;
    background: transparent;
    outline: none;
    color: var(--ink);
  }
  .search .icon-btn {
    width: 28px;
    height: 28px;
  }
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .filters .chip {
    border: 0;
    cursor: pointer;
    height: 28px;
  }
  .filters .chip.on {
    background: var(--ink);
    color: var(--paper);
  }
  .hint {
    margin: 0;
    padding: 0 4px;
    font-size: 12px;
    color: var(--muted);
  }
  .items {
    flex: 1;
    overflow-y: auto;
    padding: 2px 8px 16px;
  }
  .item {
    display: flex;
    gap: 11px;
    align-items: flex-start;
    width: 100%;
    padding: 10px;
    border: 0;
    border-radius: 12px;
    background: none;
    text-align: left;
    cursor: pointer;
    color: inherit;
    font: inherit;
  }
  .item:hover {
    background: var(--hover);
  }
  .item.active {
    background: var(--accent-soft);
  }
  .body {
    display: grid;
    gap: 1px;
    min-width: 0;
    flex: 1;
  }
  .top {
    display: flex;
    align-items: baseline;
    gap: 6px;
  }
  .top strong {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 500;
  }
  .unread .top strong,
  .unread .subj {
    font-weight: 700;
    color: var(--ink);
  }
  .n {
    font-size: 11.5px;
    color: var(--muted);
    border: 1px solid var(--line-strong);
    border-radius: 999px;
    padding: 0 6px;
  }
  time {
    flex: none;
    font-size: 12px;
    color: var(--muted);
  }
  .unread time {
    color: var(--accent);
    font-weight: 600;
  }
  .subj,
  .snippet {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .subj {
    font-size: 14px;
    color: var(--ink-2);
  }
  .snippet {
    font-size: 13px;
    color: var(--muted);
  }
  .flag {
    color: var(--accent);
    margin-right: 4px;
    vertical-align: -2px;
  }
  .clip {
    margin-right: 4px;
    vertical-align: -2px;
  }
  .from-acc {
    font-size: 11.5px;
    color: var(--faint);
  }
  .skeleton.av {
    width: 36px;
    height: 36px;
    border-radius: 50%;
    flex: none;
  }
  .skeleton.ln {
    height: 14px;
    flex: 1;
    border-radius: 6px;
    margin-top: 10px;
  }
  .none {
    color: var(--muted);
    padding: 24px 12px;
    text-align: center;
  }
  .more {
    width: 100%;
    margin-top: 6px;
  }
  .pane {
    min-width: 0;
    min-height: 0;
  }
  .pick {
    height: 100%;
    display: grid;
    place-content: center;
    justify-items: center;
    text-align: center;
    gap: 14px;
    color: var(--muted);
  }
  .pick img {
    opacity: 0.85;
    transform: rotate(-6deg);
  }
  .plain {
    margin: 0;
    color: var(--ink-2);
  }
  @media (max-width: 1100px) {
    .mail {
      grid-template-columns: minmax(300px, 360px) 1fr;
    }
    .folders {
      display: none;
    }
    .open-folders,
    .close-folders {
      display: inline-grid;
    }
    .show-folders .folders {
      display: flex;
      position: absolute;
      z-index: 30;
      inset: 0 auto 0 0;
      width: min(300px, 86vw);
      box-shadow: var(--shadow-lg);
    }
  }
  @media (max-width: 820px) {
    .mail {
      grid-template-columns: 1fr;
      height: calc(100dvh - 64px - env(safe-area-inset-bottom));
    }
    .has-message .list {
      display: none;
    }
    .mail:not(.has-message) .pane {
      display: none;
    }
    .list {
      border-right: 0;
    }
    .list-head {
      padding-top: 14px;
    }
    .show-folders .folders {
      width: 100%;
    }
  }
  .sealed-note {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 8px 12px;
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--surface);
    font-size: 13px;
    color: var(--muted);
  }
  .sealed-note span {
    flex: 1;
  }
  .lock-av {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    flex: none;
    border-radius: 50%;
    background: var(--hover);
    color: var(--muted);
  }
  .lk {
    color: var(--muted);
    display: inline-flex;
  }
  .enc p {
    margin: 0 0 10px;
    line-height: 1.5;
  }
  .enc .busy {
    color: var(--accent);
  }
</style>
