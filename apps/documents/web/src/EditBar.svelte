<script lang="ts">
// The tools of a document being changed, under its header, in the order of OpenDocument.web's
// viewer: the highlighter (a sheet's fill), the text colour, bold, italic and underline first,
// then groups (Aa: the rest of the text; lists; insert; table; slide; a pdf's pages). Where the
// row is too narrow, the groups fold into a button each, the last first; a group's button swaps
// the row for its tools and a way back. A pdf being marked up has its marks and the signature
// instead. Each button only asks the page (see the bridge); the page answers with what the
// selection has, which the buttons then show. A button doesn't take the focus: the selection it
// acts on is in the page.
import { Icon, type IconName } from "@allod/web-ui";
import { onMount, tick, untrack } from "svelte";

type Style = Record<string, unknown>;
type Group = "text" | "list" | "insert" | "table" | "slide" | "page";

let {
  send,
  sheet = false,
  formats = false,
  formatKeys = [],
  inserts = [],
  inTable = false,
  slideLayouts = [],
  textBoxes = false,
  marking = false,
  arrange = false,
  style = {},
  tool = null,
  canUndo = false,
  canRedo = false,
  onAlert = () => {},
}: {
  send: (message: Record<string, unknown>) => void;
  /** A workbook: rows and columns, a fill instead of a highlight. */
  sheet?: boolean;
  /** It has styles (not a txt or a csv). */
  formats?: boolean;
  /** The keys the page's `format` takes: `list`, `font`, `position`… */
  formatKeys?: string[];
  /** What can go in at the caret: `picture`, `table`, `comment`. */
  inserts?: string[];
  /** The caret is in a table of a text: its rows and columns can change. */
  inTable?: boolean;
  /** A presentation's layouts for a new slide; empty where slides can't be added. */
  slideLayouts?: string[];
  textBoxes?: boolean;
  /** A pdf being marked up, instead of a document being edited. */
  marking?: boolean;
  /** The pdf's pages can be turned, moved, added and removed. */
  arrange?: boolean;
  /** What the selection has: a key per property its runs or cells agree on. */
  style?: Style;
  /** The marking tool that is armed. */
  tool?: string | null;
  canUndo?: boolean;
  canRedo?: boolean;
  /** Says what went wrong, such as a picture too large. */
  onAlert?: (text: string) => void;
} = $props();

// ---------- what there is ----------

const FONTS = [
  "Arial",
  "Calibri",
  "Cambria",
  "Courier New",
  "Georgia",
  "Liberation Sans",
  "Liberation Serif",
  "Times New Roman",
  "Verdana",
];
const SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 48, 72];
const TOGGLES: { property: string; label: string; letter: string }[] = [
  { property: "bold", label: "Bold (Ctrl+B)", letter: "B" },
  { property: "italic", label: "Italic (Ctrl+I)", letter: "I" },
  { property: "underline", label: "Underline (Ctrl+U)", letter: "U" },
];
const ALIGNS: { align: string; label: string; icon: IconName }[] = [
  { align: "left", label: "Align left", icon: "alignLeft" },
  { align: "center", label: "Centre", icon: "alignCenter" },
  { align: "right", label: "Align right", icon: "alignRight" },
  { align: "justify", label: "Justify", icon: "alignJustify" },
];
/** A sheet's rows and columns, as many as the selection spans. */
const STRUCTURE: { call: string; where?: string; label: string; icon: IconName }[] = [
  { call: "insertRows", where: "above", label: "Insert rows above", icon: "rowAbove" },
  { call: "insertRows", where: "below", label: "Insert rows below", icon: "rowBelow" },
  { call: "deleteRows", label: "Delete rows", icon: "rowDelete" },
  { call: "insertColumns", where: "left", label: "Insert columns to the left", icon: "columnLeft" },
  {
    call: "insertColumns",
    where: "right",
    label: "Insert columns to the right",
    icon: "columnRight",
  },
  { call: "deleteColumns", label: "Delete columns", icon: "columnDelete" },
];
/** A text's table, at the caret's cell. */
const TABLE: { call: string; after?: boolean; label: string; icon: IconName }[] = [
  { call: "insertTableRow", after: false, label: "Insert a row above", icon: "rowAbove" },
  { call: "insertTableRow", after: true, label: "Insert a row below", icon: "rowBelow" },
  { call: "removeTableRow", label: "Delete the row", icon: "rowDelete" },
  {
    call: "insertTableColumn",
    after: false,
    label: "Insert a column to the left",
    icon: "columnLeft",
  },
  {
    call: "insertTableColumn",
    after: true,
    label: "Insert a column to the right",
    icon: "columnRight",
  },
  { call: "removeTableColumn", label: "Delete the column", icon: "columnDelete" },
  { call: "removeTable", label: "Delete the table", icon: "tableDelete" },
];
/** What marks a list's items, as `format({listLabel})` takes it. */
const LABELS: Record<string, { label: object; name: string }[]> = {
  ordered: [
    { label: { format: "decimal" }, name: "1, 2, 3" },
    { label: { format: "decimal_zero" }, name: "01, 02, 03" },
    { label: { format: "letter_lower" }, name: "a, b, c" },
    { label: { format: "letter_upper" }, name: "A, B, C" },
    { label: { format: "roman_lower" }, name: "i, ii, iii" },
    { label: { format: "roman_upper" }, name: "I, II, III" },
  ],
  unordered: ["•", "◦", "▪", "–", "✓"].map((bullet) => ({ label: { bullet }, name: bullet })),
};
// A pdf's marks, each with the colour it starts with.
const MARKS: { tool: string; label: string; icon: IconName; color: string }[] = [
  { tool: "highlight", label: "Highlight", icon: "highlighter", color: "#ffe633" },
  { tool: "underline", label: "Underline", icon: "underline", color: "#e53935" },
  { tool: "strikeOut", label: "Strike out", icon: "strike", color: "#e53935" },
  { tool: "squiggly", label: "Squiggly underline", icon: "squiggle", color: "#e53935" },
  { tool: "ink", label: "Draw", icon: "scribble", color: "#1e88e5" },
];
/** A pdf's pages, each change one undo step, on the page in view. */
const PAGES: { edit: string; step?: number; label: string; icon: IconName }[] = [
  { edit: "rotatePage", label: "Turn the page", icon: "pageRotate" },
  { edit: "movePage", step: -1, label: "Move the page up", icon: "up" },
  { edit: "movePage", step: 1, label: "Move the page down", icon: "down" },
  { edit: "insertPage", label: "A blank page after it", icon: "pageAdd" },
  { edit: "removePage", label: "Delete the page", icon: "pageDelete" },
];

