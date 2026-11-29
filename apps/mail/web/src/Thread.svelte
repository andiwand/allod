<script lang="ts">
// A thread: its messages oldest first, the one picked open. HTML mail is shown as its own page in
// a sandboxed frame (no scripts, remote images only when asked); text as text.
import { DocumentView, isDocumentName } from "@allod/documents-web";
import { Avatar, bytes, Dialog, downloadZip, get, Icon, post, qs } from "@allod/web-ui";
import { untrack } from "svelte";
import {
  type AttachmentInfo,
  folderName,
  longDate,
  type MessageDetail,
  type MessageSummary,
  shortDate,
  who,
} from "./types.ts";

let {
  library,
  uid,
  canWrite,
  onBack,
  onChanged,
  onDeleted,
}: {
  library: number;
  uid: string;
  canWrite: boolean;
  onBack: () => void;
  onChanged: (m: MessageSummary) => void;
  onDeleted: (uids: string[]) => void;
} = $props();

let messages: MessageSummary[] | undefined = $state();
let open: string[] = $state([]);
let details: Record<string, MessageDetail> = $state({});
let images: Record<string, boolean> = $state({});
let error = $state("");
let deleting: MessageSummary | undefined = $state();
let reading: { uid: string; a: AttachmentInfo } | undefined = $state();
/** What adding an invitation to the calendar said, per message. */
let added: Record<string, string> = $state({});

const isCalendar = (a: AttachmentInfo) => /calendar/i.test(a.type) || /\.ics$/i.test(a.name);
async function toCalendar(m: string, a: AttachmentInfo) {
  added[m] = "Adding…";
  try {
    const r = await post<{ added: number; updated: number }>(`/api/mail/${library}/to-calendar`, {
      m,
      part: a.part,
    });
    added[m] = r.updated && !r.added ? "Updated in your calendar." : "Added to your calendar.";
  } catch (e) {
    added[m] = (e as Error).message;
  }
}

async function load() {
  const id = uid;
  error = "";
  try {
    const r = await get<{ messages: MessageSummary[] }>(
      `/api/mail/${library}/thread${qs({ m: id })}`,
    );
    if (id !== uid) return;
    messages = r.messages;
    open = [id];
    await show(id);
  } catch (e) {
    if (id === uid) error = (e as Error).message;
  }
}

$effect(() => {
  void uid;
  void library;
  messages = undefined;
  details = {};
  untrack(load);
});

async function show(id: string) {
  if (!details[id]) {
    const r = await get<{ message: MessageDetail }>(`/api/mail/${library}/message${qs({ m: id })}`);
    details[id] = r.message;
  }
  const m = messages?.find((x) => x.uid === id);
  // Opening a message reads it.
  if (m && !m.seen && canWrite) await flag(m, { seen: true });
}

function toggle(m: MessageSummary) {
  if (open.includes(m.uid)) open = open.filter((x) => x !== m.uid);
  else {
    open = [...open, m.uid];
    show(m.uid).catch((e: Error) => (error = e.message));
  }
}

async function flag(m: MessageSummary, change: { seen?: boolean; flagged?: boolean }) {
  try {
    const r = await post<{ messages: MessageSummary[] }>(`/api/mail/${library}/flags`, {
      uids: [m.uid],
      ...change,
    });
    const next = r.messages[0];
    if (!next) return;
    messages = messages?.map((x) => (x.uid === next.uid ? { ...x, ...next } : x));
    onChanged(next);
  } catch (e) {
    error = (e as Error).message;
  }
}

async function remove(m: MessageSummary) {
  try {
    await post(`/api/mail/${library}/delete`, { uids: [m.uid] });
    deleting = undefined;
    messages = messages?.filter((x) => x.uid !== m.uid);
    onDeleted([m.uid]);
    if (!messages?.length) onBack();
  } catch (e) {
    error = (e as Error).message;
  }
}

const subject = $derived(
  messages?.find((m) => m.uid === uid)?.subject || messages?.[0]?.subject || "",
);
const attachmentUrl = (id: string, a: AttachmentInfo, download = false) =>
  `/api/mail/${library}/attachment${qs({ m: id, part: a.part, download: download ? 1 : undefined })}`;
