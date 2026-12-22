<script lang="ts" module>
/** What a media stage shows: a picture (zoomable) or a video. */
export type Media =
  | {
      kind: "image";
      src: string | undefined;
      /** The picture itself, loaded when zoomed in, if `src` is a smaller preview of it. */
      full?: string | undefined;
      /** A small picture under it until it has loaded. */
      placeholder?: string | undefined;
      alt: string;
    }
  | {
      kind: "video";
      src: string | undefined;
      poster?: string | undefined;
      /** Without them, it plays once (a live photo's moment). */
      controls?: boolean | undefined;
      onended?: (() => void) | undefined;
    };
</script>

<script lang="ts">
// The middle of a full-screen viewer, the same in Photos and in Files' preview: the picture (to
// zoom: pinch, a double tap, the wheel) or the video, and the way to its neighbours: round
// arrows at the sides (on hover; a phone has none), ← and →, and a swipe. A picture zoomed in
// takes the swipe for itself, a video its own keys and drags.
import Icon from "./Icon.svelte";
import Zoomable from "./Zoomable.svelte";

let {
  media,
  onPrevious,
  onNext,
}: {
  media: Media;
  /** The neighbours, if there are any (none at either end). */
  onPrevious?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
} = $props();

let startX: number | null = null;
function down(e: PointerEvent) {
  startX = (e.target as Element).closest("video, button") ? null : e.clientX;
}
function up(e: PointerEvent) {
  if (startX === null) return;
  const dx = e.clientX - startX;
  startX = null;
  if (Math.abs(dx) > 60) (dx < 0 ? onNext : onPrevious)?.();
}
function key(e: KeyboardEvent) {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
  // Typing, a video's own keys, or a dialog over the viewer (deleting, say): not a step.
  if ((e.target as Element | null)?.closest?.("input, select, textarea, video")) return;
  if (document.querySelector("dialog[open]")) return;
  if (e.key === "ArrowRight") onNext?.();
  else if (e.key === "ArrowLeft") onPrevious?.();
}
</script>

<svelte:window onkeydown={key} />

<div class="media" role="presentation" onpointerdown={down} onpointerup={up}>
  {#key media.src}
    {#if media.kind === "video"}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video src={media.src} poster={media.poster} controls={media.controls ?? true} autoplay playsinline onended={() => media.kind === "video" && media.onended?.()}></video>
    {:else}
      <Zoomable src={media.src} full={media.full} alt={media.alt} placeholder={media.placeholder} />
    {/if}
  {/key}
  {#if onPrevious}
    <button class="nav prev" onclick={() => onPrevious?.()} aria-label="Previous" title="Previous (←)"><Icon name="left" size={28} /></button>
  {/if}
  {#if onNext}
    <button class="nav next" onclick={() => onNext?.()} aria-label="Next" title="Next (→)"><Icon name="right" size={28} /></button>
  {/if}
</div>

<style>
  .media {
    position: relative;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    display: grid;
    /* The stage's own size, not the picture's: a tall one must not stretch the row past it. */
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    place-items: center;
    padding: 0 12px 16px;
    box-sizing: border-box;
    touch-action: pan-y;
  }
  video {
    max-width: 100%;
    max-height: 100%;
    min-height: 0;
    object-fit: contain;
    border-radius: 4px;
    animation: appear 0.25s ease-out;
  }
  @keyframes appear {
    from {
      opacity: 0;
    }
  }
  .nav {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    width: 48px;
    height: 48px;
    border-radius: 50%;
    border: 0;
    background: rgb(255 255 255 / 0.08);
    color: #fff;
    display: grid;
    place-items: center;
    cursor: pointer;
    opacity: 0;
    transition: opacity 0.2s, background 0.2s;
  }
  .media:hover .nav,
  .nav:focus-visible {
    opacity: 1;
  }
  .nav:hover {
    background: rgb(255 255 255 / 0.18);
  }
  .prev {
    left: 16px;
  }
  .next {
    right: 16px;
  }
  @media (hover: none) {
    .nav {
      display: none;
    }
  }
</style>