/** The apps' forty colours: eight hues from very light to very dark, a hue to a column. */
const HUES: [string, string[]][] = [
  ["Grey", ["#ffffff", "#bdbdbd", "#757575", "#424242", "#000000"]],
  ["Red", ["#ffcdd2", "#ef9a9a", "#e53935", "#c62828", "#7f0000"]],
  ["Orange", ["#ffe0b2", "#ffb74d", "#fb8c00", "#ef6c00", "#8a3800"]],
  ["Yellow", ["#fff59d", "#ffee58", "#ffeb3b", "#c0a600", "#756500"]],
  ["Green", ["#c5e1a5", "#a5d6a7", "#43a047", "#2e7d32", "#145218"]],
  ["Blue", ["#b3e5fc", "#90caf9", "#1e88e5", "#1565c0", "#0d3773"]],
  ["Purple", ["#e1bee7", "#ce93d8", "#8e24aa", "#6a1b9a", "#38006b"]],
  ["Pink", ["#f8bbd0", "#f48fb1", "#d81b60", "#ad1457", "#560027"]],
];
const SHADES = ["Very light", "Light", "", "Dark", "Very dark"];
const PALETTE = SHADES.flatMap((shade, s) =>
  HUES.map(([hue, hexes]) => ({
    hex: hexes[s],
    name:
      hexes[s] === "#ffffff"
        ? "White"
        : hexes[s] === "#000000"
          ? "Black"
          : shade
            ? `${shade} ${hue.toLowerCase()}`
            : hue,
  })),
);

/** A picture the page takes: PNG, JPEG or GIF of at most 10 MiB; anything else goes in as PNG. */
const PICTURE_TYPES = ["image/png", "image/jpeg", "image/gif"];
const PICTURE_BYTES = 10 * 1024 * 1024;
/** The longest side a new picture gets, in centimetres. */
const PICTURE_SIDE = 12;

/** A signature is thinner than a drawing, in a ballpoint's blue, so it looks signed. */
const SIGNATURE = { color: "#0d3773", width: 1.5 };
const SIGNATURE_KEY = "allod-signature";
const AUTHOR_KEY = "allod-comment-author";

// ---------- asking the page ----------

// Plain data: a state proxy (the signature's strokes) can't be posted.
const call = (name: string, ...args: unknown[]) =>
  send({ type: "call", call: name, args: $state.snapshot(args) });
const format = (s: Style) => send({ type: "format", style: s });
const toggle = (property: string) => send({ type: "toggle", property });
const takes = (key: string) => formatKeys.includes(key);
// A button press keeps the focus (and the selection) in the page; a picker or a list still opens.
const keep = (e: Event) => {
  if ((e.target as Element).closest("button")) e.preventDefault();
};

// ---------- colours ----------

let color = $state("#e53935");
let highlight = $state("#fff59d");
let fill = $state("#c5e1a5");
// The bars show the selection's colours, where it has one.
const hex = (v: unknown) => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);
$effect(() => {
  if (hex(style.color)) color = style.color as string;
  if (hex(style.highlight)) highlight = style.highlight as string;
  if (hex(style.fill)) fill = style.fill as string;
});

/** The palette open, under the arrow of a colour, at a place in the window. */
let palette: { of: "color" | "highlight" | "fill"; top: number; left: number } | null =
  $state(null);
