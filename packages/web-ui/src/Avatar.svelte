<script lang="ts">
import { colorFor, initials } from "./format.ts";

let { name, size = 36 }: { name: string; size?: number } = $props();
</script>

<span
  class="avatar"
  style:--c={colorFor(name)}
  style:width="{size}px"
  style:height="{size}px"
  style:font-size="{Math.round(size * 0.38)}px"
  aria-hidden="true">{initials(name)}</span
>

<style>
  .avatar {
    display: inline-grid;
    place-items: center;
    flex: none;
    border-radius: 50%;
    background: color-mix(in srgb, var(--c) 22%, var(--surface));
    color: color-mix(in srgb, var(--c) 85%, var(--ink));
    font-weight: 700;
    letter-spacing: 0.02em;
  }
</style>
