<script lang="ts">
// The tools of a document being changed, under its header: styles, rows and columns of a sheet,
// slides of a presentation, marks on a pdf, undo and redo. Each button only asks the page (see
// the bridge); the page answers with what the selection has, which the buttons then show.
// A button doesn't take the focus: the selection it acts on is in the page.
import { Icon, type IconName } from "@allod/web-ui";

type Style = Record<string, unknown>;

let {
  send,
  sheet = false,
  formats = false,
  slideLayouts = [],
  textBoxes = false,
  marking = false,
  style = {},
  tool = null,
  canUndo = false,
  canRedo = false,
}: {
  send: (message: Record<string, unknown>) => void;
  /** A workbook: rows and columns, a fill instead of a highlight. */
  sheet?: boolean;
  /** It has styles (not a txt or a csv). */
  formats?: boolean;
  /** A presentation's layouts for a new slide; empty where slides can't be added. */
  slideLayouts?: string[];
  textBoxes?: boolean;
  /** A pdf being marked up, instead of a document being edited. */
  marking?: boolean;
  /** What the selection has: a key per property its runs or cells agree on. */
  style?: Style;
  /** The marking tool that is armed. */
  tool?: string | null;
  canUndo?: boolean;
  canRedo?: boolean;
} = $props();

const SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 48];
const TOGGLES: { property: string; label: string; letter: string }[] = [
  { property: "bold", label: "Bold (Ctrl+B)", letter: "B" },
  { property: "italic", label: "Italic (Ctrl+I)", letter: "I" },
  { property: "underline", label: "Underline (Ctrl+U)", letter: "U" },
  { property: "strikethrough", label: "Strikethrough", letter: "S" },
];
const ALIGNS: { align: string; label: string; icon: IconName }[] = [
  { align: "left", label: "Align left", icon: "alignLeft" },
  { align: "center", label: "Centre", icon: "alignCenter" },
  { align: "right", label: "Align right", icon: "alignRight" },
  { align: "justify", label: "Justify", icon: "alignJustify" },
];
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
// A pdf's marks, each with the colour it starts with.
const MARKS: { tool: string; label: string; icon: IconName; color: string }[] = [
  { tool: "highlight", label: "Highlight", icon: "highlighter", color: "#ffe633" },
  { tool: "underline", label: "Underline", icon: "underline", color: "#e53935" },
  { tool: "strikeOut", label: "Strike out", icon: "strike", color: "#e53935" },
  { tool: "squiggly", label: "Squiggly underline", icon: "squiggle", color: "#e53935" },
  { tool: "ink", label: "Draw", icon: "scribble", color: "#1e88e5" },
];

let color = $state("#1f1d1a");
let highlight = $state("#fff59d");
let fill = $state("#c8e6c9");
let layout = $state("");
const markColors: Record<string, string> = $state(
  Object.fromEntries(MARKS.map((m) => [m.tool, m.color])),
);

// The pickers show the selection's colours.
const hex = (v: unknown) => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);
$effect(() => {
  if (hex(style.color)) color = style.color as string;
  if (hex(style.highlight)) highlight = style.highlight as string;
  if (hex(style.fill)) fill = style.fill as string;
});
// A new slide starts from "Title and Content", where there is one.
$effect(() => {
  if (slideLayouts.length && (layout === "" || !(Number(layout) < slideLayouts.length)))
    layout = String(Math.max(0, slideLayouts.indexOf("Title and Content")));
});

const size = $derived(
  typeof style.size === "string" && SIZES.some((s) => `${s}pt` === style.size) ? style.size : "",
);
const format = (s: Style) => send({ type: "format", style: s });
// A button press keeps the focus (and the selection) in the page; a picker or a list still opens.
const keep = (e: Event) => {
  if ((e.target as Element).closest("button")) e.preventDefault();
};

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
</script>