let paletteBox: HTMLDivElement | undefined = $state();
function openPalette(of: "color" | "highlight" | "fill", e: MouseEvent) {
  if (palette?.of === of) {
    palette = null;
    return;
  }
  const at = (e.currentTarget as HTMLElement).getBoundingClientRect();
  palette = {
    of,
    top: at.bottom + 4,
    left: Math.max(8, Math.min(at.left - 120, innerWidth - 300)),
  };
}
function pick(value: string | null) {
  if (!palette) return;
  const of = palette.of;
  palette = null;
  if (value !== null) {
    if (of === "color") color = value;
    else if (of === "highlight") highlight = value;
    else fill = value;
  }
  format({ [of]: value });
}

// ---------- the rest ----------

let layout = $state("");
// A new slide starts from "Title and Content", where there is one.
$effect(() => {
  if (slideLayouts.length && (layout === "" || !(Number(layout) < slideLayouts.length)))
    layout = String(Math.max(0, slideLayouts.indexOf("Title and Content")));
});

const size = $derived(
  typeof style.size === "string" && SIZES.some((s) => `${s}pt` === style.size) ? style.size : "",
);
const sizeNow = $derived(
  typeof style.size === "string" ? Number.parseFloat(style.size) : Number.NaN,
);
const smaller = $derived(SIZES.findLast((s) => s < sizeNow));
const larger = $derived(SIZES.find((s) => s > sizeNow));
const font = $derived(typeof style.font === "string" ? style.font : "");
const list = $derived(typeof style.list === "string" ? style.list : null);
const level = $derived(typeof style.level === "number" ? style.level : null);
const label = $derived(style.listLabel ? JSON.stringify(style.listLabel) : "");

const markColors: Record<string, string> = $state(
  Object.fromEntries(MARKS.map((m) => [m.tool, m.color])),
);
/** #rrggbb as the 0..1 red, green and blue a mark takes. */
function rgb(value: string): number[] {
  const n = Number.parseInt(value.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function mark(name: string | null, recolor = false) {
  send({
    type: "tool",
    tool: name,
    color: name ? rgb(markColors[name] ?? "#000000") : null,
    width: 2,
    recolor,
  });
}

// ---------- a picture ----------

let pictureInput: HTMLInputElement | undefined = $state();

/** A picture as `insertImage` takes it: base64, and its size at 96 dpi unless that is too large. */
async function pictureOf(file: File) {
  const bitmap = await createImageBitmap(file);
  const { width, height } = bitmap;
  let blob: Blob = file;
  if (!PICTURE_TYPES.includes(file.type)) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("no picture"))), "image/png"),
    );
  }
  bitmap.close();
  if (blob.size > PICTURE_BYTES) throw new RangeError("too large");
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  const cm = (pixels: number) => (pixels / 96) * 2.54;
  const fit = Math.min(1, PICTURE_SIDE / cm(Math.max(width, height)));
  const length = (pixels: number) => `${Math.max(0.01, cm(pixels) * fit).toFixed(2)}cm`;
  return {
    data: url.slice(url.indexOf(",") + 1),
    type: blob.type,
    width: length(width),
    height: length(height),
  };
}

async function insertPicture() {
  const file = pictureInput?.files?.[0];
  if (pictureInput) pictureInput.value = "";
  if (!file) return;
  try {
    call("editing.insertImage", await pictureOf(file));
  } catch (e) {
    onAlert(
      e instanceof RangeError
        ? `“${file.name}” is too large: a picture can be 10 MB at most.`
        : `“${file.name}” isn't a picture this browser can read.`,
    );
  }
}

// ---------- a comment ----------

let commenting = $state(false);
let comment = $state("");
let author = $state("");
let commentBox: HTMLInputElement | undefined = $state();
function openComment() {
  commenting = !commenting;
  if (!commenting) return;
  try {
    author ||= localStorage.getItem(AUTHOR_KEY) ?? "";
  } catch {}
  comment = "";
  tick().then(() => commentBox?.focus());
}
function addComment(e: SubmitEvent) {
  e.preventDefault();
  // A comment holds no tab.
  const text = comment.trim().replace(/\t/g, " ");
  if (!text) return;
  try {
    localStorage.setItem(AUTHOR_KEY, author.trim());
  } catch {}
  call("editing.insertComment", { text, author: author.trim() });
  commenting = false;
}

// ---------- the signature ----------

/** Strokes drawn once on the pad, as `setStamp` takes them; kept in this browser if asked. */
let signature: number[][] | null = $state(keptSignature());
let drawn: number[][] = $state([]);
let keepSignature = $state(false);
let signDialog: HTMLDialogElement | undefined = $state();
let pad: HTMLCanvasElement | undefined = $state();
let signing = false;

function keptSignature(): number[][] | null {
  try {
    const kept = JSON.parse(localStorage.getItem(SIGNATURE_KEY) ?? "null");
    const valid =
      Array.isArray(kept) &&
      kept.length > 0 &&
      kept.every(
        (s) => Array.isArray(s) && s.length >= 2 && s.length % 2 === 0 && s.every(Number.isFinite),
      );
    return valid ? kept : null;
  } catch {
    return null;
  }
}

