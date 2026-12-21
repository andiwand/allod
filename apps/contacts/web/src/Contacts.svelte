<script lang="ts">
// Contacts: everyone in your address books, by name, found as you type; a card with what you
// know of them; making and changing contacts. The vCards phones sync over CardDAV.
// See spec/contacts.md.
import {
  ApiError,
  DavAccounts,
  Dialog,
  del,
  Empty,
  get,
  Icon,
  type Library,
  post,
  qs,
} from "@allod/web-ui";
import { untrack } from "svelte";

let { library }: { library: Library } = $props();

interface Labelled {
  value: string;
  type?: string;
}
interface Contact {
  book: string;
  name: string;
  uid: string;
  fullName: string;
  given?: string;
  family?: string;
  org?: string;
  title?: string;
  emails: Labelled[];
  phones: Labelled[];
  addresses: Labelled[];
  birthday?: string;
  note?: string;
  photo?: string;
  etag: string;
}
interface Book {
  id: string;
  name: string;
  /** Kept in step with an account (read only here). */
  source?: string;
}

let contacts: Contact[] | undefined = $state();
let books: Book[] = $state([]);
let writable = $state(false);
let error = $state("");
let filter = $state("");
let shownName: string | undefined = $state();

async function load() {
  try {
    const r = await get<{ books: Book[]; contacts: Contact[]; writable: boolean }>(
      `/api/contacts/${library.id}`,
    );
    contacts = r.contacts;
    books = r.books;
    writable = r.writable;
    error = "";
  } catch (e) {
    error = (e as Error).message;
    contacts = [];
  }
}
$effect(() => {
  void library.id;
  contacts = undefined;
  untrack(load);
});

const list = $derived(
  (contacts ?? []).filter((c) => {
    const q = filter.trim().toLowerCase();
    if (!q) return true;
    const hay = [
      c.fullName,
      c.org,
      ...c.emails.map((e) => e.value),
      ...c.phones.map((p) => p.value),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return q.split(/\s+/).every((w) => hay.includes(w));
  }),
);
const groups = $derived.by(() => {
  const out: { letter: string; items: Contact[] }[] = [];
  for (const c of list) {
    const letter = (c.fullName[0] ?? "#").toLocaleUpperCase();
    const g = out.at(-1);
    if (g?.letter === letter) g.items.push(c);
    else out.push({ letter: /\p{L}/u.test(letter) ? letter : "#", items: [c] });
  }
  return out;
});
const shown = $derived(contacts?.find((c) => c.name === shownName));
const initials = (c: Contact) =>
  c.fullName
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0] ?? "")
    .join("")
    .toUpperCase();

// ---------- editing ----------

let draft:
  | (Omit<Contact, "name" | "etag" | "uid" | "photo"> & { name?: string; etag?: string })
  | undefined = $state();
let saving = $state(false);
let draftError = $state("");
const TYPES = ["home", "work", "cell", "other"];

let accountsOpen = $state(false);
/** An address book changed here (not one kept in step with an account). */
const editable = (book: string) => writable && !books.find((b) => b.id === book)?.source;
const ownBook = $derived(books.find((b) => !b.source)?.id);

function newContact() {
  draft = {
    book: ownBook ?? "Contacts",
    fullName: "",
    given: "",
    family: "",
    org: "",
    title: "",
    emails: [{ value: "", type: "home" }],
    phones: [{ value: "", type: "cell" }],
    addresses: [],
    birthday: "",
    note: "",
  };
  draftError = "";
}

function edit(c: Contact) {
  draft = {
    ...c,
    emails: c.emails.map((e) => ({ ...e })),
    phones: c.phones.map((p) => ({ ...p })),
    addresses: c.addresses.map((a) => ({ ...a })),
  };
  draftError = "";
}

async function save() {
  const d = draft;
  if (!d) return;
  saving = true;
  draftError = "";
  try {
    const r = await post<{ contact: Contact }>(`/api/contacts/${library.id}/contact`, d);
    draft = undefined;
    shownName = r.contact.name;
    await load();
  } catch (e) {
    draftError =
      e instanceof ApiError && e.status === 409
        ? "This contact was changed elsewhere meanwhile; close and open it again."
        : (e as Error).message;
  } finally {
    saving = false;
  }
}

async function remove(c: Contact) {
  try {
    await del(
      `/api/contacts/${library.id}/contact${qs({ book: c.book, name: c.name, etag: c.etag })}`,
    );
    shownName = undefined;
    await load();
  } catch (e) {
    error = (e as Error).message;
  }
}
</script>

