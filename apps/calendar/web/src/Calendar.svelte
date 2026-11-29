<script lang="ts">
// Calendar: a month at a time (on a phone, what comes next), every calendar in its colour, and a
// dialog to make or change an event: all day or with times, where, notes, repeating. The files
// are the ones phones and Thunderbird sync over CalDAV. See spec/calendar.md.
import { ApiError, Dialog, del, Empty, get, Icon, type Library, post, qs } from "@allod/web-ui";
import { untrack } from "svelte";

let { library }: { library: Library } = $props();

interface Cal {
  id: string;
  name: string;
  color?: string;
  count: number;
}
interface Occurrence {
  calendar: string;
  name: string;
  uid: string;
  summary: string;
  location?: string;
  description?: string;
  start: string;
  end: string;
  allDay: boolean;
  recurring: boolean;
  rrule?: string;
  etag: string;
}

const PALETTE = ["#c4532f", "#3a7bd5", "#2e9e6b", "#8a3ad5", "#d58a2e", "#d53a7b", "#4a8c8c"];

let calendars: Cal[] = $state([]);
let writable = $state(false);
let events: Occurrence[] = $state([]);
let error = $state("");
let hidden: string[] = $state(load("allod.calendar.hidden"));
/** The first day of the month shown. */
let month = $state(firstOfMonth(new Date()));
let width = $state(1000);
const phone = $derived(width < 700);

function load(k: string): string[] {
  try {
    return JSON.parse(localStorage.getItem(k) ?? "[]");
  } catch {
    return [];
  }
}
function firstOfMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}
const colorOf = (id: string) => {
  const c = calendars.find((x) => x.id === id);
  return c?.color ?? PALETTE[Math.max(0, calendars.indexOf(c as Cal)) % PALETTE.length];
};

/** The days of the grid: whole weeks, Monday first, around the month. */
const days = $derived.by(() => {
  const first = new Date(month);
  const lead = (first.getDay() + 6) % 7;
  const start = new Date(first.getFullYear(), first.getMonth(), 1 - lead);
  const out: Date[] = [];
  for (let i = 0; i < 42; i++)
    out.push(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  return out;
});

async function loadCalendars() {
  try {
    const r = await get<{ calendars: Cal[]; writable: boolean }>(`/api/calendar/${library.id}`);
    calendars = r.calendars;
    writable = r.writable;
  } catch (e) {
    error = (e as Error).message;
  }
}

async function loadEvents() {
  const from = phone ? new Date(new Date().setHours(0, 0, 0, 0)) : (days[0] as Date);
  const to = phone
    ? new Date(from.getFullYear(), from.getMonth() + 3, from.getDate())
    : new Date((days[41] as Date).getTime() + 86_400_000);
  try {
    const r = await get<{ events: Occurrence[] }>(
      `/api/calendar/${library.id}/events${qs({ from: from.toISOString(), to: to.toISOString() })}`,
    );
    events = r.events;
    error = "";
  } catch (e) {
    error = (e as Error).message;
  }
}

$effect(() => {
  void library.id;
  untrack(loadCalendars);
});
$effect(() => {
  void month;
  void phone;
  void library.id;
  untrack(loadEvents);
});

const visible = $derived(events.filter((e) => !hidden.includes(e.calendar)));
const dayKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
/** The events touching a day (local time). */
function on(d: Date): Occurrence[] {
  const key = dayKey(d);
  const next = dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1));
  return visible.filter((e) => {
    if (e.allDay) return e.start <= key && e.end > key;
    const s = dayKey(new Date(e.start));
    const en = new Date(new Date(e.end).getTime() - 1);
    return s <= key && dayKey(en) >= key && s < next;
  });
}
const timeOf = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const today = dayKey(new Date());

function toggle(id: string) {
  hidden = hidden.includes(id) ? hidden.filter((h) => h !== id) : [...hidden, id];
  try {
    localStorage.setItem("allod.calendar.hidden", JSON.stringify(hidden));
  } catch {}
}

// ---------- the event dialog ----------

interface Draft {
  calendar: string;
  name?: string;
  etag?: string;
  summary: string;
  allDay: boolean;
  /** Local "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm". */
  start: string;
  end: string;
  location: string;
  description: string;
  repeat: string;
  /** A repetition the dialog doesn't offer, kept as it is. */
  rrule?: string;
}
let draft: Draft | undefined = $state();
let saving = $state(false);
let draftError = $state("");