function paintPad() {
  if (!pad) return;
  const ratio = devicePixelRatio || 1;
  pad.width = pad.clientWidth * ratio;
  pad.height = pad.clientHeight * ratio;
  const pen = pad.getContext("2d");
  if (!pen) return;
  pen.scale(ratio, ratio);
  pen.strokeStyle = SIGNATURE.color;
  pen.lineWidth = 2.5;
  pen.lineCap = pen.lineJoin = "round";
  for (const stroke of drawn) {
    pen.beginPath();
    pen.moveTo(stroke[0], stroke[1]);
    for (let i = 2; i < stroke.length; i += 2) pen.lineTo(stroke[i], stroke[i + 1]);
    // A dot has no line to draw.
    if (stroke.length === 2) pen.lineTo(stroke[0], stroke[1] + 0.01);
    pen.stroke();
  }
}

function openSignature() {
  drawn = signature ? signature.map((s) => [...s]) : [];
  keepSignature = keptSignature() !== null;
  signDialog?.showModal();
  paintPad();
}

function doneSignature() {
  signature = drawn;
  try {
    if (keepSignature) localStorage.setItem(SIGNATURE_KEY, JSON.stringify(signature));
    else localStorage.removeItem(SIGNATURE_KEY);
  } catch {}
  signDialog?.close();
  stamp(true);
}

/** The signature goes where the next tap is, never on a selection; a second press puts it down. */
function stamp(fresh = false) {
  if (!signature) return openSignature();
  if (tool === "stamp" && !fresh) return call("annotation.setTool", null);
  call("annotation.setStamp", { strokes: signature });
  call("annotation.setColor", rgb(SIGNATURE.color));
  call("annotation.setWidth", SIGNATURE.width);
  call("annotation.setTool", "stamp");
}

// ---------- folding ----------

/** What folds first where the row is too narrow. */
const FOLDS: Group[] = ["page", "table", "insert", "list", "slide", "text"];
const GROUPS: Record<Group, { label: string; icon?: IconName; letters?: string }> = {
  text: { label: "Text", letters: "Aa" },
  list: { label: "Lists", icon: "listBullet" },
  insert: { label: "Insert", icon: "plus" },
  table: { label: "Table", icon: "table" },
  slide: { label: "Slide", icon: "slide" },
  page: { label: "Pages", icon: "page" },
};
const shown = $derived(
  (
    [
      ["text", formats && !marking],
      ["list", !marking && !sheet && takes("list")],
      ["insert", !marking && inserts.length > 0],
      ["table", !marking && (sheet || inserts.includes("table"))],
      ["slide", !marking && (slideLayouts.length > 0 || textBoxes)],
      ["page", marking && arrange],
    ] as [Group, boolean][]
  )
    .filter(([, on]) => on)
    .map(([g]) => g),
);
let folded: Group[] = $state([]);
let opened: Group | null = $state(null);
let bar: HTMLDivElement | undefined = $state();

/** Every group open, then closed one at a time until the row fits. */
async function fit() {
  if (!bar) return;
  const was = opened;
  folded = [];
  opened = null;
  await tick();
  if (!bar) return;
  const widths = new Map<string, number>();
  for (const el of bar.querySelectorAll<HTMLElement>("[data-group]"))
    widths.set(el.dataset.group ?? "", el.offsetWidth);
  let over = bar.scrollWidth - bar.clientWidth;
  const fold: Group[] = [];
  for (const g of FOLDS) {
    if (over <= 1) break;
    if (!widths.has(g)) continue;
    fold.push(g);
    // Its button stays.
    over -= (widths.get(g) ?? 0) - 40;
  }
  folded = fold;
  if (was && fold.includes(was)) opened = was;
}
$effect(() => {
  // Again whenever what the row holds changes.
  void [shown.join(), sheet, formatKeys.join(), inserts.join(), slideLayouts.length, textBoxes];
  untrack(() => fit());
});
onMount(() => {
  const watch = new ResizeObserver(() => fit());
  if (bar) watch.observe(bar);
  const close = (e: PointerEvent) => {
    if (palette && !paletteBox?.contains(e.target as Node)) palette = null;
  };
  // A press in the document takes the focus into its frame.
  const away = () => (palette = null);
  addEventListener("pointerdown", close, true);
  addEventListener("blur", away);
  return () => {
    removeEventListener("blur", away);
    watch.disconnect();
    removeEventListener("pointerdown", close, true);
  };
});
const open = (g: Group) => !folded.includes(g) && (opened === null || opened === g);
</script>