<div class="page" class:detail={!!shown}>
  <section class="side">
    <header class="head">
      <div>
        <h1 class="title">Contacts</h1>
        <p class="subtitle">{contacts ? `${contacts.length} people` : " "}</p>
      </div>
      {#if writable}
        <span class="head-acts">
          <button class="icon-btn" onclick={() => (accountsOpen = true)} title="Accounts (iCloud, …)" aria-label="Accounts"><Icon name="refresh" size={17} /></button>
          {#if ownBook}<button class="btn small" onclick={newContact}><Icon name="plus" size={16} /> Contact</button>{/if}
        </span>
      {/if}
    </header>
    <label class="search"><Icon name="search" size={16} /><input class="input" type="search" bind:value={filter} placeholder="Find someone" aria-label="Find someone" /></label>
    {#if error}<p class="error-box">{error}</p>{/if}
    {#if contacts === undefined}
      <div class="skeleton" style="height: 200px; border-radius: 12px"></div>
    {:else if contacts.length === 0}
      <Empty mark="/brand/apps/contacts.svg" title="Your contacts will live here">
        Add someone, bring Google's contacts in (Import), or let your phone sync them (CardDAV, with an app password).
      </Empty>
    {:else}
      {#each groups as g (g.letter + g.items[0]?.name)}
        <h2 class="letter">{g.letter}</h2>
        <ul class="people">
          {#each g.items as c (c.book + c.name)}
            <li>
              <button class:on={c.name === shownName} onclick={() => (shownName = c.name)}>
                <span class="avatar">{#if c.photo}<img src={c.photo} alt="" />{:else}{initials(c)}{/if}</span>
                <span class="who"><strong>{c.fullName}</strong>{#if c.org}<small>{c.org}</small>{/if}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/each}
    {/if}
  </section>

  {#if shown}
    {@const c = shown}
    <article class="card person">
      <button class="icon-btn back" aria-label="Back" onclick={() => (shownName = undefined)}><Icon name="back" /></button>
      <div class="big">{#if c.photo}<img src={c.photo} alt="" />{:else}{initials(c)}{/if}</div>
      <h2>{c.fullName}</h2>
      {#if c.org || c.title}<p class="muted">{[c.title, c.org].filter(Boolean).join(" · ")}</p>{/if}
      <dl>
        {#each c.phones as p, i (i)}<div><dt>{p.type ?? "phone"}</dt><dd><a href="tel:{p.value}">{p.value}</a></dd></div>{/each}
        {#each c.emails as e, i (i)}<div><dt>{e.type ?? "email"}</dt><dd><a href="mailto:{e.value}">{e.value}</a></dd></div>{/each}
        {#each c.addresses as a, i (i)}<div><dt>{a.type ?? "address"}</dt><dd>{a.value}</dd></div>{/each}
        {#if c.birthday}<div><dt>birthday</dt><dd>{new Date(`${c.birthday}T12:00`).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" })}</dd></div>{/if}
        {#if c.note}<div><dt>note</dt><dd class="note">{c.note}</dd></div>{/if}
      </dl>
      {#if editable(c.book)}
        <div class="acts">
          <button class="btn ghost small" onclick={() => edit(c)}><Icon name="edit" size={15} /> Change</button>
          <button class="btn quiet small" onclick={() => remove(c)}><Icon name="trash" size={15} /> Delete</button>
        </div>
      {/if}
    </article>
  {/if}
</div>

{#if draft}
  {@const d = draft}
  <Dialog bind:open={() => true, (v) => !v && (draft = undefined)} title={d.name ? "Change contact" : "New contact"} width={520}>
    <form id="ct" class="form" onsubmit={(e) => { e.preventDefault(); save(); }}>
      <div class="row">
        <!-- svelte-ignore a11y_autofocus -->
        <input class="input" bind:value={d.given} placeholder="First name" aria-label="First name" autofocus />
        <input class="input" bind:value={d.family} placeholder="Last name" aria-label="Last name" />
      </div>
      <input class="input" bind:value={d.fullName} placeholder="Shown as (else first and last name)" aria-label="Shown as" />
      <div class="row">
        <input class="input" bind:value={d.org} placeholder="Company" aria-label="Company" />
        <input class="input" bind:value={d.title} placeholder="Job title" aria-label="Job title" />
      </div>
      {#each [{ key: "phones", label: "Phone", kind: "tel" }, { key: "emails", label: "Email", kind: "email" }, { key: "addresses", label: "Address", kind: "text" }] as f (f.key)}
        {@const items = d[f.key as "phones" | "emails" | "addresses"]}
        {#each items as it, i (i)}
          <div class="line">
            <select class="select" bind:value={it.type} aria-label="{f.label} kind">
              {#each TYPES as t (t)}<option value={t}>{t}</option>{/each}
              {#if it.type && !TYPES.includes(it.type)}<option value={it.type}>{it.type}</option>{/if}
            </select>
            <input class="input" type={f.kind} bind:value={it.value} placeholder={f.label} aria-label={f.label} />
            <button type="button" class="icon-btn" aria-label="Take off" onclick={() => items.splice(i, 1)}><Icon name="close" size={16} /></button>
          </div>
        {/each}
        <button type="button" class="btn quiet small add" onclick={() => items.push({ value: "", type: f.key === "phones" ? "cell" : "home" })}><Icon name="plus" size={14} /> {f.label}</button>
      {/each}
      <label class="lbl">Birthday <input class="input" type="date" bind:value={d.birthday} /></label>
      <textarea class="input" bind:value={d.note} placeholder="Note" aria-label="Note" rows="2"></textarea>
      {#if draftError}<p class="error-box">{draftError}</p>{/if}
    </form>
    {#snippet actions()}
      <button class="btn ghost" onclick={() => (draft = undefined)}>Cancel</button>
      <button class="btn" type="submit" form="ct" disabled={saving}>{saving ? "Saving…" : "Save"}</button>
    {/snippet}
  </Dialog>
{/if}

<DavAccounts bind:open={accountsOpen} app="contacts" library={library.id} onChanged={load} />

<style>
  /* As Messages and Mail: the list a column of its own, the person beside it. */
  .page {
    display: grid;
    grid-template-columns: minmax(300px, 380px) minmax(0, 1fr);
    height: 100dvh;
  }
  .side {
    min-height: 0;
    overflow: auto;
    padding: 24px 20px 24px;
    background: var(--surface);
    border-right: 1px solid var(--line);
  }
  .head {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: 12px;
    margin-bottom: 12px;
  }
  .search {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 10px;
    height: 40px;
    border-radius: 999px;
    background: var(--hover);
    color: var(--muted);
    margin-bottom: 10px;
  }
  .search .input {
    border: 0;
    background: none;
    box-shadow: none;
    padding: 8px 0;
    flex: 1;
  }
  .letter {
    font: 600 12px inherit;
    color: var(--muted);
    margin: 14px 4px 4px;
  }
  .people {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .people button {
    display: flex;
    gap: 10px;
    align-items: center;
    width: 100%;
    padding: 6px 8px;
    border: 0;
    border-radius: 10px;
    background: none;
    color: var(--ink);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .people button:hover,
  .people button.on {
    background: var(--hover);
  }
  .avatar,
  .big {
    display: grid;
    place-items: center;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent-2);
    font-weight: 600;
    overflow: hidden;
    flex: none;
  }
  .avatar {
    width: 34px;
    height: 34px;
    font-size: 13px;
  }
  .avatar img,
  .big img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .who {
    display: grid;
    min-width: 0;
  }
  .who small {
    color: var(--muted);
  }
  .person {
    align-self: start;
    margin: 28px clamp(16px, 3vw, 36px);
    max-height: calc(100% - 56px);
    overflow: auto;
    padding: 24px;
    display: grid;
    justify-items: center;
    gap: 6px;
  }
  .back {
    display: none;
    justify-self: start;
  }
  .big {
    width: 88px;
    height: 88px;
    font-size: 30px;
  }
  .person h2 {
    margin: 6px 0 0;
    font: 500 24px var(--display);
  }
  dl {
    width: 100%;
    margin: 14px 0 0;
    display: grid;
    gap: 10px;
  }
  dl div {
    display: grid;
    grid-template-columns: 90px 1fr;
    gap: 10px;
  }
  dt {
    color: var(--muted);
    font-size: 13px;
    text-transform: capitalize;
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .note {
    white-space: pre-line;
  }
  .acts {
    display: flex;
    gap: 8px;
    margin-top: 14px;
  }
  .form {
    display: grid;
    gap: 10px;
  }
  .row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  .line {
    display: grid;
    grid-template-columns: 110px 1fr auto;
    gap: 8px;
    align-items: center;
  }
  .add {
    justify-self: start;
  }
  .lbl {
    display: grid;
    gap: 4px;
    font-size: 13px;
    color: var(--muted);
  }
  @media (max-width: 800px) {
    .page {
      grid-template-columns: minmax(0, 1fr);
      height: calc(100dvh - 64px - env(safe-area-inset-bottom));
    }
    .side {
      border-right: 0;
    }
    .page.detail .side {
      display: none;
    }
    .back {
      display: grid;
    }
    .person {
      margin: 16px;
    }
  }
  .head-acts {
    display: inline-flex;
    gap: 6px;
    align-items: center;
  }
</style>
