<script lang="ts">
// A picture that zooms: two fingers pinch, one moves it when zoomed, a double tap (or click)
// zooms in where it is and back out, a trackpad's pinch or the wheel zoom on a computer. Zoomed
// in, the picture is loaded at its full size (`full`), if there is one. While zoomed, a
// gesture here is its own: the page around (a swipe to the next file) doesn't see it.
let {
  src,
  full,
  alt,
  placeholder,
  zoomed = $bindable(false),
}: {
  src: string | undefined;
  full?: string | undefined;
  alt: string;
  /** A small picture shown under it until it has loaded. */
  placeholder?: string | undefined;
  zoomed?: boolean;
} = $props();

const MAX = 8;
let box: HTMLDivElement | undefined = $state();
let img: HTMLImageElement | undefined = $state();
let scale = $state(1);
let x = $state(0);
let y = $state(0);
/** Whether a finger or the mouse moves it now (no easing then). */
let moving = $state(false);
/** Zoomed in, the full picture, shown at the size the small one had. */
let sharp: { src: string; w: number; h: number } | undefined = $state();

const points = new Map<number, { x: number; y: number }>();
let pinch: { d: number; cx: number; cy: number; scale: number; x: number; y: number } | null = null;
let pan: { px: number; py: number; x: number; y: number } | null = null;
/** A gesture that zoomed or moved it: the page around doesn't take it as a tap or a swipe. */
let owned = false;
/** Two fingers were down in this gesture: not a tap. */
let pinched = false;
let down: { x: number; y: number; at: number } | null = null;
let lastTap: { x: number; y: number; at: number } | null = null;

// Another picture starts whole.
$effect(() => {
  src;
  scale = 1;
  x = 0;
  y = 0;
  sharp = undefined;
});
$effect(() => {
  zoomed = scale > 1.01;
});
// Zoomed in: the full picture, once it has loaded (the small one stays until then).
$effect(() => {
  if (scale <= 1.01 || !full || sharp?.src === full || !img) return;
  const want = full;
  const loader = new Image();
  loader.onload = () => {
    if (want === full && img) sharp = { src: want, w: img.offsetWidth, h: img.offsetHeight };
  };
  loader.src = want;
});

/** A point on the screen, from the middle of the box. */
function local(px: number, py: number) {
  const r = box?.getBoundingClientRect();
  return r ? { x: px - r.left - r.width / 2, y: py - r.top - r.height / 2 } : { x: 0, y: 0 };
}
/** Zooms to `next`, keeping what is at `at` (from the middle) where it is. */
function zoomAt(next: number, at: { x: number; y: number }) {
  const s = Math.min(MAX, Math.max(1, next));
  x = at.x - ((at.x - x) * s) / scale;
  y = at.y - ((at.y - y) * s) / scale;
  scale = s;
  keepIn();
}
/** Not further out than the picture's own edges; whole again at 1. */
function keepIn() {
  if (scale <= 1.01) {
    scale = 1;
    x = 0;
    y = 0;
    return;
  }
  const w = img?.offsetWidth ?? 0;
  const h = img?.offsetHeight ?? 0;
  const bw = box?.clientWidth ?? 0;
  const bh = box?.clientHeight ?? 0;
  const mx = Math.max(0, (w * scale - bw) / 2);
  const my = Math.max(0, (h * scale - bh) / 2);
  x = Math.max(-mx, Math.min(mx, x));
  y = Math.max(-my, Math.min(my, y));
}

function pointerDown(e: PointerEvent) {
  if (e.pointerType === "mouse" && e.button !== 0) return;
  try {
    box?.setPointerCapture(e.pointerId);
  } catch {
    // Not a pointer the browser has down (one made up): it is followed all the same.
  }
  points.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (points.size === 1) {
    owned = scale > 1.01;
    pinched = false;
    down = { x: e.clientX, y: e.clientY, at: Date.now() };
    if (owned) pan = { px: e.clientX, py: e.clientY, x, y };
  } else if (points.size === 2) {
    owned = true;
    pinched = true;
    pan = null;
    const [a, b] = [...points.values()];
    const c = local((a.x + b.x) / 2, (a.y + b.y) / 2);
    pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, cx: c.x, cy: c.y, scale, x, y };
  }
  moving = true;
  if (owned) e.stopPropagation();
}

