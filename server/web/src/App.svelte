<script lang="ts">
import { Calendar } from "@allod/calendar-web";
import { Contacts } from "@allod/contacts-web";
import { Files } from "@allod/files-web";
import { Mail } from "@allod/mail-web";
import { Messages } from "@allod/messages-web";
import { Notes } from "@allod/notes-web";
import { Photos } from "@allod/photos-web";
import {
  bytes,
  get,
  Icon,
  type Library,
  LockButton,
  loadSeal,
  onUnauthorized,
  post,
  resetSeal,
  seal,
  Unlock,
  type User,
} from "@allod/web-ui";
import Account from "./Account.svelte";
import Libraries from "./admin/Libraries.svelte";
import Server from "./admin/Server.svelte";
import Users from "./admin/Users.svelte";
import Connect from "./Connect.svelte";
import Home from "./Home.svelte";
import Import from "./Import.svelte";
import { route } from "./router.svelte.ts";
import Search from "./Search.svelte";
import SignIn from "./SignIn.svelte";

let user: User | null | undefined = $state();
let setupNeeded = $state(false);
let libraries: Library[] = $state([]);
let usedBytes = $state(0);
let account = $state(false);
let bootError = $state("");

async function load() {
  bootError = "";
  try {
    const session = await get<{ user: User | null; setupNeeded: boolean }>("/api/session");
    setupNeeded = session.setupNeeded;
    if (session.user) await refreshMe();
    else user = null;
  } catch (e) {
    bootError = (e as Error).message;
  }
}

async function refreshMe() {
  const me = await get<{ user: User; libraries: Library[]; usedBytes: number }>("/api/me");
  user = me.user;
  libraries = me.libraries;
  usedBytes = me.usedBytes;
  if (!seal.ready) loadSeal(me.user.username).catch(() => {});
}

load();
$effect(() =>
  onUnauthorized(() => {
    user = null;
    account = false;
    resetSeal();
  }),
);

async function signOut() {
  // Signing out locks: the key is forgotten on this device and on the server.
  await resetSeal().catch(() => {});
  await post("/api/logout").catch(() => {});
  user = null;
  account = false;
  route.go("/", true);
}

const photoLibs = $derived(libraries.filter((l) => l.app === "photos"));
const messageLibs = $derived(libraries.filter((l) => l.app === "messages"));
const mailLibs = $derived(libraries.filter((l) => l.app === "mail"));
const notesLibs = $derived(libraries.filter((l) => l.app === "notes"));
const calendarLibs = $derived(libraries.filter((l) => l.app === "calendar"));
const contactLibs = $derived(libraries.filter((l) => l.app === "contacts"));
const parts = $derived(route.parts);
const section = $derived(parts[0] ?? "home");

function pick(list: Library[], id: string | undefined): Library | undefined {
  return list.find((l) => String(l.id) === id) ?? list[0];
}

const nav = [
  { id: "photos", label: "Photos", mark: "/brand/apps/photos.svg", to: "/photos" },
  { id: "messages", label: "Messages", mark: "/brand/apps/messages.svg", to: "/messages" },
  { id: "mail", label: "Mail", mark: "/brand/apps/mail.svg", to: "/mail" },
  { id: "files", label: "Files", mark: "/brand/apps/files.svg", to: "/files" },
  { id: "notes", label: "Notes", mark: "/brand/apps/notes.svg", to: "/notes" },
  { id: "calendar", label: "Calendar", mark: "/brand/apps/calendar.svg", to: "/calendar" },
  { id: "contacts", label: "Contacts", mark: "/brand/apps/contacts.svg", to: "/contacts" },
];
/** Apps with something in them first; those with nothing yet keep their order, after them. */
const empty = (id: string) => !libraries.some((l) => l.app === id && l.filled !== false);
const apps = $derived([...nav].sort((a, b) => Number(empty(a.id)) - Number(empty(b.id))));
/** On a phone, Home and four apps with something in them have a tab (these first); the others,
 *  empty ones greyed, are under More. */