<div class="doc-tools" role="toolbar" aria-label={marking ? "Marks" : "Editing"} tabindex="-1" onmousedown={keep}>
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
    </div>
  {:else}
    {#if formats}
      <div class="group">
        {#each TOGGLES as t (t.property)}
          <button type="button" class="tool letter {t.property}" aria-pressed={style[t.property] === true} title={t.label} aria-label={t.label} onclick={() => send({ type: "toggle", property: t.property })}>{t.letter}</button>
        {/each}
        <select class="size" title="Font size" aria-label="Font size" value={size} onchange={(e) => e.currentTarget.value && format({ size: e.currentTarget.value })}>
          <option value="">Size</option>
          {#each SIZES as s (s)}<option value="{s}pt">{s}</option>{/each}
        </select>
        <label class="swatch" title="Text colour">
          <span class="letter">A</span><i style:background={color}></i>
          <input type="color" aria-label="Text colour" bind:value={color} onchange={() => format({ color })} />
        </label>
        {#if sheet}
          <span class="split">
            <button type="button" class="tool" aria-pressed={typeof style.fill === "string"} title="Cell fill" aria-label="Cell fill" onclick={() => format({ fill: typeof style.fill === "string" ? null : fill })}>
              <Icon name="stack" size={17} /><i style:background={fill}></i>
            </button>
            <input type="color" title="Fill colour" aria-label="Fill colour" bind:value={fill} onchange={() => format({ fill })} />
          </span>
        {:else}
          <span class="split">
            <button type="button" class="tool" aria-pressed={typeof style.highlight === "string"} title="Highlight" aria-label="Highlight" onclick={() => format({ highlight: typeof style.highlight === "string" ? null : highlight })}>
              <Icon name="highlighter" size={17} /><i style:background={highlight}></i>
            </button>
            <input type="color" title="Highlight colour" aria-label="Highlight colour" bind:value={highlight} onchange={() => format({ highlight })} />
          </span>
        {/if}
      </div>
      <div class="group">
        {#each ALIGNS.filter((a) => !sheet || a.align !== "justify") as a (a.align)}
          <!-- In a sheet, pressing it again aligns cells by their values again. -->
          <button type="button" class="tool" aria-pressed={style.align === a.align} title={a.label} aria-label={a.label} onclick={() => format({ align: sheet && style.align === a.align ? null : a.align })}><Icon name={a.icon} size={17} /></button>
        {/each}
      </div>
    {/if}
    {#if sheet}
      <div class="group">
        {#each STRUCTURE as s (s.label)}
          <button type="button" class="tool" title={s.label} aria-label={s.label} onclick={() => send({ type: "structure", call: s.call, where: s.where })}><Icon name={s.icon} size={17} /></button>
        {/each}
      </div>
    {/if}
    {#if slideLayouts.length || textBoxes}
      <div class="group">
        {#if slideLayouts.length}
          <button type="button" class="tool" title="New slide after this one" aria-label="New slide after this one" onclick={() => send({ type: "slide", call: "insertSlide", layout: Number(layout) || 0 })}><Icon name="slide" size={17} /><Icon name="plus" size={12} /></button>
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
      </div>
    {/if}
  {/if}
  <div class="group">
    <button type="button" class="tool" disabled={!canUndo} title="Undo (Ctrl+Z)" aria-label="Undo" onclick={() => send({ type: "undo" })}><Icon name="undo" size={17} /></button>
    <button type="button" class="tool" disabled={!canRedo} title="Redo (Ctrl+Y)" aria-label="Redo" onclick={() => send({ type: "redo" })}><Icon name="redo" size={17} /></button>
  </div>
</div>

<style>
  .doc-tools {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    padding: 6px 12px;
    border-bottom: 1px solid var(--line);
    background: var(--surface);
    outline: none;
  }
  .group {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  /* Groups apart by a hairline, as one row of tools. */
  .group + .group {
    margin-left: 4px;
    padding-left: 6px;
    border-left: 1px solid var(--line);
  }
  .tool,
  .swatch {
    position: relative;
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
  .swatch:hover {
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
  .tool:has(+ select) {
    flex-direction: row;
    border-radius: 999px;
  }
  .letter {
    font: 600 15px/1 var(--body);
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
  .split {
    display: inline-flex;
    align-items: center;
  }
  /* A colour's picker: a narrow chevron beside its tool, or laid over the swatch. */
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
  .swatch input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    cursor: pointer;
  }
  select {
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
  .layout {
    max-width: 160px;
    text-overflow: ellipsis;
  }
</style>