function pointerMove(e: PointerEvent) {
  if (!points.has(e.pointerId)) return;
  points.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch && points.size >= 2) {
    const [a, b] = [...points.values()];
    const c = local((a.x + b.x) / 2, (a.y + b.y) / 2);
    const s = Math.min(
      MAX,
      Math.max(1, (pinch.scale * Math.hypot(a.x - b.x, a.y - b.y)) / pinch.d),
    );
    // What was under the fingers' middle stays under it, as they move and spread.
    x = c.x - ((pinch.cx - pinch.x) * s) / pinch.scale;
    y = c.y - ((pinch.cy - pinch.y) * s) / pinch.scale;
    scale = s;
  } else if (pan) {
    x = pan.x + e.clientX - pan.px;
    y = pan.y + e.clientY - pan.py;
    keepIn();
  }
}

function pointerUp(e: PointerEvent) {
  if (!points.delete(e.pointerId)) return;
  if (points.size < 2) pinch = null;
  if (points.size === 1 && scale > 1.01) {
    const [p] = [...points.values()];
    pan = { px: p.x, py: p.y, x, y };
  }
  if (points.size > 0) {
    e.stopPropagation();
    return;
  }
  pan = null;
  moving = false;
  keepIn();
  // A tap twice in a moment at the same place: in there, or back out.
  const tap =
    !pinched &&
    down &&
    Date.now() - down.at < 300 &&
    Math.hypot(e.clientX - down.x, e.clientY - down.y) < 10;
  if (tap) {
    const now = { x: e.clientX, y: e.clientY, at: Date.now() };
    if (
      lastTap &&
      now.at - lastTap.at < 350 &&
      Math.hypot(now.x - lastTap.x, now.y - lastTap.y) < 30
    ) {
      lastTap = null;
      if (scale > 1.01) zoomAt(1, { x: 0, y: 0 });
      else zoomAt(2.5, local(now.x, now.y));
    } else lastTap = now;
  } else lastTap = null;
  if (owned || scale > 1.01) e.stopPropagation();
  owned = false;
  down = null;
}

// Wheel and a trackpad's pinch (a wheel with Ctrl): not passive, so the page doesn't zoom.
$effect(() => {
  const el = box;
  if (!el) return;
  const wheel = (e: WheelEvent) => {
    e.preventDefault();
    const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002));
    zoomAt(scale * factor, local(e.clientX, e.clientY));
  };
  el.addEventListener("wheel", wheel, { passive: false });
  return () => el.removeEventListener("wheel", wheel);
});
</script>

<div
  class="zoom"
  class:zoomed
  bind:this={box}
  role="presentation"
  onpointerdown={pointerDown}
  onpointermove={pointerMove}
  onpointerup={pointerUp}
  onpointercancel={pointerUp}
>
  <img
    bind:this={img}
    src={sharp?.src ?? src}
    {alt}
    draggable="false"
    class:moving
    style:transform="translate({x}px, {y}px) scale({scale})"
    style:background-image={placeholder ? `url("${placeholder}")` : undefined}
    style:width={sharp ? `${sharp.w}px` : undefined}
    style:height={sharp ? `${sharp.h}px` : undefined}
  />
</div>

<style>
  .zoom {
    position: relative;
    width: 100%;
    height: 100%;
    min-height: 0;
    overflow: hidden;
    display: grid;
    /* As large as the box, so the picture's max-height holds (an auto row grows with it). */
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    place-items: center;
    /* The fingers are this picture's, not the page's (no page zoom, no scrolling). */
    touch-action: none;
    cursor: zoom-in;
  }
  .zoom.zoomed {
    cursor: grab;
  }
  img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    border-radius: 4px;
    user-select: none;
    -webkit-user-select: none;
    transform-origin: center;
    transition: transform 0.18s ease-out;
    will-change: transform;
    background-size: contain;
    background-position: center;
    background-repeat: no-repeat;
    animation: appear 0.25s ease-out;
  }
  @keyframes appear {
    from {
      opacity: 0;
    }
  }
  img.moving {
    transition: none;
  }
</style>