const localInput = (d: Date) =>
  `${dayKey(d)}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const REPEATS: Record<string, string> = {
  "": "Doesn't repeat",
  "FREQ=DAILY": "Every day",
  "FREQ=WEEKLY": "Every week",
  "FREQ=MONTHLY": "Every month",
  "FREQ=YEARLY": "Every year",
};

function newEvent(day?: Date) {
  if (!writable || !calendars.length) return;
  const start = day ? new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9) : new Date();
  if (!day) start.setMinutes(0, 0, 0);
  const end = new Date(start.getTime() + 3_600_000);
  draft = {
    calendar: calendars.find((c) => !hidden.includes(c.id))?.id ?? (calendars[0] as Cal).id,
    summary: "",
    allDay: false,
    start: localInput(start),
    end: localInput(end),
    location: "",
    description: "",
    repeat: "",
  };
  draftError = "";
}

async function openEvent(e: Occurrence) {
  try {
    const r = await get<{ event: Occurrence }>(
      `/api/calendar/${library.id}/event${qs({ calendar: e.calendar, name: e.name })}`,
    );
    const ev = r.event;
    const known = ev.rrule && ev.rrule in REPEATS;
    draft = {
      calendar: ev.calendar,
      name: ev.name,
      etag: ev.etag,
      summary: ev.summary,
      allDay: ev.allDay,
      start: ev.allDay ? ev.start : localInput(new Date(ev.start)),
      end: ev.allDay
        ? dayKey(new Date(new Date(`${ev.end}T00:00`).getTime() - 86_400_000))
        : localInput(new Date(ev.end)),
      location: ev.location ?? "",
      description: ev.description ?? "",
      repeat: known ? (ev.rrule as string) : ev.rrule ? "keep" : "",
      ...(ev.rrule && !known ? { rrule: ev.rrule } : {}),
    };
    draftError = "";
  } catch (err) {
    error = (err as Error).message;
  }
}

async function save() {
  const d = draft;
  if (!d) return;
  saving = true;
  draftError = "";
  try {
    const iso = (v: string) => new Date(v).toISOString();
    // An all-day event ends the day after its last day (as iCalendar has it).
    const endDay = (v: string) => {
      const x = new Date(`${v}T00:00`);
      return dayKey(new Date(x.getFullYear(), x.getMonth(), x.getDate() + 1));
    };
    await post(`/api/calendar/${library.id}/event`, {
      calendar: d.calendar,
      ...(d.name ? { name: d.name, etag: d.etag } : {}),
      summary: d.summary,
      allDay: d.allDay,
      start: d.allDay ? d.start.slice(0, 10) : iso(d.start),
      end: d.allDay ? endDay(d.end.slice(0, 10)) : iso(d.end),
      location: d.location,
      description: d.description,
      ...(d.repeat === "keep" ? {} : { rrule: d.repeat }),
    });
    draft = undefined;
    await Promise.all([loadEvents(), loadCalendars()]);
  } catch (e) {
    draftError =
      e instanceof ApiError && e.status === 409
        ? "This event was changed elsewhere meanwhile; close and open it again."
        : (e as Error).message;
  } finally {
    saving = false;
  }
}

async function remove() {
  const d = draft;
  if (!d?.name) return;
  try {
    await del(
      `/api/calendar/${library.id}/event${qs({ calendar: d.calendar, name: d.name, etag: d.etag })}`,
    );
    draft = undefined;
    await loadEvents();
  } catch (e) {
    draftError = (e as Error).message;
  }
}

let making = $state(false);
let calName = $state("");
async function makeCalendar() {
  try {
    await post(`/api/calendar/${library.id}/calendars`, {
      name: calName.trim(),
      color: PALETTE[calendars.length % PALETTE.length],
    });
    making = false;
    calName = "";
    await loadCalendars();
  } catch (e) {
    error = (e as Error).message;
  }
}

const monthTitle = $derived(
  month.toLocaleDateString(undefined, { month: "long", year: "numeric" }),
);
const weekdays = $derived(
  Array.from({ length: 7 }, (_, i) =>
    new Date(2024, 0, 1 + i).toLocaleDateString(undefined, { weekday: "short" }),
  ),
);
/** Upcoming (phone): grouped by day. */
const agenda = $derived.by(() => {
  const groups: { day: string; label: string; items: Occurrence[] }[] = [];
  for (const e of visible) {
    const key = e.allDay ? e.start : dayKey(new Date(e.start));
    let g = groups.at(-1);
    if (g?.day !== key) {
      g = {
        day: key,
        label: new Date(`${key}T12:00`).toLocaleDateString(undefined, {
          weekday: "long",
          day: "numeric",
          month: "long",
        }),
        items: [],
      };
      groups.push(g);
    }
    g.items.push(e);
  }
  return groups;
});
</script>

<div class="page" bind:clientWidth={width}>
  <header class="head">
    <div>
      <h1 class="title">{phone ? "Calendar" : monthTitle}</h1>
      <p class="subtitle">{phone ? "What comes next" : `${visible.length} events`}</p>
    </div>
    <div class="controls">
      {#if !phone}
        <button class="icon-btn" aria-label="Previous month" onclick={() => (month = new Date(month.getFullYear(), month.getMonth() - 1, 1))}><Icon name="left" /></button>
        <button class="btn ghost small" onclick={() => (month = firstOfMonth(new Date()))}>Today</button>
        <button class="icon-btn" aria-label="Next month" onclick={() => (month = new Date(month.getFullYear(), month.getMonth() + 1, 1))}><Icon name="right" /></button>
      {/if}
      {#if writable}<button class="btn small" onclick={() => newEvent()}><Icon name="plus" size={16} /> Event</button>{/if}
    </div>
  </header>

  <nav class="cals" aria-label="Calendars">
    {#each calendars as c (c.id)}
      <button class="cal" class:off={hidden.includes(c.id)} onclick={() => toggle(c.id)} title={hidden.includes(c.id) ? "Show" : "Hide"}>
        <span class="dot" style:background={colorOf(c.id)}></span>{c.name}
      </button>
    {/each}
    {#if writable}<button class="cal quiet" onclick={() => { calName = ""; making = true; }}><Icon name="plus" size={14} /> Calendar</button>{/if}
  </nav>

  {#if error}<p class="error-box">{error}</p>{/if}

  {#if phone}
    {#if agenda.length === 0}
      <Empty mark="/brand/apps/calendar.svg" title="Nothing coming up">
        New events show here; phones and Thunderbird sync with this calendar (see Devices and apps under your name).
      </Empty>
    {/if}
    {#each agenda as g (g.day)}
      <section class="day-group">
        <h2 class:today={g.day === today}>{g.label}</h2>
        {#each g.items as e (e.name + e.start)}
          <button class="item" onclick={() => openEvent(e)}>
            <span class="bar" style:background={colorOf(e.calendar)}></span>
            <span class="time">{e.allDay ? "All day" : timeOf(e.start)}</span>
            <span class="what"><strong>{e.summary}</strong>{#if e.location}<small>{e.location}</small>{/if}</span>
            {#if e.recurring}<Icon name="refresh" size={14} />{/if}
          </button>
        {/each}
      </section>
    {/each}
  {:else}
    <div class="grid">
      {#each weekdays as w (w)}<div class="wd">{w}</div>{/each}
      {#each days as d (d.getTime())}
        {@const list = on(d)}
        <div class="cell" class:other={d.getMonth() !== month.getMonth()} class:today={dayKey(d) === today} role="button" tabindex="0" ondblclick={() => newEvent(d)} onkeydown={(e) => e.key === "Enter" && newEvent(d)}>
          <span class="num">{d.getDate()}</span>
          {#each list.slice(0, 4) as e (e.name + e.start)}
            <button class="ev" class:all={e.allDay} style:--c={colorOf(e.calendar)} onclick={(ev) => { ev.stopPropagation(); openEvent(e); }} title={e.summary}>
              {#if !e.allDay}<span class="t">{timeOf(e.start)}</span>{/if}{e.summary}
            </button>
          {/each}
          {#if list.length > 4}<small class="more">+{list.length - 4} more</small>{/if}
        </div>
      {/each}
    </div>
    <p class="muted hint">Double-click a day for a new event there.</p>
  {/if}
</div>

{#if draft}
  {@const d = draft}
  <Dialog bind:open={() => true, (v) => !v && (draft = undefined)} title={d.name ? "Event" : "New event"} width={520}>
    <form id="ev" class="form" onsubmit={(e) => { e.preventDefault(); save(); }}>
      <!-- svelte-ignore a11y_autofocus -->
      <input class="input big" bind:value={d.summary} placeholder="Title" aria-label="Title" autofocus disabled={!writable} />
      <label class="check"><input type="checkbox" bind:checked={d.allDay} onchange={() => { if (d.allDay) { d.start = d.start.slice(0, 10); d.end = d.end.slice(0, 10); } else { d.start = `${d.start.slice(0, 10)}T09:00`; d.end = `${d.end.slice(0, 10)}T10:00`; } }} disabled={!writable} /> All day</label>
      <div class="row">
        <label>Starts<input class="input" type={d.allDay ? "date" : "datetime-local"} bind:value={d.start} disabled={!writable} /></label>
        <label>Ends<input class="input" type={d.allDay ? "date" : "datetime-local"} bind:value={d.end} disabled={!writable} /></label>
      </div>
      <div class="row">
        <label>Repeats
          <select class="select" bind:value={d.repeat} disabled={!writable}>
            {#each Object.entries(REPEATS) as [k, v] (k)}<option value={k}>{v}</option>{/each}
            {#if d.rrule}<option value="keep">As set elsewhere ({d.rrule})</option>{/if}
          </select>
        </label>
        <label>Calendar
          <select class="select" bind:value={d.calendar} disabled={!writable || !!d.name}>
            {#each calendars as c (c.id)}<option value={c.id}>{c.name}</option>{/each}
          </select>
        </label>
      </div>
      <input class="input" bind:value={d.location} placeholder="Where" aria-label="Where" disabled={!writable} />
      <textarea class="input" bind:value={d.description} placeholder="Notes" aria-label="Notes" rows="3" disabled={!writable}></textarea>
      {#if draftError}<p class="error-box">{draftError}</p>{/if}
    </form>
    {#snippet actions()}
      {#if d.name && writable}<button class="btn danger" onclick={remove}>Delete</button>{/if}
      <span class="grow"></span>
      <button class="btn ghost" onclick={() => (draft = undefined)}>Cancel</button>
      {#if writable}<button class="btn" type="submit" form="ev" disabled={saving}>{saving ? "Saving…" : "Save"}</button>{/if}
    {/snippet}
  </Dialog>
{/if}

<Dialog bind:open={making} title="New calendar" width={400}>
  <form id="nc" onsubmit={(e) => { e.preventDefault(); makeCalendar(); }}>
    <input class="input" bind:value={calName} placeholder="Name" aria-label="Calendar name" />
  </form>
  {#snippet actions()}
    <button class="btn ghost" onclick={() => (making = false)}>Cancel</button>
    <button class="btn" type="submit" form="nc" disabled={!calName.trim()}>Make it</button>
  {/snippet}
</Dialog>

<style>
  .page {
    padding: 28px clamp(16px, 3vw, 36px) 80px;
  }
  .head {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    gap: 16px;
    flex-wrap: wrap;
    margin-bottom: 12px;
  }
  .controls {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  .cals {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 14px;
  }
  .cal {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface);
    color: var(--ink);
    font: 500 13px inherit;
    cursor: pointer;
  }
  .cal.off {
    opacity: 0.45;
  }
  .cal.quiet {
    border-style: dashed;
    color: var(--muted);
  }
  .dot {
    width: 10px;
    height: 10px;
    border-radius: 999px;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    border-top: 1px solid var(--line);
    border-left: 1px solid var(--line);
  }
  .wd {
    padding: 6px 8px;
    font-size: 12px;
    color: var(--muted);
    border-right: 1px solid var(--line);
    border-bottom: 1px solid var(--line);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .cell {
    min-height: 104px;
    padding: 4px;
    border-right: 1px solid var(--line);
    border-bottom: 1px solid var(--line);
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    cursor: default;
  }
  .cell.other {
    background: var(--hover);
    color: var(--muted);
  }
  .num {
    font-size: 13px;
    padding: 2px 4px;
    align-self: flex-start;
    border-radius: 999px;
    min-width: 22px;
    text-align: center;
  }
  .cell.today .num {
    background: var(--accent);
    color: var(--accent-ink);
    font-weight: 600;
  }
  .ev {
    display: block;
    width: 100%;
    text-align: left;
    border: 0;
    border-left: 3px solid var(--c);
    border-radius: 4px;
    padding: 1px 5px;
    background: color-mix(in srgb, var(--c) 12%, transparent);
    color: var(--ink);
    font: 12px inherit;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;
  }
  .ev.all {
    background: color-mix(in srgb, var(--c) 30%, transparent);
  }
  .ev .t {
    color: var(--muted);
    margin-right: 4px;
  }
  .more {
    color: var(--muted);
    padding-left: 5px;
  }
  .hint {
    font-size: 13px;
  }
  .day-group h2 {
    font: 600 14px inherit;
    margin: 18px 0 6px;
    color: var(--muted);
  }
  .day-group h2.today {
    color: var(--accent);
  }
  .item {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 10px 8px;
    border: 0;
    border-bottom: 1px solid var(--line);
    background: none;
    color: var(--ink);
    text-align: left;
    font: inherit;
    cursor: pointer;
  }
  .bar {
    width: 4px;
    height: 32px;
    flex: none;
    border-radius: 4px;
  }
  .time {
    width: 64px;
    color: var(--muted);
    font-size: 13px;
  }
  .what {
    flex: 1;
    display: grid;
    min-width: 0;
  }
  .what small {
    color: var(--muted);
  }
  .form {
    display: grid;
    gap: 10px;
  }
  .input.big {
    font-size: 18px;
  }
  .row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  .row label {
    display: grid;
    gap: 4px;
    font-size: 13px;
    color: var(--muted);
  }
  .check {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  .grow {
    flex: 1;
  }
  @media (max-width: 520px) {
    .row {
      grid-template-columns: 1fr;
    }
  }
</style>