const isImage = (a: AttachmentInfo) => /^image\/(png|jpe?g|gif|webp|avif)$/i.test(a.type);
const pageUrl = (id: string) =>
  `/api/mail/${library}/page${qs({ m: id, images: images[id] ? 1 : undefined })}`;

/** Text cut into pieces: links (http, https, mailto) and the rest, rendered as text. */
function pieces(text: string): { text: string; href?: string; quote?: boolean }[] {
  const out: { text: string; href?: string; quote?: boolean }[] = [];
  for (const line of text.split(/(?<=\n)/)) {
    const quote = line.trimStart().startsWith(">");
    let last = 0;
    for (const m of line.matchAll(/\b(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]]|mailto:[^\s<>"]+)/gi)) {
      if (m.index > last) out.push({ text: line.slice(last, m.index), quote });
      out.push({ text: m[0], href: m[0], quote });
      last = m.index + m[0].length;
    }
    if (last < line.length) out.push({ text: line.slice(last), quote });
  }
  return out;
}

const people = (list: { name: string; address: string }[]) =>
  list.map((p) => p.name || p.address).join(", ");
</script>

<article class="thread">
  <header class="top">
    <button class="icon-btn back" onclick={onBack} aria-label="Back to the list"><Icon name="back" /></button>
    <h2>{subject || "(no subject)"}</h2>
    {#if messages && messages.length > 1}<span class="chip">{messages.length}</span>{/if}
  </header>
  {#if error}<p class="error-box">{error}</p>{/if}
  {#if !messages}
    <div class="loading"><span class="skeleton line"></span><span class="skeleton block"></span></div>
  {:else}
    <div class="list">
      {#each messages as m (m.uid)}
        {@const d = details[m.uid]}
        <section class="msg card" class:open={open.includes(m.uid)} class:unread={!m.seen}>
          <button class="head" onclick={() => toggle(m)} aria-expanded={open.includes(m.uid)}>
            <Avatar name={who(m.from)} size={38} />
            <span class="who">
              <strong>{who(m.from)}</strong>
              {#if open.includes(m.uid) && d}
                <small>{m.from?.address}{#if d.to.length} · to {people(d.to)}{/if}{#if d.cc.length} · cc {people(d.cc)}{/if}</small>
              {:else}
                <small class="snip">{m.snippet}</small>
              {/if}
            </span>
            <span class="meta">
              {#if m.attachments}<Icon name="clip" size={15} />{/if}
              {#if m.flagged}<span class="flagged"><Icon name="flag" size={15} /></span>{/if}
              <time title={longDate(m.date)}>{open.includes(m.uid) ? longDate(m.date) : shortDate(m.date)}</time>
            </span>
          </button>
          {#if open.includes(m.uid)}
            <div class="tools">
              <span class="where"><Icon name="folder" size={14} /> {m.account} · {folderName(m.folder.split("/").at(-1) ?? m.folder)}{#each m.labels as l (l)}<span class="chip label">{l}</span>{/each}</span>
              {#if canWrite}
                <button class="icon-btn" onclick={() => flag(m, { flagged: !m.flagged })} aria-pressed={m.flagged} aria-label={m.flagged ? "Remove the flag" : "Flag"} title={m.flagged ? "Remove the flag" : "Flag"}><Icon name="flag" size={18} /></button>
                <button class="icon-btn" onclick={() => flag(m, { seen: !m.seen })} aria-label={m.seen ? "Mark as unread" : "Mark as read"} title={m.seen ? "Mark as unread" : "Mark as read"}><Icon name="mail" size={18} /></button>
              {/if}
              <a class="icon-btn" href={`/api/mail/${library}/raw${qs({ m: m.uid })}`} download aria-label="Download as .eml" title="Download as .eml"><Icon name="download" size={18} /></a>
              {#if canWrite}<button class="icon-btn" onclick={() => (deleting = m)} aria-label="Delete" title="Delete"><Icon name="trash" size={18} /></button>{/if}
            </div>
            {#if !d}
              <div class="body"><span class="skeleton block"></span></div>
            {:else}
              {#if d.hasHtml && d.remoteContent && !images[m.uid]}
                <div class="remote">
                  <Icon name="image" size={18} />
                  <span>Pictures from the web are blocked, so the sender can't see that you opened this.</span>
                  <button class="btn ghost small" onclick={() => (images[m.uid] = true)}>Show images</button>
                </div>
              {/if}
              {#if d.hasHtml}
                <!-- No allow-scripts, no allow-same-origin: mail never runs code, can't reach the app. -->
                <iframe class="html" title={m.subject} src={pageUrl(m.uid)} sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer"></iframe>
              {:else}
                <div class="body text">{#each pieces(d.text) as p, i (i)}{#if p.href}<a href={p.href} target="_blank" rel="noopener noreferrer" class:quote={p.quote}>{p.text}</a>{:else}<span class:quote={p.quote}>{p.text}</span>{/if}{/each}</div>
              {/if}
              {@const invite = d.attachmentList.find(isCalendar)}
              {#if invite}
                <div class="invite">
                  <Icon name="calendar" size={18} />
                  <span>{added[m.uid] ?? "An invitation or event."}</span>
                  {#if !added[m.uid]}<button class="btn small" onclick={() => toCalendar(m.uid, invite)}>Add to calendar</button>{/if}
                </div>
              {/if}
              {@const files = d.attachmentList.filter((a) => !a.inline)}
              {#if files.length}
                <div class="files">
                  {#each files as a (a.part)}
                    {#if isImage(a)}
                      <a class="file image" href={attachmentUrl(m.uid, a)} target="_blank" rel="noopener" title={a.name}>
                        <img src={attachmentUrl(m.uid, a)} alt={a.name} loading="lazy" />
                        <span><b>{a.name}</b><small>{bytes(a.size)}</small></span>
                      </a>
                    {:else if isDocumentName(a.name)}
                      <button class="file" onclick={() => (reading = { uid: m.uid, a })} title="Open {a.name}">
                        <span class="ico"><Icon name="file" size={22} /></span>
                        <span><b>{a.name}</b><small>{bytes(a.size)} · open</small></span>
                      </button>
                    {:else}
                      <a class="file" href={attachmentUrl(m.uid, a, true)} download title="Download {a.name}">
                        <span class="ico"><Icon name="download" size={22} /></span>
                        <span><b>{a.name}</b><small>{bytes(a.size)}</small></span>
                      </a>
                    {/if}
                  {/each}
                </div>
                {#if files.length > 1}
                  <button class="btn quiet small all" onclick={() => downloadZip(`/api/mail/${library}/zip`, { m: m.uid }).catch((e: Error) => (error = e.message))}><Icon name="download" size={16} /> Download all {files.length} as a zip</button>
                {/if}
              {/if}
            {/if}
          {/if}
        </section>
      {/each}
    </div>
  {/if}
</article>

{#if deleting}
  {@const m = deleting}
  <Dialog bind:open={() => true, (v) => !v && (deleting = undefined)} title="Delete this message?" width={440}>
    <p class="plain">“{m.subject || "(no subject)"}” leaves the archive for good, with its attachments. A later sync or import won't bring it back. The copy on your mail server, if there is one, stays.</p>
    {#snippet actions()}
      <button class="btn ghost" onclick={() => (deleting = undefined)}>Keep it</button>
      <button class="btn danger" onclick={() => remove(m)}>Delete</button>
    {/snippet}
  </Dialog>
{/if}

{#if reading}
  {@const r = reading}
  <DocumentView
    name={r.a.name}
    page={(key) => `/api/mail/${library}/doc${qs({ m: r.uid, part: r.a.part, key })}`}
    download={attachmentUrl(r.uid, r.a, true)}
    unlock={async (password) => (await post<{ key: string }>(`/api/mail/${library}/doc/unlock`, { m: r.uid, part: r.a.part, password })).key}
    onClose={() => (reading = undefined)}
  />
{/if}

<style>
  .thread {
    height: 100%;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .top {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 22px clamp(14px, 2.4vw, 30px) 12px;
  }
  .top h2 {
    flex: 1;
    min-width: 0;
    font: 500 24px/1.2 var(--display);
    overflow-wrap: anywhere;
  }
  .back {
    display: none;
  }
  .list {
    flex: 1;
    overflow-y: auto;
    padding: 4px clamp(10px, 2.4vw, 30px) 40px;
    display: grid;
    align-content: start;
    gap: 10px;
  }
  .msg {
    overflow: hidden;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 12px;
    width: 100%;
    padding: 12px 14px;
    border: 0;
    background: none;
    text-align: left;
    cursor: pointer;
    color: inherit;
  }
  .head:hover {
    background: var(--hover);
  }
  .who {
    display: grid;
    min-width: 0;
    flex: 1;
  }
  .who small {
    color: var(--muted);
    font-size: 12.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .unread .who strong {
    color: var(--accent);
  }
  .meta {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--muted);
    font-size: 12.5px;
    flex: none;
  }
  .flagged {
    color: var(--accent);
    display: inline-flex;
  }
  .tools {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 0 10px 6px 14px;
  }
  .where {
    flex: 1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    color: var(--muted);
    font-size: 12.5px;
    min-width: 0;
  }
  .label {
    height: 20px;
    font-size: 11px;
  }
  .tools .icon-btn[aria-pressed="true"] {
    color: var(--accent);
  }
  .remote {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0 14px 8px;
    padding: 8px 12px;
    border-radius: var(--radius-sm);
    background: var(--hover);
    color: var(--ink-2);
    font-size: 13px;
  }
  .remote span {
    flex: 1;
  }
  .html {
    display: block;
    width: 100%;
    height: max(420px, 68vh);
    border: 0;
    border-top: 1px solid var(--line);
    background: #fff;
  }
  .body {
    padding: 4px 18px 18px;
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-size: 15px;
    line-height: 1.6;
  }
  .text .quote {
    color: var(--muted);
  }
  .files {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    padding: 12px 14px 16px;
    border-top: 1px solid var(--line);
  }
  .file {
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: 260px;
    padding: 8px 12px 8px 8px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--line);
    background: var(--raised);
    color: var(--ink);
    text-decoration: none;
    cursor: pointer;
    text-align: left;
    font: inherit;
  }
  .file:hover {
    border-color: var(--line-strong);
    text-decoration: none;
  }
  .file > span:last-child {
    display: grid;
    min-width: 0;
  }
  .file b {
    font-weight: 600;
    font-size: 13px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file small {
    color: var(--muted);
    font-size: 12px;
  }
  .ico {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    border-radius: 8px;
    background: var(--hover);
    color: var(--ink-2);
    flex: none;
  }
  .file.image img {
    width: 56px;
    height: 56px;
    object-fit: cover;
    border-radius: 6px;
    flex: none;
    background: var(--hover);
  }
  .loading {
    display: grid;
    gap: 12px;
    padding: 20px 30px;
  }
  .skeleton.line {
    height: 18px;
    width: 40%;
    border-radius: 6px;
  }
  .skeleton.block {
    display: block;
    height: 160px;
    border-radius: 12px;
  }
  .plain {
    margin: 0;
    color: var(--ink-2);
  }
  @media (max-width: 600px) {
    .head {
      flex-wrap: wrap;
    }
    .open .meta {
      order: 3;
      flex-basis: 100%;
      padding-left: 50px;
    }
  }
  @media (max-width: 820px) {
    .back {
      display: inline-grid;
    }
    .top {
      padding: 12px 10px 8px;
    }
    .top h2 {
      font-size: 20px;
    }
    .list {
      padding: 4px 8px 24px;
    }
  }
  .all {
    margin-top: 8px;
  }
  .invite {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 10px 0;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--surface);
    font-size: 14px;
  }
  .invite span {
    flex: 1;
  }
</style>