const TABS = ["photos", "messages", "mail", "files"];
const tabs = $derived(
  apps
    .filter((n) => !empty(n.id))
    .sort((a, b) => (TABS.indexOf(a.id) + 1 || 99) - (TABS.indexOf(b.id) + 1 || 99))
    .slice(0, 4),
);
const more = $derived(
  apps.filter((n) => !tabs.includes(n)).map((n) => ({ ...n, empty: empty(n.id) })),
);
const PHOTO_VIEWS = ["albums", "undated", "received", "album", "tag", "review", "search"] as const;
const photoView = $derived(PHOTO_VIEWS.find((v) => v === parts[2]) ?? ("timeline" as const));
const adminTab = $derived(parts[1] ?? "users");

$effect(() => {
  const titles: Record<string, string> = {
    photos: "Photos",
    messages: "Messages",
    files: "Files",
    mail: "Mail",
    notes: "Notes",
    calendar: "Calendar",
    contacts: "Contacts",
    import: "Import",
    search: "Search",
    admin: "Admin",
  };
  document.title = titles[section] ? `${titles[section]} · Allod` : "Allod";
});
</script>

{#if user === undefined}
  <div class="boot">
    {#if bootError}
      <div class="boot-error">
        <p class="error-box">{bootError}</p>
        <button class="btn" onclick={load}>Try again</button>
      </div>
    {:else}
      <img src="/brand/allod.svg" alt="Loading Allod" width="56" height="56" />
    {/if}
  </div>
{:else if user === null}
  <SignIn {setupNeeded} onDone={load} />
{:else}
  <div class="shell">
    <aside class="side">
      <a class="brand" href="/" onclick={(e) => { e.preventDefault(); route.go("/"); }}>
        <img src="/brand/allod.svg" alt="" width="30" height="30" /><span>allod</span>
      </a>
      <nav aria-label="Apps">
        <a href="/" class:active={section === "home" || section === "search"} onclick={(e) => { e.preventDefault(); route.go("/"); }}>
          <span class="ico"><Icon name="home" /></span> Home
        </a>
        {#each apps as item (item.id)}
          <a
            href={item.to}
            class:active={section === item.id}
            class:empty={empty(item.id)}
            title={empty(item.id) ? "Nothing yet" : undefined}
            onclick={(e) => { e.preventDefault(); route.go(item.to); }}
          >
            <img src={item.mark} alt="" width="22" height="22" /> {item.label}
          </a>
        {/each}
        <div class="sep"></div>
        <a href="/import" class:active={section === "import"} onclick={(e) => { e.preventDefault(); route.go("/import"); }}>
          <span class="ico"><Icon name="import" /></span> Import
        </a>
        {#if user.isAdmin}
          <a href="/admin/users" class:active={section === "admin"} onclick={(e) => { e.preventDefault(); route.go("/admin/users"); }}>
            <span class="ico"><Icon name="admin" /></span> Admin
          </a>
        {/if}
      </nav>
      <div class="me">
        {#if user.quotaBytes}
          <div class="quota" title="{bytes(usedBytes)} of {bytes(user.quotaBytes)}">
            <div class="bar"><i style:width="{Math.min(100, (usedBytes / user.quotaBytes) * 100)}%"></i></div>
            <small>{bytes(usedBytes)} of {bytes(user.quotaBytes)}</small>
          </div>
        {/if}
        <button class="who" onclick={() => (account = true)}>
          <span class="avatar">{user.displayName.slice(0, 1).toUpperCase()}</span>
          <span><strong>{user.displayName}</strong><small>@{user.username}</small></span>
        </button>
        <LockButton />
        <button class="icon-btn" onclick={signOut} aria-label="Sign out" title="Sign out"><Icon name="logout" /></button>
      </div>
    </aside>

    <main class="main">
      {#if section === "photos"}
        {@const lib = pick(photoLibs, parts[1])}
        {#if lib}
          <Photos
            libraries={photoLibs}
            library={lib}
            view={photoView}
            album={photoView === "album" ? parts.slice(3).join("/") : undefined}
            tag={photoView === "tag" ? parts[3] : undefined}
            q={route.params.get("q") ?? ""}
            navigate={route.go}
          />
        {:else}
          <p class="none">You have no Photos library. Ask an admin to give you one.</p>
        {/if}
      {:else if section === "messages"}
        {@const lib = pick(messageLibs, parts[1])}
        {#if lib}
          <Messages
            libraries={messageLibs}
            library={lib}
            open={route.params.getAll("c")}
            focus={route.params.get("at") ?? undefined}
            navigate={route.go}
          />
        {:else}
          <p class="none">You have no Messages archive. Ask an admin to give you one.</p>
        {/if}
      {:else if section === "mail"}
        {@const lib = pick(mailLibs, parts[1])}
        {#if lib}
          <Mail libraries={mailLibs} library={lib} params={route.params} navigate={route.go} />
        {:else}
          <p class="none">You have no Mail archive. Ask an admin to give you one.</p>
        {/if}
      {:else if section === "notes"}
        {@const lib = pick(notesLibs, parts[1])}
        {#if lib}
          <Notes libraries={notesLibs} library={lib} params={route.params} navigate={route.go} />
        {:else}
          <p class="none">You have no Notes library. Ask an admin to give you one.</p>
        {/if}
      {:else if section === "calendar"}
        {@const lib = pick(calendarLibs, parts[1])}
        {#if lib}<Calendar library={lib} />{:else}<p class="none">You have no calendar library.</p>{/if}
      {:else if section === "contacts"}
        {@const lib = pick(contactLibs, parts[1])}
        {#if lib}<Contacts library={lib} />{:else}<p class="none">You have no address book.</p>{/if}
      {:else if section === "files"}
        <Files placeId={parts[1]} path={parts.slice(2).join("/")} opened={route.params.get("open") ?? undefined} navigate={route.go} />
      {:else if section === "home"}
        <Home name={user.displayName.split(" ")[0]} navigate={route.go} />
      {:else if section === "search"}
        <Search q={route.params.get("q") ?? ""} navigate={route.go} />
      {:else if section === "connect"}
        <Connect code={route.params.get("code") ?? ""} navigate={route.go} />
      {:else if section === "import"}
        <Import {libraries} params={route.params} onImported={refreshMe} navigate={route.go} />
      {:else if section === "admin" && user.isAdmin}
        <div class="admin">
          <header>
            <h1 class="title">Admin</h1>
            <div class="tabs" role="tablist">
              <button role="tab" aria-selected={adminTab === "users"} onclick={() => route.go("/admin/users")}><Icon name="users" size={16} /> Users</button>
              <button role="tab" aria-selected={adminTab === "libraries"} onclick={() => route.go("/admin/libraries")}><Icon name="library" size={16} /> Libraries</button>
              <button role="tab" aria-selected={adminTab === "server"} onclick={() => route.go("/admin/server")}><Icon name="server" size={16} /> Server</button>
            </div>
          </header>
          {#if adminTab === "libraries"}<Libraries onChange={refreshMe} />
          {:else if adminTab === "server"}<Server />
          {:else}<Users me={user} onChange={refreshMe} />{/if}
        </div>
      {:else}
        <p class="none">Nothing here. <a href="/photos" onclick={(e) => { e.preventDefault(); route.go("/photos"); }}>Go to your photos</a></p>
      {/if}
    </main>

    <nav class="tabbar" aria-label="Apps">
      <a href="/" class:active={section === "home" || section === "search"} onclick={(e) => { e.preventDefault(); route.go("/"); }}>
        <Icon name="home" size={24} /><span>Home</span>
      </a>
      {#each tabs as item (item.id)}
        <a href={item.to} class:active={section === item.id} onclick={(e) => { e.preventDefault(); route.go(item.to); }}>
          <img src={item.mark} alt="" width="24" height="24" /><span>{item.label}</span>
        </a>
      {/each}
      <button class:active={account || more.some((n) => n.id === section)} onclick={() => (account = true)}>
        <span class="you">
          <Icon name="users" size={24} />
          {#if seal.ready && seal.setUp}<span class="badge" class:open={!seal.locked} title={seal.locked ? "Locked" : "Unlocked"}><Icon name={seal.locked ? "lock" : "unlock"} size={12} stroke={2.2} /></span>{/if}
        </span>
        <span>More</span>
      </button>
    </nav>
  </div>
  <Account bind:open={account} {user} {usedBytes} onSignOut={signOut} onAdmin={() => route.go("/admin/users")} onImport={() => route.go("/import")} apps={more} onApp={(to) => route.go(to)} />
  <Unlock bind:open={seal.asking} />
{/if}

<style>
  .boot {
    min-height: 100dvh;
    display: grid;
    place-items: center;
  }
  .boot-error {
    display: grid;
    gap: 14px;
    justify-items: center;
    padding: 24px;
  }
  .boot img {
    animation: breathe 1.6s ease-in-out infinite;
  }
  @keyframes breathe {
    50% {
      transform: scale(0.92);
      opacity: 0.6;
    }
  }
  .shell {
    display: grid;
    grid-template-columns: 236px 1fr;
    min-height: 100dvh;
  }
  .side {
    position: sticky;
    top: 0;
    height: 100dvh;
    display: flex;
    flex-direction: column;
    gap: 18px;
    padding: 20px 14px 16px;
    border-right: 1px solid var(--line);
    background: var(--paper-2);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 10px 8px;
    color: var(--ink);
    text-decoration: none;
  }
  .brand span {
    font: 600 24px/1 var(--display);
    letter-spacing: -0.03em;
  }
  nav {
    display: grid;
    gap: 2px;
  }
  nav a {
    display: flex;
    align-items: center;
    gap: 12px;
    height: 42px;
    padding: 0 10px;
    border-radius: 11px;
    color: var(--ink-2);
    font-weight: 600;
    text-decoration: none;
    transition: background 0.15s, color 0.15s;
  }
  nav a:hover {
    background: var(--hover);
    color: var(--ink);
  }
  nav a.empty:not(.active) {
    color: var(--muted);
    font-weight: 500;
  }
  nav a.empty:not(.active) img {
    opacity: 0.4;
    filter: grayscale(1);
  }
  nav a.active {
    background: var(--surface);
    color: var(--ink);
    box-shadow: var(--shadow-sm);
  }
  .ico {
    display: grid;
    place-items: center;
    width: 22px;
    color: var(--muted);
  }
  .sep {
    height: 1px;
    background: var(--line);
    margin: 10px 8px;
  }
  .me {
    margin-top: auto;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .quota {
    width: 100%;
    display: grid;
    gap: 6px;
    padding: 0 10px 10px;
  }
  .quota small {
    color: var(--muted);
    font-size: 12px;
  }
  .who {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    padding: 6px;
    border: 0;
    border-radius: 12px;
    background: transparent;
    cursor: pointer;
    text-align: left;
  }
  .who:hover {
    background: var(--hover);
  }
  .who > span:last-child {
    display: grid;
    min-width: 0;
    line-height: 1.25;
  }
  .who strong {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 14px;
  }
  .who small {
    color: var(--muted);
    font-size: 12px;
  }
  .avatar {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    background: var(--accent);
    color: var(--accent-ink);
    font-weight: 700;
    flex: none;
  }
  .main {
    min-width: 0;
  }
  .none {
    padding: 48px;
    color: var(--muted);
  }
  .admin {
    padding: 28px clamp(16px, 3vw, 36px) 80px;
  }
  .admin header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 14px;
    margin-bottom: 22px;
  }
  .tabbar {
    display: none;
  }
  @media (max-width: 820px) {
    .shell {
      grid-template-columns: 1fr;
      padding-bottom: calc(64px + env(safe-area-inset-bottom));
    }
    .side {
      display: none;
    }
    .tabbar {
      position: fixed;
      inset: auto 0 0 0;
      z-index: 50;
      display: grid;
      /* One column per entry, however many apps there are. */
      grid-auto-flow: column;
      grid-auto-columns: minmax(0, 1fr);
      height: calc(64px + env(safe-area-inset-bottom));
      padding-bottom: env(safe-area-inset-bottom);
      background: color-mix(in srgb, var(--paper-2) 92%, transparent);
      backdrop-filter: blur(14px);
      border-top: 1px solid var(--line);
    }
    .tabbar a,
    .tabbar button {
      /* The whole bar's height (not the side nav's 42px), so labels line up. */
      height: auto;
      padding: 0;
      display: grid;
      place-items: center;
      align-content: center;
      gap: 3px;
      border: 0;
      background: none;
      color: var(--muted);
      font-size: 11px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
    }
    .tabbar .active {
      color: var(--accent);
    }
    .you {
      position: relative;
      display: grid;
      height: 24px;
      line-height: 0;
    }
    .badge {
      position: absolute;
      right: -7px;
      bottom: -3px;
      display: grid;
      place-items: center;
      width: 17px;
      height: 17px;
      border-radius: 50%;
      background: var(--paper-2);
      color: var(--muted);
    }
    .badge.open {
      color: var(--accent);
    }
    .tabbar a:not(.active) img {
      filter: grayscale(0.6);
      opacity: 0.75;
    }
  }
</style>
