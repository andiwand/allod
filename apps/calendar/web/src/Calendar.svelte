<script lang="ts">
// Calendar: a month, a week or a day (on a phone, what comes next), every calendar in its colour,
// a dialog to make or change an event (all day or with times, where, notes, repeating), and the
// tasks of every calendar. The files are the ones phones and Thunderbird sync over CalDAV. See
// spec/calendar.md.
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

interface Cal {
  id: string;
  name: string;
  color?: string;
  count: number;
  /** Kept in step with an account (read only here). */
  source?: string;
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
type View = "month" | "week" | "day" | "tasks" | "agenda";
let width = $state(1000);
const phone = $derived(width < 700);
let chosen: View = $state(loadView());
/** On a phone: what comes next, or the tasks. */
const view: View = $derived(
  phone ? (chosen === "tasks" ? "tasks" : "agenda") : chosen === "agenda" ? "month" : chosen,
);
/** A day in what is shown. */
let cursor = $state(new Date(new Date().setHours(0, 0, 0, 0)));
const month = $derived(firstOfMonth(cursor));

function loadView(): View {
  try {
    const v = localStorage.getItem("allod.calendar.view");
    if (v === "month" || v === "week" || v === "day" || v === "tasks") return v;
  } catch {}
  return "month";
}
function choose(v: View) {
  chosen = v;
  try {
    localStorage.setItem("allod.calendar.view", v);
  } catch {}
}
/** Monday of the week of a day. */
function weekStart(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
}
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
/** The days of the week or the day shown. */
const columns = $derived(
  view === "day" ? [cursor] : Array.from({ length: 7 }, (_, i) => addDays(weekStart(cursor), i)),
);
function step(n: number) {
  if (view === "month") cursor = new Date(cursor.getFullYear(), cursor.getMonth() + n, 1);
  else cursor = addDays(cursor, view === "week" ? 7 * n : n);
}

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
/** A calendar changed here (not one kept in step with an account). */
const editable = (id: string) => writable && !calendars.find((c) => c.id === id)?.source;
const firstEditable = () =>
  (calendars.find((c) => !hidden.includes(c.id) && !c.source) ?? calendars.find((c) => !c.source))
    ?.id;
let accountsOpen = $state(false);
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
  if (view === "tasks") return loadTasks();
  let from: Date;
  let to: Date;
  if (view === "agenda") {
    from = new Date(new Date().setHours(0, 0, 0, 0));
    to = new Date(from.getFullYear(), from.getMonth() + 3, from.getDate());
  } else if (view === "month") {
    from = days[0] as Date;
    to = addDays(days[41] as Date, 1);
  } else {
    from = columns[0] as Date;
    to = addDays(columns.at(-1) as Date, 1);
  }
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
  void cursor;
  void view;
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

function newEvent(day?: Date, at?: Date) {
  if (!writable || !firstEditable()) return;
  const start =
    at ?? (day ? new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9) : new Date());
  if (!day) start.setMinutes(0, 0, 0);
  const end = new Date(start.getTime() + 3_600_000);
  draft = {
    calendar: firstEditable() as string,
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

// ---------- week and day: the hours ----------

const HOUR = 44;
interface Placed {
  e: Occurrence;
  top: number;
  height: number;
  col: number;
  cols: number;
}
/** A day's timed events, placed in the hours; ones at the same time side by side. */
function placed(d: Date): Placed[] {
  const dayStart = d.getTime();
  const dayEnd = addDays(d, 1).getTime();
  const list = on(d)
    .filter((e) => !e.allDay)
    .map((e) => {
      const s = Math.max(new Date(e.start).getTime(), dayStart);
      const en = Math.min(Math.max(new Date(e.end).getTime(), s + 15 * 60_000), dayEnd);
      return { e, s, en };
    })
    .sort((a, b) => a.s - b.s || b.en - a.en);
  const out: Placed[] = [];
  let cluster: { p: Placed; en: number }[] = [];
  let clusterEnd = 0;
  const close = () => {
    const cols = Math.max(1, ...cluster.map((c) => c.p.col + 1));
    for (const c of cluster) c.p.cols = cols;
    cluster = [];
  };
  for (const x of list) {
    if (x.s >= clusterEnd) close();
    const used = new Set(cluster.filter((c) => c.en > x.s).map((c) => c.p.col));
    let col = 0;
    while (used.has(col)) col++;
    const p: Placed = {
      e: x.e,
      top: ((x.s - dayStart) / 3_600_000) * HOUR,
      height: Math.max(((x.en - x.s) / 3_600_000) * HOUR, 18),
      col,
      cols: 1,
    };
    cluster.push({ p, en: x.en });
    out.push(p);
    clusterEnd = Math.max(clusterEnd, x.en);
  }
  close();
  return out;
}
const hours = Array.from({ length: 24 }, (_, h) =>
  new Date(2024, 0, 1, h).toLocaleTimeString(undefined, { hour: "numeric" }),
);
let now = $state(new Date());
$effect(() => {
  const t = setInterval(() => (now = new Date()), 60_000);
  return () => clearInterval(t);
});
let hoursEl: HTMLElement | undefined = $state();
// Opened at the morning (or now, later in the day).
$effect(() => {
  if (!hoursEl || (view !== "week" && view !== "day")) return;
  hoursEl.scrollTop = Math.max(0, Math.min(new Date().getHours() - 1, 7)) * HOUR;
});
function newAt(d: Date, ev: MouseEvent) {
  const y = ev.offsetY;
  const minutes = Math.floor(y / HOUR / 0.5) * 30;
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, minutes);
  newEvent(d, start);
}

// ---------- tasks ----------

interface Task {
  calendar: string;
  name: string;
  summary: string;
  description?: string;
  due?: string;
  completed: boolean;
  etag: string;
}
let tasks: Task[] = $state([]);
let newTask = $state("");
let newDue = $state("");
let showDone = $state(false);
let taskDraft: (Task & { isNew?: false }) | undefined = $state();

async function loadTasks() {
  try {
    tasks = (await get<{ tasks: Task[] }>(`/api/calendar/${library.id}/tasks`)).tasks;
    error = "";
  } catch (e) {
    error = (e as Error).message;
  }
}
const shownTasks = $derived(
  tasks.filter((t) => !hidden.includes(t.calendar) && (showDone || !t.completed)),
);
const doneCount = $derived(tasks.filter((t) => t.completed && !hidden.includes(t.calendar)).length);
async function addTask() {
  if (!newTask.trim() || !firstEditable()) return;
  try {
    await post(`/api/calendar/${library.id}/task`, {
      calendar: firstEditable() as string,
      summary: newTask.trim(),
      ...(newDue ? { due: newDue } : {}),
    });
    newTask = "";
    newDue = "";
    await loadTasks();
  } catch (e) {
    error = (e as Error).message;
  }
}
async function tick(t: Task) {
  try {
    await post(`/api/calendar/${library.id}/task`, {
      calendar: t.calendar,
      name: t.name,
      etag: t.etag,
      summary: t.summary,
      completed: !t.completed,
    });
    await loadTasks();
  } catch (e) {
    error =
      e instanceof ApiError && e.status === 409
        ? "This task was changed elsewhere meanwhile; it is shown as it is now."
        : (e as Error).message;
    await loadTasks();
  }
}
async function saveTaskDraft() {
  const t = taskDraft;
  if (!t) return;
  try {
    await post(`/api/calendar/${library.id}/task`, {
      calendar: t.calendar,
      name: t.name,
      etag: t.etag,
      summary: t.summary,
      description: t.description ?? "",
      due: t.due ?? "",
    });
    taskDraft = undefined;
    await loadTasks();
  } catch (e) {
    draftError = (e as Error).message;
  }
}
async function removeTask() {
  const t = taskDraft;
  if (!t) return;
  try {
    await del(
      `/api/calendar/${library.id}/event${qs({ calendar: t.calendar, name: t.name, etag: t.etag })}`,
    );
    taskDraft = undefined;
    await loadTasks();
  } catch (e) {
    draftError = (e as Error).message;
  }
}
const dueLabel = (due: string) => {
  const day = due.length === 10 ? new Date(`${due}T12:00`) : new Date(due);
  const key = due.length === 10 ? due : dayKey(day);
  const label =
    key === today
      ? "Today"
      : key === dayKey(addDays(new Date(), 1))
        ? "Tomorrow"
        : day.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  return due.length === 10 ? label : `${label}, ${timeOf(due)}`;
};
const overdue = (t: Task) =>
  !t.completed && !!t.due && (t.due.length === 10 ? t.due < today : new Date(t.due) < now);

const monthTitle = $derived.by(() => {
  if (view === "tasks") return "Tasks";
  if (view === "day")
    return cursor.toLocaleDateString(undefined, {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    });
  if (view === "week") {
    const a = columns[0] as Date;
    const b = columns[6] as Date;
    return `${a.toLocaleDateString(undefined, { day: "numeric", month: "short" })} – ${b.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}`;
  }
  return month.toLocaleDateString(undefined, { month: "long", year: "numeric" });
});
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
      <h1 class="title">{phone ? (view === "tasks" ? "Tasks" : "Calendar") : monthTitle}</h1>
      <p class="subtitle">
        {#if view === "tasks"}{shownTasks.filter((t) => !t.completed).length} to do{:else if phone}What comes next{:else}{visible.length} events{/if}
      </p>
    </div>
    <div class="controls">
      <div class="views" role="tablist" aria-label="Show">
        {#each (phone ? [["agenda", "Next"], ["tasks", "Tasks"]] : [["month", "Month"], ["week", "Week"], ["day", "Day"], ["tasks", "Tasks"]]) as [v, label] (v)}
          <button role="tab" aria-selected={view === v} class:on={view === v} onclick={() => choose(v as View)}>{label}</button>
        {/each}
      </div>
      {#if !phone && view !== "tasks"}
        <button class="icon-btn" aria-label="Earlier" onclick={() => step(-1)}><Icon name="left" /></button>
        <button class="btn ghost small" onclick={() => (cursor = new Date(new Date().setHours(0, 0, 0, 0)))}>Today</button>
        <button class="icon-btn" aria-label="Later" onclick={() => step(1)}><Icon name="right" /></button>
      {/if}
      {#if writable && view !== "tasks"}<button class="btn small" onclick={() => newEvent(view === "day" ? cursor : undefined)}><Icon name="plus" size={16} /> Event</button>{/if}
    </div>
  </header>

  <nav class="cals" aria-label="Calendars">
    {#each calendars as c (c.id)}
      <button class="cal" class:off={hidden.includes(c.id)} onclick={() => toggle(c.id)} title={hidden.includes(c.id) ? "Show" : "Hide"}>
        <span class="dot" style:background={colorOf(c.id)}></span>{c.name}{#if c.source}<span class="from" title="Kept in step with {c.source}: change it there">· {c.source}</span>{/if}
      </button>
    {/each}
    {#if writable}<button class="cal quiet" onclick={() => { calName = ""; making = true; }}><Icon name="plus" size={14} /> Calendar</button>{/if}
    {#if writable}<button class="cal quiet" onclick={() => (accountsOpen = true)}><Icon name="refresh" size={14} /> Accounts</button>{/if}
  </nav>

  {#if error}<p class="error-box">{error}</p>{/if}

  {#if view === "tasks"}
    {#if writable}
      <form class="add-task" onsubmit={(e) => { e.preventDefault(); addTask(); }}>
        <input class="input" bind:value={newTask} placeholder="A new task" aria-label="A new task" />
        <input class="input due" type="date" bind:value={newDue} aria-label="Due" title="Due" />
        <button class="btn" type="submit" disabled={!newTask.trim()}>Add</button>
      </form>
    {/if}
    {#if shownTasks.length === 0}
      <Empty mark="/brand/apps/calendar.svg" title={doneCount ? "All done" : "No tasks"}>
        Tasks are kept in your calendars, so phones' task apps (like Tasks.org with DAVx⁵) and Thunderbird see them too.
      </Empty>
    {/if}
    <ul class="tasks">
      {#each shownTasks as t (t.calendar + t.name)}
        <li class:done={t.completed}>
          <input type="checkbox" checked={t.completed} disabled={!editable(t.calendar)} onchange={() => tick(t)} aria-label={t.completed ? "Not done" : "Done"} style:accent-color={colorOf(t.calendar)} />
          <button class="task" onclick={() => { taskDraft = { ...t }; draftError = ""; }}>
            <span>{t.summary}</span>
            {#if t.due}<small class:late={overdue(t)}>{dueLabel(t.due)}</small>{/if}
          </button>
          <span class="dot" style:background={colorOf(t.calendar)}></span>
        </li>
      {/each}
    </ul>
    {#if doneCount}
      <button class="btn ghost small" onclick={() => (showDone = !showDone)}>{showDone ? "Hide" : "Show"} {doneCount} done</button>
    {/if}
  {:else if view === "week" || view === "day"}
    <div class="tgrid" style:--n={columns.length}>
      <div class="thead">
        <span></span>
        {#each columns as d (d.getTime())}
          <button class="colhead" class:today={dayKey(d) === today} onclick={() => { cursor = d; choose("day"); }}>
            <small>{d.toLocaleDateString(undefined, { weekday: "short" })}</small><strong>{d.getDate()}</strong>
          </button>
        {/each}
      </div>
      <div class="allday">
        <small class="muted">All day</small>
        {#each columns as d (d.getTime())}
          <div class="allcell">
            {#each on(d).filter((e) => e.allDay) as e (e.name + e.start)}
              <button class="ev all" style:--c={colorOf(e.calendar)} onclick={() => openEvent(e)} title={e.summary}>{e.summary}</button>
            {/each}
          </div>
        {/each}
      </div>
      <div class="hours" bind:this={hoursEl}>
        <div class="hourlabels">
          {#each hours as h, i (i)}<span style:top="{i * HOUR}px">{i ? h : ""}</span>{/each}
        </div>
        {#each columns as d (d.getTime())}
          <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
          <div class="daycol" style:height="{24 * HOUR}px" ondblclick={(ev) => ev.target === ev.currentTarget && newAt(d, ev)}>
            {#each placed(d) as p (p.e.name + p.e.start)}
              <button
                class="tev"
                style:--c={colorOf(p.e.calendar)}
                style:top="{p.top}px"
                style:height="{p.height}px"
                style:left="calc({(p.col / p.cols) * 100}% + 2px)"
                style:width="calc({100 / p.cols}% - 4px)"
                onclick={() => openEvent(p.e)}
                title={p.e.summary}
              >
                <strong>{p.e.summary}</strong>
                {#if p.height > 30}<small>{timeOf(p.e.start)}{#if p.e.location} · {p.e.location}{/if}</small>{/if}
              </button>
            {/each}
            {#if dayKey(d) === dayKey(now)}
              <span class="now" style:top="{((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR}px"></span>
            {/if}
          </div>
        {/each}
      </div>
    </div>
    <p class="muted hint">Double-click an hour for a new event then.</p>
  {:else if phone}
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
          <button class="num" onclick={(ev) => { ev.stopPropagation(); cursor = d; choose("day"); }} aria-label="Show this day">{d.getDate()}</button>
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
  {@const ro = !editable(d.calendar)}
  <Dialog bind:open={() => true, (v) => !v && (draft = undefined)} title={d.name ? "Event" : "New event"} width={520}>
    <form id="ev" class="form" onsubmit={(e) => { e.preventDefault(); save(); }}>
      <!-- svelte-ignore a11y_autofocus -->
      <input class="input big" bind:value={d.summary} placeholder="Title" aria-label="Title" autofocus disabled={ro} />
      <label class="check"><input type="checkbox" bind:checked={d.allDay} onchange={() => { if (d.allDay) { d.start = d.start.slice(0, 10); d.end = d.end.slice(0, 10); } else { d.start = `${d.start.slice(0, 10)}T09:00`; d.end = `${d.end.slice(0, 10)}T10:00`; } }} disabled={ro} /> All day</label>
      <div class="row">
        <label>Starts<input class="input" type={d.allDay ? "date" : "datetime-local"} bind:value={d.start} disabled={ro} /></label>
        <label>Ends<input class="input" type={d.allDay ? "date" : "datetime-local"} bind:value={d.end} disabled={ro} /></label>
      </div>
      <div class="row">
        <label>Repeats
          <select class="select" bind:value={d.repeat} disabled={ro}>
            {#each Object.entries(REPEATS) as [k, v] (k)}<option value={k}>{v}</option>{/each}
            {#if d.rrule}<option value="keep">As set elsewhere ({d.rrule})</option>{/if}
          </select>
        </label>
        <label>Calendar
          <select class="select" bind:value={d.calendar} disabled={ro || !!d.name}>
            {#each calendars.filter((c) => !c.source || c.id === d.calendar) as c (c.id)}<option value={c.id}>{c.name}</option>{/each}
          </select>
        </label>
      </div>
      <input class="input" bind:value={d.location} placeholder="Where" aria-label="Where" disabled={ro} />
      <textarea class="input" bind:value={d.description} placeholder="Notes" aria-label="Notes" rows="3" disabled={ro}></textarea>
      {#if draftError}<p class="error-box">{draftError}</p>{/if}
    </form>
    {#snippet actions()}
      {#if d.name && !ro}<button class="btn danger" onclick={remove}>Delete</button>{/if}
      <span class="grow"></span>
      <button class="btn ghost" onclick={() => (draft = undefined)}>Cancel</button>
      {#if !ro}<button class="btn" type="submit" form="ev" disabled={saving}>{saving ? "Saving…" : "Save"}</button>{/if}
    {/snippet}
  </Dialog>
{/if}

{#if taskDraft}
  {@const t = taskDraft}
  {@const ro = !editable(t.calendar)}
  <Dialog bind:open={() => true, (v) => !v && (taskDraft = undefined)} title="Task" width={480}>
    <form id="tk" class="form" onsubmit={(e) => { e.preventDefault(); saveTaskDraft(); }}>
      <input class="input big" bind:value={t.summary} placeholder="Title" aria-label="Title" data-autofocus disabled={ro} />
      <label>Due
        <input class="input" type="date" value={t.due?.slice(0, 10) ?? ""} oninput={(e) => (t.due = e.currentTarget.value || undefined)} disabled={ro} />
      </label>
      <textarea class="input" bind:value={t.description} placeholder="Notes" aria-label="Notes" rows="3" disabled={ro}></textarea>
      {#if draftError}<p class="error-box">{draftError}</p>{/if}
    </form>
    {#snippet actions()}
      {#if !ro}<button class="btn danger" onclick={removeTask}>Delete</button>{/if}
      <span class="grow"></span>
      <button class="btn ghost" onclick={() => (taskDraft = undefined)}>Cancel</button>
      {#if !ro}<button class="btn" type="submit" form="tk">Save</button>{/if}
    {/snippet}
  </Dialog>
{/if}

<DavAccounts bind:open={accountsOpen} app="calendar" library={library.id} onChanged={() => { loadCalendars(); loadEvents(); }} />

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
    border: 0;
    background: none;
    color: inherit;
    cursor: pointer;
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
  .views {
    display: inline-flex;
    border: 1px solid var(--line);
    border-radius: 999px;
    padding: 2px;
    margin-right: 6px;
  }
  .views button {
    border: 0;
    background: none;
    color: var(--muted);
    padding: 4px 12px;
    border-radius: 999px;
    font: 500 13px inherit;
    cursor: pointer;
  }
  .views button.on {
    background: var(--hover);
    color: var(--ink);
  }

  /* week and day */
  .tgrid {
    --cols: 52px repeat(var(--n), minmax(0, 1fr));
    border: 1px solid var(--line);
    border-radius: 10px;
    overflow: hidden;
  }
  .thead,
  .allday {
    display: grid;
    grid-template-columns: var(--cols);
    border-bottom: 1px solid var(--line);
  }
  .colhead {
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 6px 0;
    border: 0;
    border-left: 1px solid var(--line);
    background: none;
    color: var(--ink);
    cursor: pointer;
  }
  .colhead small {
    color: var(--muted);
    font-size: 12px;
  }
  .colhead strong {
    font-size: 18px;
    font-weight: 500;
    min-width: 32px;
    border-radius: 999px;
    text-align: center;
  }
  .colhead.today strong {
    background: var(--accent);
    color: var(--accent-ink);
  }
  .allday small {
    font-size: 11px;
    padding: 6px 4px;
    text-align: right;
  }
  .allcell {
    border-left: 1px solid var(--line);
    padding: 3px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-height: 26px;
  }
  .hours {
    display: grid;
    grid-template-columns: var(--cols);
    height: min(64vh, 640px);
    overflow-y: auto;
    position: relative;
  }
  .hourlabels {
    position: relative;
  }
  .hourlabels span {
    position: absolute;
    right: 6px;
    transform: translateY(-50%);
    font-size: 11px;
    color: var(--muted);
  }
  .daycol {
    position: relative;
    border-left: 1px solid var(--line);
    background-image: linear-gradient(to bottom, var(--line) 1px, transparent 1px);
    background-size: 100% 44px;
  }
  .tev {
    position: absolute;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    overflow: hidden;
    border: 0;
    border-left: 3px solid var(--c);
    border-radius: 5px;
    padding: 2px 5px;
    background: color-mix(in srgb, var(--c) 18%, var(--paper));
    color: var(--ink);
    font: 12px inherit;
    line-height: 1.3;
    text-align: left;
    cursor: pointer;
  }
  .tev strong {
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }
  .tev small {
    color: var(--muted);
    white-space: nowrap;
  }
  .now {
    position: absolute;
    left: 0;
    right: 0;
    height: 2px;
    background: var(--bad);
    pointer-events: none;
  }

  /* tasks */
  .add-task {
    display: flex;
    gap: 8px;
    margin-bottom: 12px;
    max-width: 640px;
  }
  .add-task .input:first-child {
    flex: 1;
  }
  .add-task .due {
    width: 150px;
  }
  @media (max-width: 700px) {
    .add-task {
      flex-wrap: wrap;
    }
    .add-task .input:first-child {
      flex-basis: 100%;
    }
    .add-task .due {
      flex: 1;
    }
  }
  .tasks {
    list-style: none;
    margin: 0 0 12px;
    padding: 0;
    max-width: 640px;
  }
  .tasks li {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 4px;
    border-bottom: 1px solid var(--line);
  }
  .tasks input[type="checkbox"] {
    width: 18px;
    height: 18px;
  }
  .task {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    border: 0;
    background: none;
    color: var(--ink);
    text-align: left;
    font: inherit;
    cursor: pointer;
    padding: 2px 0;
  }
  .task small {
    color: var(--muted);
    font-size: 12px;
  }
  .task small.late {
    color: var(--bad);
  }
  .tasks li.done .task span {
    text-decoration: line-through;
    color: var(--muted);
  }
  .tasks .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
  }
  .from {
    color: var(--muted);
    font-size: 12px;
  }
</style>