{#snippet colour(of: "color" | "highlight" | "fill", value: string, label: string, icon: IconName | null)}
  <span class="split">
    <button type="button" class="tool" aria-pressed={of !== "color" && typeof style[of] === "string"} title={label} aria-label={label} onclick={() => format({ [of]: of !== "color" && typeof style[of] === "string" ? null : value })}>
      {#if icon}<Icon name={icon} size={17} />{:else}<span class="letter">A</span>{/if}<i style:background={value}></i>
    </button>
    <button type="button" class="more" title="{label}: colours" aria-label="{label}: colours" aria-expanded={palette?.of === of} onclick={(e) => openPalette(of, e)}><Icon name="down" size={12} /></button>
  </span>
{/snippet}

{#snippet groupTools(g: Group)}
  {#if g === "text"}
    <button type="button" class="tool letter strikethrough" aria-pressed={style.strikethrough === true} title="Strikethrough" aria-label="Strikethrough" onclick={() => toggle("strikethrough")}>S</button>
    {#if takes("position")}
      <button type="button" class="tool letter small" aria-pressed={style.position === "super"} title="Superscript" aria-label="Superscript" onclick={() => toggle("superscript")}>x²</button>
      <button type="button" class="tool letter small" aria-pressed={style.position === "sub"} title="Subscript" aria-label="Subscript" onclick={() => toggle("subscript")}>x₂</button>
    {/if}
    {#if takes("font")}
      <select class="font" title="Font" aria-label="Font" value={font} onchange={(e) => e.currentTarget.value && format({ font: e.currentTarget.value })}>
        <option value="">Font</option>
        {#if font && !FONTS.includes(font)}<option value={font}>{font}</option>{/if}
        {#each FONTS as f (f)}<option value={f}>{f}</option>{/each}
      </select>
    {/if}
    <span class="stepper">
      <button type="button" class="tool" disabled={smaller === undefined} title="Smaller" aria-label="Smaller text" onclick={() => smaller && format({ size: `${smaller}pt` })}><Icon name="minus" size={15} /></button>
      <select class="size" title="Font size" aria-label="Font size" value={size} onchange={(e) => e.currentTarget.value && format({ size: e.currentTarget.value })}>
        <option value="">{Number.isNaN(sizeNow) ? "Size" : Math.round(sizeNow * 10) / 10}</option>
        {#each SIZES as s (s)}<option value="{s}pt">{s}</option>{/each}
      </select>
      <button type="button" class="tool" disabled={larger === undefined} title="Larger" aria-label="Larger text" onclick={() => larger && format({ size: `${larger}pt` })}><Icon name="plus" size={15} /></button>
    </span>
    {#each ALIGNS.filter((a) => !sheet || a.align !== "justify") as a (a.align)}
      <!-- In a sheet, pressing it again aligns cells by their values again. -->
      <button type="button" class="tool" aria-pressed={style.align === a.align} title={a.label} aria-label={a.label} onclick={() => format({ align: sheet && style.align === a.align ? null : a.align })}><Icon name={a.icon} size={17} /></button>
    {/each}
  {:else if g === "list"}
    <button type="button" class="tool" aria-pressed={list === "unordered"} title="Bulleted list" aria-label="Bulleted list" onclick={() => toggle("unorderedList")}><Icon name="listBullet" size={17} /></button>
    <button type="button" class="tool" aria-pressed={list === "ordered"} title="Numbered list" aria-label="Numbered list" onclick={() => toggle("orderedList")}><Icon name="listNumber" size={17} /></button>
    <button type="button" class="tool" disabled={level === null || level < 1} title="Less indent (Shift+Tab)" aria-label="Less indent" onclick={() => level !== null && format({ level: level - 1 })}><Icon name="outdent" size={17} /></button>
    <button type="button" class="tool" disabled={level === null} title="More indent (Tab)" aria-label="More indent" onclick={() => level !== null && format({ level: level + 1 })}><Icon name="indent" size={17} /></button>
    {#if takes("listLabel")}
      <select class="label" title="How the items are marked" aria-label="How the items are marked" disabled={list === null} value={label} onchange={(e) => e.currentTarget.value && format({ listLabel: JSON.parse(e.currentTarget.value) })}>
        <option value="">–</option>
        {#each LABELS[list ?? ""] ?? [] as l (l.name)}<option value={JSON.stringify(l.label)}>{l.name}</option>{/each}
      </select>
    {/if}
    {#if takes("listStart")}
      <!-- A second press lets the item count on from the list before it. A slide's list counts through. -->
      <button type="button" class="tool" disabled={!("listStart" in style) || slideLayouts.length > 0} aria-pressed={typeof style.listStart === "number"} title="Start the numbering again" aria-label="Start the numbering again" onclick={() => format({ listStart: typeof style.listStart === "number" ? null : 1 })}><Icon name="listRestart" size={17} /></button>
    {/if}
  {:else if g === "insert"}
    {#if inserts.includes("picture")}
      <button type="button" class="tool" title="Insert a picture" aria-label="Insert a picture" onclick={() => pictureInput?.click()}><Icon name="image" size={17} /></button>
    {/if}
    {#if inserts.includes("table")}
      <button type="button" class="tool" title="Insert a table" aria-label="Insert a table" onclick={() => call("editing.insertTable", { rows: 3, columns: 3 })}><Icon name="tableAdd" size={17} /></button>
    {/if}
    {#if inserts.includes("comment")}
      <button type="button" class="tool" aria-pressed={commenting} title="Comment here" aria-label="Comment here" onclick={openComment}><Icon name="comment" size={17} /></button>
    {/if}
  {:else if g === "table"}
    {#if sheet}
      {#each STRUCTURE as s (s.label)}
        <button type="button" class="tool" title={s.label} aria-label={s.label} onclick={() => send({ type: "structure", call: s.call, where: s.where })}><Icon name={s.icon} size={17} /></button>
      {/each}
    {:else}
      <!-- The caret's cell: the buttons wait for a caret in a table. -->
      {#each TABLE as t (t.label)}
        <button type="button" class="tool" disabled={!inTable} title={t.label} aria-label={t.label} onclick={() => call(`editing.${t.call}`, ...(t.after === undefined ? [] : [{ after: t.after }]))}><Icon name={t.icon} size={17} /></button>
      {/each}
    {/if}
  {:else if g === "slide"}
    {#if slideLayouts.length}
      <button type="button" class="tool wide" title="New slide after this one" aria-label="New slide after this one" onclick={() => send({ type: "slide", call: "insertSlide", layout: Number(layout) || 0 })}><Icon name="slide" size={17} /><Icon name="plus" size={12} /></button>
      <select class="layout" title="Layout of a new slide" aria-label="Layout of a new slide" bind:value={layout}>
        {#each slideLayouts as name, i (i)}<option value={String(i)}>{name}</option>{/each}
      </select>
    {/if}
    {#if textBoxes}
      <button type="button" class="tool" title="New text box" aria-label="New text box" onclick={() => send({ type: "slide", call: "insertTextBox" })}><Icon name="textBox" size={17} /></button>
    {/if}
    {#if slideLayouts.length}
      <button type="button" class="tool" title="Move this slide up" aria-label="Move this slide up" onclick={() => send({ type: "slide", call: "moveSlide", step: -1 })}><Icon name="up" size={17} /></button>
      <button type="button" class="tool" title="Move this slide down" aria-label="Move this slide down" onclick={() => send({ type: "slide", call: "moveSlide", step: 1 })}><Icon name="down" size={17} /></button>
      <button type="button" class="tool" title="Delete this slide" aria-label="Delete this slide" onclick={() => send({ type: "slide", call: "removeSlide" })}><Icon name="trash" size={17} /></button>
    {/if}
  {:else if g === "page"}
    {#each PAGES as p (p.label)}
      <button type="button" class="tool" title={p.label} aria-label={p.label} onclick={() => send({ type: "pdf-page", edit: p.edit, step: p.step ?? 0 })}><Icon name={p.icon} size={17} /></button>
    {/each}
  {/if}
{/snippet}

<div class="doc-tools" class:opened={opened !== null} bind:this={bar} role="toolbar" aria-label={marking ? "Marks" : "Editing"} tabindex="-1" onmousedown={keep}>
  {#if opened}
    <button type="button" class="tool" title="Back to all tools" aria-label="Back to all tools" onclick={() => (opened = null)}><Icon name="left" size={17} /></button>
    <div class="group" role="group" aria-label={GROUPS[opened].label}>{@render groupTools(opened)}</div>
  {:else}
    {#if marking}
      <div class="group">
        {#each MARKS as m (m.tool)}
          <span class="split">
            <button type="button" class="tool" aria-pressed={tool === m.tool} title={m.label} aria-label={m.label} onclick={() => mark(m.tool)}>
              <Icon name={m.icon} size={17} /><i style:background={markColors[m.tool]}></i>
            </button>
            <input type="color" title="{m.label} colour" aria-label="{m.label} colour" bind:value={markColors[m.tool]} onchange={() => mark(m.tool, true)} />
          </span>
        {/each}
        <!-- The signature: a tap on the page places it; the arrow draws a new one. -->
        <span class="split">
          <button type="button" class="tool" aria-pressed={tool === "stamp"} title="Sign: place your signature" aria-label="Sign: place your signature" onclick={() => stamp()}><Icon name="signature" size={17} /></button>
          <button type="button" class="more" title="Draw a new signature" aria-label="Draw a new signature" aria-haspopup="dialog" onclick={openSignature}><Icon name="down" size={12} /></button>
        </span>
      </div>
    {:else if formats}
      <div class="group">
        {#if sheet}
          {@render colour("fill", fill, "Cell fill", "fill")}
        {:else}
          {@render colour("highlight", highlight, "Highlight", "highlighter")}
        {/if}
        {@render colour("color", color, "Text colour", null)}
        {#each TOGGLES as t (t.property)}
          <button type="button" class="tool letter {t.property}" aria-pressed={style[t.property] === true} title={t.label} aria-label={t.label} onclick={() => toggle(t.property)}>{t.letter}</button>
        {/each}
      </div>
    {/if}
    {#each shown as g (g)}
      {#if folded.includes(g)}
        <button type="button" class="tool folded" title={GROUPS[g].label} aria-label={GROUPS[g].label} onclick={() => (opened = g)}>
          {#if GROUPS[g].icon}<Icon name={GROUPS[g].icon} size={17} />{:else}<span class="letter">{GROUPS[g].letters}</span>{/if}
        </button>
      {:else if open(g)}
        <div class="group" data-group={g} role="group" aria-label={GROUPS[g].label}>{@render groupTools(g)}</div>
      {/if}
    {/each}
    <div class="group end">
      <button type="button" class="tool" disabled={!canUndo} title="Undo (Ctrl+Z)" aria-label="Undo" onclick={() => send({ type: "undo" })}><Icon name="undo" size={17} /></button>
      <button type="button" class="tool" disabled={!canRedo} title="Redo (Ctrl+Y)" aria-label="Redo" onclick={() => send({ type: "redo" })}><Icon name="redo" size={17} /></button>
    </div>
  {/if}
  <input bind:this={pictureInput} class="hidden" type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/avif,image/bmp" tabindex="-1" aria-hidden="true" onchange={insertPicture} />
</div>

{#if commenting}
  <form class="comment" onsubmit={addComment}>
    <input bind:this={commentBox} bind:value={comment} required placeholder="Comment" aria-label="Comment" autocomplete="off" onkeydown={(e) => e.key === "Escape" && (commenting = false)} />
    <input class="who" bind:value={author} placeholder="Your name" aria-label="Your name" autocomplete="name" />
    <button type="submit" class="btn small">Add</button>
    <button type="button" class="tool" title="Close (Esc)" aria-label="Close the comment" onclick={() => (commenting = false)}><Icon name="close" size={16} /></button>
  </form>
{/if}

{#if palette}
  <div class="palette" bind:this={paletteBox} role="dialog" tabindex="-1" aria-label="Colours" style:top="{palette.top}px" style:left="{palette.left}px" onmousedown={keep}>
    <button type="button" class="none" onclick={() => pick(null)}>{palette.of === "color" ? "Automatic" : "None"}</button>
    <div class="swatches">
      {#each PALETTE as c (c.hex)}
        <button type="button" class="swatch" style:background={c.hex} title={c.name} aria-label={c.name} onclick={() => pick(c.hex)}></button>
      {/each}
    </div>
    <label class="custom">
      Another colour…
      <input type="color" value={palette.of === "color" ? color : palette.of === "highlight" ? highlight : fill} onchange={(e) => pick(e.currentTarget.value)} />
    </label>
  </div>
{/if}

<!-- The signature pad: white in both themes, as the page it goes on is. -->
<dialog class="sign" bind:this={signDialog} aria-label="Draw your signature">
  <strong>Draw your signature</strong>
  <canvas
    bind:this={pad}
    onpointerdown={(e) => {
      if (!e.isPrimary || e.button !== 0) return;
      signing = true;
      pad?.setPointerCapture(e.pointerId);
      drawn.push([e.offsetX, e.offsetY]);
      paintPad();
    }}
    onpointermove={(e) => {
      if (!signing || !e.isPrimary) return;
      drawn.at(-1)?.push(e.offsetX, e.offsetY);
      paintPad();
    }}
    onpointerup={() => (signing = false)}
    onpointercancel={() => (signing = false)}
  ></canvas>
  <label class="keep"><input type="checkbox" bind:checked={keepSignature} /> Keep it in this browser</label>
  <small>Ink on the page, not a digital signature: it shows who signed, but doesn't prove it.</small>
  <div class="sign-actions">
    <button type="button" class="btn ghost small" onclick={() => { drawn = []; paintPad(); }}>Clear</button>
    <span></span>
    <button type="button" class="btn ghost small" onclick={() => signDialog?.close()}>Cancel</button>
    <button type="button" class="btn small" disabled={drawn.length === 0} onclick={doneSignature}>Done</button>
  </div>
</dialog>

<style>
  .doc-tools {
    flex: none;
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 4px;
    padding: 6px 12px;
    overflow: hidden;
    border-bottom: 1px solid var(--line);
    background: var(--surface);
    outline: none;
  }
  /* One group opened out: it may be wider than a phone. */
  .doc-tools.opened {
    overflow-x: auto;
  }
  .group {
    flex: none;
    display: flex;
    align-items: center;
    gap: 2px;
  }
  /* Groups apart by a hairline, as one row of tools. */
  .group + .group,
  .folded + .group,
  .group + .folded {
    margin-left: 4px;
    padding-left: 6px;
    border-left: 1px solid var(--line);
  }
  .end {
    margin-left: auto !important;
  }
  .tool {
    position: relative;
    flex: none;
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    min-width: 32px;
    height: 32px;
    padding: 0 6px;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--ink-2);
    cursor: pointer;
    transition:
      background 0.15s,
      color 0.15s;
  }
  .tool:hover:not(:disabled),
  .more:hover {
    background: var(--hover);
    color: var(--ink);
  }
  .tool[aria-pressed="true"] {
    background: var(--accent);
    color: var(--accent-ink);
  }
  .tool:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .tool.wide {
    flex-direction: row;
    border-radius: 999px;
  }
  .letter {
    font: 600 15px/1 var(--body);
  }
  .letter.small {
    font-size: 13px;
  }
  .italic {
    font-family: var(--display);
    font-style: italic;
  }
  .underline {
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .strikethrough {
    text-decoration: line-through;
  }
  i {
    display: block;
    width: 16px;
    height: 3px;
    margin-top: 2px;
    border-radius: 2px;
    box-shadow: inset 0 0 0 1px var(--line);
  }
  .split,
  .stepper {
    display: inline-flex;
    align-items: center;
  }
  .more {
    display: grid;
    place-items: center;
    width: 16px;
    height: 32px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
  }
  .more[aria-expanded="true"] {
    background: var(--hover);
  }
  /* A mark's colour: a native picker, shown as a narrow chevron beside its tool. */
  .split input {
    width: 14px;
    height: 32px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent
      url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' fill='none' stroke='%238a8074' stroke-width='1.6' stroke-linecap='round'%3E%3Cpath d='m1 1 4 4 4-4'/%3E%3C/svg%3E")
      center no-repeat;
    cursor: pointer;
    appearance: none;
  }
  .split input:hover {
    background-color: var(--hover);
  }
  .split input::-webkit-color-swatch-wrapper,
  .split input::-webkit-color-swatch {
    opacity: 0;
  }
  .split input::-moz-color-swatch {
    opacity: 0;
  }
  .hidden {
    display: none;
  }
  select {
    flex: none;
    height: 30px;
    margin: 0 2px;
    padding: 0 26px 0 10px;
    border-radius: 999px;
    border: 1px solid var(--line-strong);
    background: var(--raised)
      url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' fill='none' stroke='%238a8074' stroke-width='1.6' stroke-linecap='round'%3E%3Cpath d='m1 1 4 4 4-4'/%3E%3C/svg%3E")
      right 10px center no-repeat;
    color: var(--ink);
    font: 500 13px var(--body);
    appearance: none;
    cursor: pointer;
  }
  select:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .font,
  .layout {
    max-width: 150px;
    text-overflow: ellipsis;
  }
  .size {
    width: 64px;
  }
  .label {
    width: 92px;
  }
  .comment {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    border-bottom: 1px solid var(--line);
    background: var(--raised);
  }
  .comment input {
    flex: 1;
    min-width: 160px;
    height: 30px;
    padding: 0 12px;
    border-radius: 999px;
    border: 1px solid var(--line-strong);
    background: var(--surface);
    color: var(--ink);
    font: inherit;
    outline: none;
  }
  .comment input:focus {
    border-color: var(--accent);
  }
  .comment .who {
    flex: 0 1 140px;
    min-width: 100px;
  }
  .palette {
    position: fixed;
    z-index: 120;
    display: grid;
    gap: 8px;
    width: 284px;
    padding: 10px;
    border-radius: 14px;
    border: 1px solid var(--line);
    background: var(--raised);
    box-shadow: var(--shadow-lg, 0 12px 32px rgb(0 0 0 / 0.18));
  }
  .swatches {
    display: grid;
    grid-template-columns: repeat(8, 1fr);
    gap: 4px;
  }
  .swatch {
    aspect-ratio: 1;
    border-radius: 50%;
    border: 1px solid rgb(0 0 0 / 0.12);
    cursor: pointer;
  }
  .swatch:hover {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  .none,
  .custom {
    height: 30px;
    padding: 0 10px;
    border-radius: 8px;
    border: 0;
    background: transparent;
    color: var(--ink-2);
    font: 500 13px var(--body);
    text-align: left;
    cursor: pointer;
  }
  .none:hover,
  .custom:hover {
    background: var(--hover);
  }
  .custom {
    position: relative;
    display: flex;
    align-items: center;
  }
  .custom input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    cursor: pointer;
  }
  .sign {
    width: min(32rem, calc(100vw - 2rem));
    padding: 16px;
    border-radius: 16px;
    border: 1px solid var(--line);
    background: var(--surface);
    color: var(--ink);
  }
  .sign::backdrop {
    background: rgb(0 0 0 / 0.4);
  }
  .sign canvas {
    display: block;
    width: 100%;
    height: 176px;
    margin-top: 12px;
    border-radius: 12px;
    border: 1px solid var(--line-strong);
    background: #fff;
    touch-action: none;
    cursor: crosshair;
  }
  .keep {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 12px;
    font-size: 13px;
    color: var(--ink-2);
  }
  .sign small {
    display: block;
    margin-top: 6px;
    color: var(--muted);
    font-size: 12px;
  }
  .sign-actions {
    display: flex;
    gap: 8px;
    margin-top: 16px;
  }
  .sign-actions span {
    flex: 1;
  }
</style>
